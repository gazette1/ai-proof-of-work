// Node-side loading of a demo's files: examples, labels, fixtures, configs.
// The Worker uses the generated bundle module instead of the file system.

import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DemoDefinition } from "../kernel/workflow.ts";
import type { ReplayFixture } from "../kernel/provider-replay.ts";
import { loadPolicy } from "../kernel/policy.ts";
import type { PolicyConfig } from "../kernel/policy.ts";
import { PricingTableContract } from "../kernel/pricing.ts";
import type { PricingTable } from "../kernel/pricing.ts";
import { createTemplateDemo } from "../demos/_template/demo.ts";
import type { LabelSummary, TemplateAssets } from "../demos/_template/demo.ts";
import type { IntakeDocumentV1 } from "../demos/_template/contracts.ts";

export const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function readJsonl(path: string): unknown[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

export function demoDir(demo: string): string {
  if (!/^[_a-z][a-z0-9_-]{0,40}$/.test(demo)) throw new Error(`Invalid demo folder name: ${demo}`);
  return join(ROOT, "demos", demo);
}

export function loadTemplateAssets(folder = "_template"): TemplateAssets {
  const dir = demoDir(folder);
  return {
    examples: readJsonl(join(dir, "data", "examples.jsonl")) as IntakeDocumentV1[],
    labels: readJsonl(join(dir, "evaluation", "labels.jsonl")) as LabelSummary[],
    fixtures: readJsonl(join(dir, "fixtures", "responses.jsonl")) as ReplayFixture[],
  };
}

export async function loadDemo(folder = "_template"): Promise<DemoDefinition> {
  if (folder !== "_template") throw new Error(`Unknown demo folder: ${folder}`);
  return createTemplateDemo(loadTemplateAssets(folder));
}

export function loadPolicyFile(): PolicyConfig {
  return loadPolicy(readJson(join(ROOT, "config", "policy.json")));
}

export function loadPricingFile(): PricingTable {
  const value = readJson(join(ROOT, "config", "pricing.json"));
  const check = PricingTableContract.validate(value);
  if (!check.ok) throw new Error("config/pricing.json is invalid.");
  return check.value;
}

/** True when the module at moduleUrl is the script Node was asked to run. */
export function isMain(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(fileURLToPath(moduleUrl)).toLowerCase() === resolve(entry).toLowerCase();
}
