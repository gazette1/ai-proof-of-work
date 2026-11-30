// OpenAI Responses API adapter over plain fetch.
// Text-only: no tools, no reasoning options, no storage, fixed host.

import {
  ProviderError,
  errorForStatus,
  errorForThrown,
  parseModelJson,
  readUsage,
  renderDocuments,
} from "./provider.ts";
import type { ModelProvider, ModelRequest, ModelResponse, ProviderConfig } from "./provider.ts";

export const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";

export class OpenAIProvider implements ModelProvider {
  readonly name = "openai" as const;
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
      instructions: `${request.system}\nRespond with one JSON object only.`,
      input: [{ role: "user", content: [{ type: "input_text", text: renderDocuments(request.documents) }] }],
      max_output_tokens: request.maxOutputTokens,
      text: { format: { type: "json_object" } },
      store: false,
    };
  }

  async generate(request: ModelRequest, signal: AbortSignal): Promise<ModelResponse> {
    if (!this.apiKey) throw new ProviderError("config", "openai credentials are not configured.");
    if (!this.model) throw new ProviderError("config", "openai model is not configured.");
    let res: Response;
    try {
      res = await this.http(OPENAI_RESPONSES_URL, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(this.buildBody(request)),
        signal,
      });
    } catch (error) {
      throw errorForThrown("openai", error);
    }
    if (!res.ok) throw errorForStatus("openai", res.status, res.headers, this.now());
    const requestId = res.headers.get("x-request-id");
    let body: Record<string, unknown>;
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) throw errorForThrown("openai", error);
      throw new ProviderError("invalid_output", "openai returned a body that is not JSON.", { providerRequestId: requestId });
    }
    const usageRaw = (body.usage ?? {}) as Record<string, unknown>;
    const usage = readUsage(usageRaw.input_tokens, usageRaw.output_tokens);
    const id = requestId ?? (typeof body.id === "string" ? body.id : null);
    const status = typeof body.status === "string" ? body.status : "unknown";
    const output = Array.isArray(body.output) ? body.output : [];
    let text = "";
    for (const item of output) {
      if (!item || typeof item !== "object") continue;
      const it = item as Record<string, unknown>;
      if (it.type !== "message" || !Array.isArray(it.content)) continue;
      for (const part of it.content) {
        const p = part as Record<string, unknown>;
        if (p && p.type === "output_text" && typeof p.text === "string") text += p.text;
      }
    }
    if (status !== "completed" || text.length === 0) {
      throw new ProviderError("invalid_output", "openai did not return a completed text response.", { usage, providerRequestId: id });
    }
    if (!usage) throw new ProviderError("invalid_output", "openai response did not report usage.", { providerRequestId: id });
    return {
      value: parseModelJson("openai", text, usage, id),
      provider: "openai",
      model: typeof body.model === "string" ? body.model : this.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      providerRequestId: id,
      stopReason: status,
    };
  }
}
