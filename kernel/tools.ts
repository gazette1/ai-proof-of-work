// Allowlisted, validated, read-only tools. Tool use is directed by workflow
// code, never by model output. The simulated downstream writer is not a tool.

import { KernelError } from "./contracts.ts";
import type { Contract, Json } from "./contracts.ts";
import type { TraceEvent } from "./state.ts";
import { makeTrace } from "./tracing.ts";
import type { StepContext } from "./workflow.ts";

export interface Tool<I, O> {
  name: string;
  version: number;
  effect: "read";
  input: Contract<I>;
  output: Contract<O>;
  invoke(input: I, ctx: StepContext): Promise<O>;
}

export interface ToolRegistry {
  register<I, O>(tool: Tool<I, O>): void;
  invoke(name: string, input: unknown, ctx: StepContext): Promise<Json>;
}

export interface ToolTraceSink {
  record(event: TraceEvent): void;
  nextId(): string;
  attempt: number;
}

export class StaticToolRegistry implements ToolRegistry {
  private readonly tools = new Map<string, Tool<unknown, unknown>>();
  private readonly sink: ToolTraceSink | null;

  constructor(sink: ToolTraceSink | null = null, shared?: Map<string, Tool<unknown, unknown>>) {
    this.sink = sink;
    if (shared) this.tools = shared;
  }

  register<I, O>(tool: Tool<I, O>): void {
    if (tool.effect !== "read") throw new KernelError("TOOL_EFFECT_FORBIDDEN", "Only read-only tools can be registered.", 500);
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(tool.name)) throw new KernelError("TOOL_NAME_INVALID", "Invalid tool name.", 500);
    if (this.tools.has(tool.name)) throw new KernelError("TOOL_DUPLICATE", "Tool already registered.", 500);
    this.tools.set(tool.name, tool as unknown as Tool<unknown, unknown>);
  }

  names(): string[] {
    return [...this.tools.keys()].sort();
  }

  /** A registry view that records a trace event for every invocation. */
  withSink(sink: ToolTraceSink): StaticToolRegistry {
    return new StaticToolRegistry(sink, this.tools);
  }

  async invoke(name: string, input: unknown, ctx: StepContext): Promise<Json> {
    const tool = this.tools.get(name);
    if (!tool) throw new KernelError("TOOL_NOT_ALLOWED", "The requested tool is not allowlisted.", 422);
    const startedAt = ctx.now();
    const record = (validation: TraceEvent["validation"], status: string): void => {
      if (!this.sink) return;
      const endedAt = ctx.now();
      this.sink.record(
        makeTrace({
          id: this.sink.nextId(),
          runId: ctx.runId,
          stepId: ctx.stepId,
          attempt: this.sink.attempt,
          kind: "tool",
          startedAt,
          endedAt,
          validation,
          attributes: { tool: tool.name, toolVersion: tool.version, status, usage: "NOT_APPLICABLE" },
        })
      );
    };
    const inCheck = tool.input.validate(input);
    if (!inCheck.ok) {
      record("FAIL", "INPUT_INVALID");
      throw new KernelError("TOOL_INPUT_INVALID", "Tool input failed validation.", 422);
    }
    let out: unknown;
    try {
      out = await tool.invoke(inCheck.value, ctx);
    } catch (error) {
      record("FAIL", "ERROR");
      if (error instanceof KernelError) throw error;
      throw new KernelError("TOOL_FAILED", "A read-only tool failed.", 500, true);
    }
    const outCheck = tool.output.validate(out);
    if (!outCheck.ok) {
      record("FAIL", "OUTPUT_INVALID");
      throw new KernelError("TOOL_OUTPUT_INVALID", "Tool output failed validation.", 500);
    }
    record("PASS", "OK");
    return outCheck.value as Json;
  }
}
