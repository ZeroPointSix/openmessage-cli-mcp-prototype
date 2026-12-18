import { describe, expect, it, vi } from "vitest";
import { OpenMessageClient, OpenMessageHttpError } from "../../src/client/openmessage-client.js";

describe("OpenMessageClient", () => {
  it("bounds message hydration concurrency and preserves bigint positions and order", async () => {
    const entries = Array.from({ length: 19 }, (_, i) => ({
      messageId: `message-${i}`,
      position: (9007199254740993n + BigInt(i)).toString(),
    }));
    let active = 0;
    let maximum = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.includes("interactions"))
        return Response.json({ id: "interaction-1", messages: entries });
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return Response.json({
        id: path.split("/").at(-1),
        origin: "a",
        destination: "b",
        content: "hello",
        createdAt: "2026-12-17T00:00:00.000Z",
      });
    });
    const client = new OpenMessageClient({ baseUrl: "http://127.0.0.1:1", fetch: fetchMock });
    const result = await client.getInteraction("interaction-1");
    expect(result.messages.map((message) => message.position)).toEqual(
      entries.map((entry) => entry.position),
    );
    expect(maximum).toBe(8);
    expect(
      fetchMock.mock.calls.every(
        (call) => call[1]?.signal === fetchMock.mock.calls[0]?.[1]?.signal,
      ),
    ).toBe(true);
  });

  it("rejects an interaction ID mismatch instead of reading unrelated messages", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: "different", messages: [] }));
    const client = new OpenMessageClient({ baseUrl: "http://127.0.0.1:1", fetch: fetchMock });
    await expect(client.getInteraction("requested")).rejects.toThrow(/different interaction/);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("requires independent downstream credentials", () => {
    const client = new OpenMessageClient({
      baseUrl: "http://127.0.0.1:1",
      apiKey: "upstream-secret",
    });
    expect(() => client.assertIndependentMcpToken("upstream-secret")).toThrow(/must be different/);
    expect(() => client.assertIndependentMcpToken("downstream-secret")).not.toThrow();
  });

  it.each(["file:///tmp/private", "https://user:secret@example.test"])(
    "rejects unsafe base URL %s",
    (baseUrl) => {
      expect(() => new OpenMessageClient({ baseUrl })).toThrow(/HTTP\(S\)/);
    },
  );

  it("aborts a stalled upstream request without retrying", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );
    const client = new OpenMessageClient({
      baseUrl: "http://127.0.0.1:1",
      timeoutMs: 10,
      fetch: fetchMock,
    });
    await expect(
      client.send({ destination: "endpoint-b", content: "hello" }),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("maps send arguments to the HTTP contract and reports accepted, not delivered", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ messageId: "msg-1", interactionId: "int-1" }, { status: 202 }),
      );
    const client = new OpenMessageClient({
      baseUrl: "https://openmessage.example/",
      apiKey: "upstream-token",
      origin: "test-agent",
      fetch: fetchMock,
    });
    await expect(
      client.send({
        destination: "agent:bob",
        content: "hello",
        interactionId: "int-existing",
      }),
    ).resolves.toEqual({ messageId: "msg-1", interactionId: "int-1", accepted: true });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://openmessage.example/v1/messages");
    expect(init).toMatchObject({
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer upstream-token",
      },
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      interactionId: "int-existing",
      message: { origin: "test-agent", destination: "agent:bob", content: "hello" },
    });
  });

  it("preserves POST messageId as the canonical GET message id", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ messageId: "msg-1", interactionId: "int-1" }, { status: 202 }),
      )
      .mockResolvedValueOnce(
        Response.json({
          id: "int-1",
          messages: [{ messageId: "msg-1", position: "0001" }],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          id: "msg-1",
          origin: "test-agent",
          destination: "agent:bob",
          content: "persisted hello",
          createdAt: "2026-09-16T10:00:00.000Z",
        }),
      );
    const client = new OpenMessageClient({
      baseUrl: "https://openmessage.example",
      origin: "test-agent",
      fetch: fetchMock,
    });

    const sent = await client.send({ destination: "agent:bob", content: "persisted hello" });
    await expect(client.getInteraction(sent.interactionId)).resolves.toEqual({
      interactionId: "int-1",
      messages: [
        {
          id: sent.messageId,
          origin: "test-agent",
          destination: "agent:bob",
          content: "persisted hello",
          createdAt: "2026-09-16T10:00:00.000Z",
          position: "0001",
        },
      ],
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      new URL("https://openmessage.example/v1/messages/msg-1"),
      { headers: {}, redirect: "error", signal: expect.any(AbortSignal) },
    );
  });

  it("rejects a GET message response that substitutes messageId for canonical id", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          id: "int-1",
          messages: [{ messageId: "msg-1", position: "0001" }],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          messageId: "msg-1",
          origin: "test-agent",
          destination: "agent:bob",
          content: "persisted hello",
          createdAt: "2026-09-16T10:00:00.000Z",
        }),
      );
    const client = new OpenMessageClient({
      baseUrl: "https://openmessage.example",
      fetch: fetchMock,
    });

    await expect(client.getInteraction("int-1")).rejects.toThrow();
  });

  it("maps non-success responses to OpenMessageHttpError", async () => {
    const client = new OpenMessageClient({
      baseUrl: "https://openmessage.example",
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response('{"error":"denied"}', { status: 403 })),
    });
    const error = await client.getInteraction("int-denied").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OpenMessageHttpError);
    expect(error).toMatchObject({
      operation: "get interaction",
      status: 403,
    });
    expect(String(error)).not.toContain("denied");
    expect(error).not.toHaveProperty("responseBody");
  });
});
