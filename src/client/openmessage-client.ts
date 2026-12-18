import { z } from "zod";

const sendResponseSchema = z.object({
  messageId: z.string().min(1),
  interactionId: z.string().min(1),
  accepted: z.boolean().optional(),
});

const interactionMessageReferenceSchema = z.object({
  messageId: z.string().min(1),
  position: z.string().regex(/^\d+$/),
});

const canonicalMessageSchema = z
  .object({
    id: z.string().min(1),
    origin: z.string().min(1),
    destination: z.string().min(1),
    content: z.string(),
    createdAt: z.string().min(1),
  })
  .strict();

const interactionSchema = z.object({
  id: z.string().min(1),
  messages: z.array(interactionMessageReferenceSchema),
});

export interface SendMessageInput {
  destination: string;
  content: string;
  interactionId?: string;
}

export interface SendMessageResult {
  messageId: string;
  interactionId: string;
  accepted: true;
}

export interface InteractionResult {
  interactionId: string;
  messages: Record<string, unknown>[];
}

export interface OpenMessageClientOptions {
  baseUrl: string;
  apiKey?: string;
  origin?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export class OpenMessageHttpError extends Error {
  constructor(
    readonly operation: string,
    readonly status: number,
  ) {
    super(`OpenMessage ${operation} failed with HTTP ${status}`);
    this.name = "OpenMessageHttpError";
  }
}

export class OpenMessageClient {
  private readonly baseUrl: URL;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly headers: Record<string, string>;
  private readonly origin: string;
  private readonly timeoutMs: number;

  constructor(options: OpenMessageClientOptions) {
    this.baseUrl = new URL(options.baseUrl);
    if (
      !["http:", "https:"].includes(this.baseUrl.protocol) ||
      this.baseUrl.username ||
      this.baseUrl.password
    ) {
      throw new Error("OpenMessage base URL must use HTTP(S) without embedded credentials");
    }
    this.timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error("OpenMessage timeout must be a positive integer");
    }
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.origin = options.origin ?? "openmessage-cli";
    this.headers = options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {};
  }

  assertIndependentMcpToken(token: string): void {
    if (this.headers.authorization === `Bearer ${token}`) {
      throw new Error("Upstream API and downstream MCP credentials must be different");
    }
  }

  async send(input: SendMessageInput): Promise<SendMessageResult> {
    const response = await this.fetchImpl(this.url("/v1/messages"), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: { "content-type": "application/json", ...this.headers },
      body: JSON.stringify({
        ...(input.interactionId ? { interactionId: input.interactionId } : {}),
        message: {
          origin: this.origin,
          destination: input.destination,
          content: input.content,
        },
      }),
    });
    const payload = sendResponseSchema.parse(await this.readJson(response, "send message"));
    return { messageId: payload.messageId, interactionId: payload.interactionId, accepted: true };
  }

  async getInteraction(interactionId: string): Promise<InteractionResult> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    const response = await this.fetchImpl(
      this.url(`/v1/interactions/${encodeURIComponent(interactionId)}`),
      { headers: this.headers, redirect: "error", signal },
    );
    const interaction = interactionSchema.parse(await this.readJson(response, "get interaction"));
    if (interaction.id !== interactionId)
      throw new Error("OpenMessage returned a different interaction");
    const messages: Record<string, unknown>[] = [];
    for (let offset = 0; offset < interaction.messages.length; offset += 8) {
      const batch = await Promise.all(
        interaction.messages.slice(offset, offset + 8).map(async (entry) => {
          signal.throwIfAborted();
          const messageResponse = await this.fetchImpl(
            this.url(`/v1/messages/${encodeURIComponent(entry.messageId)}`),
            { headers: this.headers, redirect: "error", signal },
          );
          const message = canonicalMessageSchema.parse(
            await this.readJson(messageResponse, "get message"),
          );
          if (message.id !== entry.messageId)
            throw new Error("OpenMessage returned a different message");
          return { ...message, position: entry.position };
        }),
      );
      messages.push(...batch);
    }
    return { interactionId: interaction.id, messages };
  }

  private url(path: string): URL {
    return new URL(path, this.baseUrl);
  }

  private async readJson(response: Response, operation: string): Promise<unknown> {
    if (!response.ok) {
      await response.body?.cancel();
      throw new OpenMessageHttpError(operation, response.status);
    }
    return response.json();
  }
}
