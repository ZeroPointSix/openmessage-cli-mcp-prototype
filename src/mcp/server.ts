import { timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type { OpenMessageClient } from "../client/openmessage-client.js";
import { registerOpenMessageTools } from "./tools.js";

export interface McpHttpServerOptions {
  client: OpenMessageClient;
  host: string;
  port: number;
  bearerToken?: string;
  allowedHosts?: string[];
}

export function createMcpServer(client: OpenMessageClient): McpServer {
  const server = new McpServer({ name: "openmessage", version: "0.2.1" });
  registerOpenMessageTools(server, client);
  return server;
}

export function createMcpHttpApp(
  client: OpenMessageClient,
  options: { bearerToken?: string; allowedHosts?: string[] } = {},
): Express {
  if (!options.bearerToken || !/^\S+$/.test(options.bearerToken)) {
    throw new Error("OPENMESSAGE_MCP_BEARER_TOKEN is required for MCP serving");
  }
  client.assertIndependentMcpToken(options.bearerToken);
  const app = express();
  app.disable("x-powered-by");
  app.use("/mcp", authenticate(options.bearerToken));
  app.use(
    "/mcp",
    hostHeaderValidation(options.allowedHosts ?? ["localhost", "127.0.0.1", "[::1]"]),
  );
  app.use("/mcp", (request, response, next) => {
    const origin = request.headers.origin;
    if (origin && origin !== `${request.protocol}://${request.headers.host}`) {
      response.status(403).json({ error: "Forbidden origin" });
      return;
    }
    next();
  });
  app.use(express.json({ limit: "1mb" }));
  app.get("/health", (_request, response) => {
    response.json({ ok: true, service: "openmessage", transport: "streamable-http" });
  });
  app.post("/mcp", async (request: Request, response: Response) => {
    const server = createMcpServer(client);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    response.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(request, response, request.body);
    } catch {
      process.stderr.write("MCP request failed\n");
      if (!response.headersSent) response.status(500).json({ error: "MCP request failed" });
    }
  });
  app.all("/mcp", (_request, response) => {
    response.status(405).set("Allow", "POST").json({ error: "Method not allowed" });
  });
  return app;
}

export async function startMcpHttpServer(options: McpHttpServerOptions): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const app = createMcpHttpApp(options.client, {
    bearerToken: options.bearerToken,
    ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
  });
  const server = await new Promise<Server>((resolve, reject) => {
    const listener = app.listen(options.port, options.host, () => resolve(listener));
    listener.once("error", reject);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("MCP server did not bind to a TCP port");
  }
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function authenticate(expectedToken: string) {
  const expected = Buffer.from(expectedToken);
  return (request: Request, response: Response, next: NextFunction) => {
    const token = request.headers.authorization?.match(/^Bearer +(\S+)$/i)?.[1];
    const actual = Buffer.from(token ?? "");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      response.status(401).set("WWW-Authenticate", "Bearer").json({ error: "Unauthorized" });
      return;
    }
    next();
  };
}
