import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { OpenMessageClient } from "../../src/client/openmessage-client.js";
import { startMcpHttpServer } from "../../src/mcp/server.js";

const baseUrl = process.env.OPENMESSAGE_E2E_BASE_URL;
const apiKey = process.env.OPENMESSAGE_E2E_API_KEY;
const destination = process.env.OPENMESSAGE_E2E_DESTINATION;
const configured = Boolean(baseUrl && apiKey && destination);
const closeCallbacks: (() => Promise<void>)[] = [];

function structuredRecord(value: unknown): Record<string, unknown> {
  expect(value).toBeTruthy();
  expect(typeof value).toBe("object");
  expect(Array.isArray(value)).toBe(false);
  return value as Record<string, unknown>;
}

afterEach(async () => {
  for (const close of closeCallbacks.splice(0).reverse()) {
    await close();
  }
});

describe.skipIf(!configured)("real OpenMessage E2E", () => {
  it("preserves unique positions under concurrent client submissions to one interaction", async () => {
    if (!baseUrl || !apiKey || !destination) throw new Error("real E2E environment is incomplete");
    const client = new OpenMessageClient({ baseUrl, apiKey, origin: `parallel-${randomUUID()}` });
    const first = await client.send({ destination, content: "first parallel message" });
    const submitted = await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        client.send({
          destination,
          content: `parallel ${i}`,
          interactionId: first.interactionId,
        }),
      ),
    );
    const interaction = await client.getInteraction(first.interactionId);
    expect(interaction.messages.map((message) => message.position)).toEqual(
      Array.from({ length: 25 }, (_, i) => String(i)),
    );
    expect(new Set(interaction.messages.map((message) => message.id))).toEqual(
      new Set([first.messageId, ...submitted.map((message) => message.messageId)]),
    );
  });

  it("sends and appends through the actual CLI process and reads ordered persisted messages", async () => {
    const origin = `cli-process-${randomUUID()}`;
    const content = `real CLI ${randomUUID()}`;
    const environment = {
      ...process.env,
      OPENMESSAGE_BASE_URL: baseUrl,
      OPENMESSAGE_API_KEY: apiKey,
      OPENMESSAGE_ORIGIN: origin,
    };
    const execute = promisify(execFile);
    const entry = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
    const firstRun = await execute(
      process.execPath,
      ["--import", "tsx", entry, "send", "--to", destination ?? "", "--text", content],
      { env: environment, timeout: 15_000 },
    );
    const first = JSON.parse(firstRun.stdout) as {
      messageId: string;
      interactionId: string;
      accepted: boolean;
    };
    expect(first.accepted).toBe(true);
    const secondRun = await execute(
      process.execPath,
      [
        "--import",
        "tsx",
        entry,
        "send",
        "--to",
        destination ?? "",
        "--text",
        content,
        "--interaction",
        first.interactionId,
      ],
      { env: environment, timeout: 15_000 },
    );
    const second = JSON.parse(secondRun.stdout) as { messageId: string; interactionId: string };
    expect(second.messageId).not.toBe(first.messageId);
    expect(second.interactionId).toBe(first.interactionId);
    const read = await execute(
      process.execPath,
      ["--import", "tsx", entry, "interaction", "get", first.interactionId],
      { env: environment, timeout: 15_000 },
    );
    const interaction = JSON.parse(read.stdout) as {
      interactionId: string;
      messages: Record<string, unknown>[];
    };
    expect(interaction.interactionId).toBe(first.interactionId);
    expect(interaction.messages).toMatchObject([
      { id: first.messageId, origin, destination, content, position: "0" },
      { id: second.messageId, origin, destination, content, position: "1" },
    ]);
  });

  it("persists through authenticated MCP send_message and reads the same content", async () => {
    if (!baseUrl || !apiKey || !destination) {
      throw new Error("real OpenMessage E2E environment is incomplete");
    }
    const origin = `openmessage-cli-e2e-${randomUUID()}`;
    const content = `ZER-1162 real E2E ${randomUUID()}`;
    const mcpToken = randomUUID();
    const running = await startMcpHttpServer({
      client: new OpenMessageClient({ baseUrl, apiKey, origin }),
      host: "127.0.0.1",
      port: 0,
      bearerToken: mcpToken,
    });
    closeCallbacks.push(running.close);

    const client = new Client({ name: "real-e2e-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${running.port}/mcp`),
      { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } },
    );
    await client.connect(transport);
    closeCallbacks.push(async () => client.close());

    const sent = await client.callTool({
      name: "send_message",
      arguments: { destination, content },
    });
    expect(sent.isError).not.toBe(true);
    const sentContent = structuredRecord(sent.structuredContent);
    expect(sentContent).toMatchObject({
      accepted: true,
      interactionId: expect.any(String),
      messageId: expect.any(String),
    });
    const interactionId = String(sentContent.interactionId);
    const messageId = String(sentContent.messageId);

    const interaction = await client.callTool({
      name: "get_interaction",
      arguments: { interactionId },
    });
    expect(interaction.isError).not.toBe(true);
    const interactionContent = structuredRecord(interaction.structuredContent);
    expect(interactionContent).toMatchObject({ interactionId });
    const messages = interactionContent.messages;
    expect(Array.isArray(messages)).toBe(true);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: messageId,
          origin,
          destination,
          content,
          createdAt: expect.any(String),
        }),
      ]),
    );
  });
});
