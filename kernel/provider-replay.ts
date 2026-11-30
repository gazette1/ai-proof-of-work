// Exact-match fixture adapter. It has no network path: it never receives a
// transport and cannot fall back to LIVE. A miss is REPLAY_FIXTURE_MISSING.

import { canonicalJson, defineContract, int, jsonValue, literal, nullable, obj, oneOf, sha256, str } from "./contracts.ts";
import type { Contract, Json } from "./contracts.ts";
import { ProviderError } from "./provider.ts";
import type { ModelProvider, ModelRequest, ModelResponse } from "./provider.ts";

export interface ReplayFixture {
  fixtureVersion: 1;
  key: string;
  origin: "recorded" | "authored";
  synthetic: true;
  requestHash: string;
  response: {
    value: Json;
    provider: "openai" | "anthropic" | "authored";
    model: string;
    inputTokens: number | null;
    outputTokens: number | null;
    providerRequestId: null;
    stopReason: string;
  };
  recordedAt: string | null;
  sourceRevision: string | null;
  reviewedBy: string | null;
}

export const ReplayFixtureContract: Contract<ReplayFixture> = defineContract<ReplayFixture>(
  "replay-fixture",
  1,
  obj({
    fixtureVersion: literal(1),
    key: str({ min: 64, max: 64, pattern: /^[0-9a-f]{64}$/ }),
    origin: oneOf(["recorded", "authored"]),
    synthetic: literal(true),
    requestHash: str({ min: 64, max: 64, pattern: /^[0-9a-f]{64}$/ }),
    response: obj({
      value: jsonValue({ maxDepth: 12 }),
      provider: oneOf(["openai", "anthropic", "authored"]),
      model: str({ min: 1, max: 100 }),
      inputTokens: nullable(int({ min: 0 })),
      outputTokens: nullable(int({ min: 0 })),
      providerRequestId: literal(null),
      stopReason: str({ min: 1, max: 40 }),
    }),
    recordedAt: nullable(str({ max: 40 })),
    sourceRevision: nullable(str({ max: 64 })),
    reviewedBy: nullable(str({ max: 100 })),
  })
);

export interface FixtureKeyContext {
  workflowId: string;
  workflowVersion: number;
}

function requestJson(request: ModelRequest): Json {
  return {
    promptVersion: request.promptVersion,
    modelSlot: request.modelSlot,
    system: request.system,
    documents: request.documents.map((d) => ({ id: d.id, text: d.text, trust: d.trust })),
    outputContractId: request.outputContractId,
    outputContractVersion: request.outputContractVersion,
    maxOutputTokens: request.maxOutputTokens,
  };
}

/** Hash of the canonical model request alone. */
export async function requestHash(request: ModelRequest): Promise<string> {
  return sha256(canonicalJson(requestJson(request)));
}

/**
 * Fixture key: canonical model input, prompt hash, output contract version,
 * workflow version, and logical model slot. Run IDs and timestamps never enter.
 */
export async function fixtureKey(request: ModelRequest, ctx: FixtureKeyContext): Promise<string> {
  const promptHash = await sha256(request.system);
  return sha256(
    canonicalJson({
      fixtureVersion: 1,
      workflowId: ctx.workflowId,
      workflowVersion: ctx.workflowVersion,
      modelSlot: request.modelSlot,
      promptHash,
      outputContract: `${request.outputContractId}@${request.outputContractVersion}`,
      request: requestJson(request),
    })
  );
}

export class ReplayProvider implements ModelProvider {
  readonly name = "replay" as const;
  readonly model = "replay";
  private readonly byKey: Map<string, ReplayFixture>;
  private readonly ctx: FixtureKeyContext;

  constructor(fixtures: ReplayFixture[], ctx: FixtureKeyContext) {
    this.ctx = ctx;
    this.byKey = new Map();
    for (const f of fixtures) {
      const check = ReplayFixtureContract.validate(f);
      if (!check.ok) throw new Error(`Invalid replay fixture ${String((f as { key?: unknown }).key)}.`);
      this.byKey.set(f.key, f);
    }
  }

  get size(): number {
    return this.byKey.size;
  }

  async generate(request: ModelRequest, _signal: AbortSignal): Promise<ModelResponse> {
    const key = await fixtureKey(request, this.ctx);
    const fixture = this.byKey.get(key);
    if (!fixture) throw new ProviderError("replay_missing", "No recorded fixture matches this request.");
    return {
      value: structuredClone(fixture.response.value),
      provider: "replay",
      model: fixture.response.model,
      inputTokens: 0,
      outputTokens: 0,
      providerRequestId: null,
      stopReason: fixture.response.stopReason,
      replay: {
        fixtureKey: key,
        origin: fixture.origin,
        recordedProvider: fixture.response.provider,
        recordedInputTokens: fixture.response.inputTokens,
        recordedOutputTokens: fixture.response.outputTokens,
      },
    };
  }
}
