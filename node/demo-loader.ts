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
import { createCreDemo } from "../demos/cre-loan-tieout/demo.ts";
import type { CreAssets } from "../demos/cre-loan-tieout/demo.ts";
import type { LoanFileV1, ServicingRecordV1 } from "../demos/cre-loan-tieout/contracts.ts";

/** Registered demo folders. */
export const DEMO_FOLDERS: readonly string[] = ["_template", "cre-loan-tieout"];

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

export function loadCreAssets(folder = "cre-loan-tieout"): CreAssets {
  const dir = demoDir(folder);
  return {
    examples: readJsonl(join(dir, "data", "examples.jsonl")) as LoanFileV1[],
    servicing: readJsonl(join(dir, "data", "servicing.jsonl")) as ServicingRecordV1[],
    labels: readJsonl(join(dir, "evaluation", "labels.jsonl")) as LabelSummary[],
    fixtures: readJsonl(join(dir, "fixtures", "responses.jsonl")) as ReplayFixture[],
  };
}

export async function loadDemo(folder = "_template"): Promise<DemoDefinition> {
  if (folder === "_template") return createTemplateDemo(loadTemplateAssets(folder));
  if (folder === "cre-loan-tieout") return createCreDemo(loadCreAssets(folder));
  throw new Error(`Unknown demo folder: ${folder}`);
}

/** The demo folder that generated/selected-demo.ts was built for, or null. */
export function selectedDemoFolder(): string | null {
  const path = join(ROOT, "generated", "selected-demo.ts");
  if (!existsSync(path)) return null;
  return /export const DEMO_FOLDER = "([^"]+)";/.exec(readFileSync(path, "utf8"))?.[1] ?? null;
}

/** Command-line value for a flag; the last occurrence wins so `npm run x -- --demo y` overrides a default. */
export function argValue(name: string, fallback: string): string {
  const i = process.argv.lastIndexOf(name);
  return (i >= 0 ? process.argv[i + 1] : undefined) ?? fallback;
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
