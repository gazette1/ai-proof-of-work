// Artifact hashing for evaluation provenance and the release gate.
// Text is normalized to LF before hashing so checkouts on any OS agree.

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { sha256 } from "../kernel/contracts.ts";
import type { ArtifactVersions, Provenance } from "../kernel/evaluation.ts";
import { ROOT, demoDir } from "./demo-loader.ts";

export function readNormalized(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
}

export function filesUnder(dir: string, filter: (name: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...filesUnder(full, filter));
    else if (filter(name)) out.push(full);
  }
  return out;
}

async function hashFiles(paths: string[]): Promise<string> {
  const parts: string[] = [];
  for (const p of paths) {
    const rel = p.slice(ROOT.length).split("\\").join("/");
    parts.push(`${rel}\n${existsSync(p) ? readNormalized(p) : "<missing>"}`);
  }
  return sha256(parts.join("\n\u0000\n"));
}

const CORE_WORKFLOW_FILES = ["demo.ts", "contracts.ts", "workflow.ts", "generator.ts"];

/** Other top-level demo modules (rules, parsers) also define workflow behavior. */
function extraWorkflowFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((n) => n.endsWith(".ts") && !CORE_WORKFLOW_FILES.includes(n))
    .sort();
}

function optional(path: string): string[] {
  return existsSync(path) ? [path] : [];
}

export async function computeArtifactVersions(folder: string): Promise<ArtifactVersions> {
  const dir = demoDir(folder);
  return {
    dataHash: await hashFiles([join(dir, "data", "generator.json"), join(dir, "data", "examples.jsonl"), ...optional(join(dir, "data", "servicing.jsonl"))]),
    labelsHash: await hashFiles([join(dir, "evaluation", "labels.jsonl"), join(dir, "evaluation", "thresholds.json")]),
    promptHash: await hashFiles(filesUnder(join(dir, "prompts"), (n) => n.endsWith(".ts") || n.endsWith(".md"))),
    workflowHash: await hashFiles([...CORE_WORKFLOW_FILES, ...extraWorkflowFiles(dir)].map((f) => join(dir, f))),
    fixtureHash: await hashFiles([join(dir, "fixtures", "responses.jsonl"), join(dir, "fixtures", "manifest.json")]),
    codeHash: await hashFiles([...filesUnder(join(ROOT, "kernel"), (n) => n.endsWith(".ts")), join(ROOT, "config", "policy.json")]),
    pricingHash: await hashFiles([join(ROOT, "config", "pricing.json")]),
  };
}

export function gitProvenance(): Provenance {
  const rev = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", cwd: ROOT });
  const status = spawnSync("git", ["status", "--porcelain"], { encoding: "utf8", cwd: ROOT });
  return {
    gitRevision: rev.status === 0 ? rev.stdout.trim() : null,
    dirty: status.status === 0 ? status.stdout.trim().length > 0 : null,
  };
}
