import { request as httpRequest, type Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { OpenMessageClient } from "../../src/client/openmessage-client.js";
import { startMcpHttpServer } from "../../src/mcp/server.js";

const closeCallbacks: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closeCallbacks.splice(0).map((close) => close()));
});

describe("Streamable HTTP MCP integration", () => {
  it("never forwards upstream credentials through redirects or retries the submission", async () => {
    let redirectedCalls = 0;
    let upstreamCalls = 0;
    const redirectedApp = express();
    redirectedApp.post("/v1/messages", (_request, response) => {
      redirectedCalls += 1;
      response.json({ messageId: "unexpected", interactionId: "unexpected" });
    });
    const redirectedServer = await listen(redirectedApp);
    closeCallbacks.push(() => closeServer(redirectedServer));
    const redirectedAddress = redirectedServer.address();
    if (!redirectedAddress || typeof redirectedAddress === "string")
      throw new Error("receiver did not bind");
    const upstreamApp = express();
    upstreamApp.post("/v1/messages", (_request, response) => {
      upstreamCalls += 1;
      response.redirect(307, `http://127.0.0.1:${redirectedAddress.port}/v1/messages`);
    });
    const upstreamServer = await listen(upstreamApp);
    closeCallbacks.push(() => closeServer(upstreamServer));
    const address = upstreamServer.address();
    if (!address || typeof address === "string") throw new Error("upstream did not bind");
    const client = new OpenMessageClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      apiKey: "upstream-secret",
    });
    await expect(client.send({ destination: "b", content: "hello" })).rejects.toThrow();
    expect(upstreamCalls).toBe(1);
    expect(redirectedCalls).toBe(0);
  });

  it("fails closed without a downstream token or when credentials are reused", async () => {
    const options = {
      client: new OpenMessageClient({ baseUrl: "http://127.0.0.1:1", apiKey: "upstream-token" }),
      host: "127.0.0.1",
      port: 0,
    };
    await expect(startMcpHttpServer(options)).rejects.toThrow(/BEARER_TOKEN is required/);
    await expect(startMcpHttpServer({ ...options, bearerToken: "upstream-token" })).rejects.toThrow(
      /must be different/,
    );
  });

  it("authenticates before parsing and rejects cross-origin MCP requests", async () => {
    const running = await startMcpHttpServer({
      client: new OpenMessageClient({ baseUrl: "http://127.0.0.1:1", apiKey: "upstream-token" }),
      host: "127.0.0.1",
      port: 0,
      bearerToken: "downstream-token",
    });
    closeCallbacks.push(running.close);
    const url = `http://127.0.0.1:${running.port}/mcp`;
    for (const authorization of [undefined, "Bearer wrong-token", "Bearer upstream-token"]) {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authorization ? { authorization } : {}),
        },
        body: "not valid JSON",
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      expect(await response.text()).not.toContain("token");
    }
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: "Bearer downstream-token", origin: "https://untrusted.example" },
    });
    expect(response.status).toBe(403);
    const reboundStatus = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(
        url,
        {
          method: "POST",
          headers: { authorization: "Bearer downstream-token", host: "rebound.example" },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      request.on("error", reject);
      request.end();
    });
    expect(reboundStatus).toBe(403);
    const health = await fetch(`http://127.0.0.1:${running.port}/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get("x-powered-by")).toBeNull();
  });

  it("lists only two tools, sends, then reads through an in-process upstream stub", async () => {
    const interactions = new Map<string, { messageId: string; position: string }[]>();
    const messages = new Map<string, Record<string, unknown>>();
    const upstream = express();
    upstream.use(express.json());
    upstream.post("/v1/messages", (request, response) => {
      const interactionId = request.body.interactionId ?? "int-integration";
      const messageId = "msg-integration";
      interactions.set(interactionId, [{ messageId, position: "0001" }]);
      messages.set(messageId, {
        id: messageId,
        ...request.body.message,
        createdAt: "2026-09-16T10:00:00.000Z",
      });
      response.status(202).json({ interactionId, messageId });
    });
    upstream.get("/v1/interactions/:id", (request, response) => {
      response.json({
        id: request.params.id,
        messages: interactions.get(request.params.id) ?? [],
      });
    });
    upstream.get("/v1/messages/:id", (request, response) => {
      response.json(messages.get(request.params.id));
    });
    const upstreamServer = await listen(upstream);
    closeCallbacks.push(() => closeServer(upstreamServer));
    const upstreamAddress = upstreamServer.address();
    if (!upstreamAddress || typeof upstreamAddress === "string") {
      throw new Error("upstream failed to bind");
    }

    const running = await startMcpHttpServer({
      client: new OpenMessageClient({
        baseUrl: `http://127.0.0.1:${upstreamAddress.port}`,
        origin: "integration-agent",
      }),
      host: "127.0.0.1",
      port: 0,
      bearerToken: "mcp-token",
    });
    closeCallbacks.push(running.close);

    const client = new Client({ name: "integration-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${running.port}/mcp`),
      { requestInit: { headers: { authorization: "Bearer mcp-token" } } },
    );
    await client.connect(transport);
    closeCallbacks.push(async () => client.close());

    const toolList = await client.listTools();
    expect(toolList.tools.map((tool) => tool.name)).toEqual(["send_message", "get_interaction"]);
    const sent = await client.callTool({
      name: "send_message",
      arguments: { destination: "agent:bob", content: "persist me" },
    });
    expect(sent.structuredContent).toEqual({
      messageId: "msg-integration",
      interactionId: "int-integration",
      accepted: true,
    });
    const interaction = await client.callTool({
      name: "get_interaction",
      arguments: { interactionId: "int-integration" },
    });
    expect(interaction.structuredContent).toEqual({
      interactionId: "int-integration",
      messages: [
        {
          id: "msg-integration",
          origin: "integration-agent",
          destination: "agent:bob",
          content: "persist me",
          createdAt: "2026-09-16T10:00:00.000Z",
          position: "0001",
        },
      ],
    });
  });
});

async function listen(app: ReturnType<typeof express>): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
    server.once("error", reject);
  });
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
