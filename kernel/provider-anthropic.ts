// Anthropic Messages API adapter over plain fetch.
// Text-only: no tools, no extended thinking, fixed host and API version.

import {
  ProviderError,
  errorForStatus,
  errorForThrown,
  parseModelJson,
  readUsage,
  renderDocuments,
} from "./provider.ts";
import type { ModelProvider, ModelRequest, ModelResponse, ProviderConfig } from "./provider.ts";

export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
export const ANTHROPIC_VERSION = "2023-06-01";

export class AnthropicProvider implements ModelProvider {
  readonly name = "anthropic" as const;
  readonly model: string;
  private readonly apiKey: string | undefined;
  private readonly http: typeof fetch;
  private readonly now: () => number;

  constructor(config: ProviderConfig, http: typeof fetch, now: () => number = Date.now) {
    this.model = config.model;
    this.apiKey = config.apiKey;
    this.http = http;
    this.now = now;
  }

  buildBody(request: ModelRequest): Record<string, unknown> {
    return {
      model: this.model,
      system: `${request.system}\nRespond with one JSON object only.`,
      max_tokens: request.maxOutputTokens,
      messages: [{ role: "user", content: renderDocuments(request.documents) }],
    };
  }

  async generate(request: ModelRequest, signal: AbortSignal): Promise<ModelResponse> {
    if (!this.apiKey) throw new ProviderError("config", "anthropic credentials are not configured.");
    if (!this.model) throw new ProviderError("config", "anthropic model is not configured.");
    let res: Response;
    try {
      res = await this.http(ANTHROPIC_MESSAGES_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": ANTHROPIC_VERSION,
        },
        body: JSON.stringify(this.buildBody(request)),
        signal,
      });
    } catch (error) {
      throw errorForThrown("anthropic", error);
    }
    if (!res.ok) throw errorForStatus("anthropic", res.status, res.headers, this.now());
    const requestId = res.headers.get("request-id");
    let body: Record<string, unknown>;
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) throw errorForThrown("anthropic", error);
      throw new ProviderError("invalid_output", "anthropic returned a body that is not JSON.", { providerRequestId: requestId });
    }
    const usageRaw = (body.usage ?? {}) as Record<string, unknown>;
    const usage = readUsage(usageRaw.input_tokens, usageRaw.output_tokens);
    const id = requestId ?? (typeof body.id === "string" ? body.id : null);
    const stopReason = typeof body.stop_reason === "string" ? body.stop_reason : "unknown";
    const content = Array.isArray(body.content) ? body.content : [];
    let text = "";
    for (const part of content) {
      const p = part as Record<string, unknown>;
      if (p && p.type === "text" && typeof p.text === "string") text += p.text;
    }
    if (stopReason !== "end_turn" || text.length === 0) {
      throw new ProviderError("invalid_output", "anthropic did not return a completed text response.", { usage, providerRequestId: id });
    }
    if (!usage) throw new ProviderError("invalid_output", "anthropic response did not report usage.", { providerRequestId: id });
    return {
      value: parseModelJson("anthropic", text, usage, id),
      provider: "anthropic",
      model: typeof body.model === "string" ? body.model : this.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      providerRequestId: id,
      stopReason,
    };
  }
}
