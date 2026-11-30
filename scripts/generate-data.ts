// Seeded synthetic-data generator CLI.
// Usage: node scripts/generate-data.ts --demo _template [--check]
// Writes examples, labels, and authored fixtures. --check compares instead of writing.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../kernel/contracts.ts";
import type { Json } from "../kernel/contracts.ts";
import { argValue, demoDir, isMain, readJson } from "../node/demo-loader.ts";
import { generate } from "../demos/_template/generator.ts";
import type { GeneratorConfig } from "../demos/_template/generator.ts";
import { fixtureHash } from "../demos/_template/demo.ts";
import { generate as generateCre } from "../demos/cre-loan-tieout/generator.ts";
import type { GeneratorConfig as CreGeneratorConfig } from "../demos/cre-loan-tieout/generator.ts";
import { sha256 } from "../kernel/contracts.ts";

const arg = argValue;

export function jsonl(records: readonly unknown[]): string {
  return records.map((r) => canonicalJson(r as Json)).join("\n") + "\n";
}

export async function renderGenerated(folder: string): Promise<Record<string, string>> {
  const dir = demoDir(folder);
  const configText = readFileSync(join(dir, "data", "generator.json"), "utf8");
  const config = readJson(join(dir, "data", "generator.json")) as GeneratorConfig;
  if (config.synthetic !== true || config.schemaVersion !== 1) throw new Error("generator.json must be schemaVersion 1 and synthetic.");
  if (folder === "cre-loan-tieout") return renderCre(dir, configText, readJson(join(dir, "data", "generator.json")) as CreGeneratorConfig);
  if (folder !== "_template") throw new Error(`Unknown demo folder: ${folder}`);
  const data = await generate(config);
  const manifest = {
    schemaVersion: 1,
    synthetic: true,
    demo: folder,
    generator: { seed: config.seed, configHash: await sha256(configText.replace(/\r\n/g, "\n")) },
    fixtureCount: data.fixtures.length,
    fixtureHash: await fixtureHash(data.fixtures),
    origins: { authored: data.fixtures.filter((f) => f.origin === "authored").length, recorded: data.fixtures.filter((f) => f.origin === "recorded").length },
    note: "Authored fixtures were written by the seeded generator. They are not recordings of any model.",
    entries: data.fixtures.map((f) => ({ key: f.key, origin: f.origin, requestHash: f.requestHash })),
  };
  return {
    [join(dir, "data", "examples.jsonl")]: jsonl(data.examples),
    [join(dir, "evaluation", "labels.jsonl")]: jsonl(data.labels),
    [join(dir, "fixtures", "responses.jsonl")]: jsonl(data.fixtures),
    [join(dir, "fixtures", "manifest.json")]: JSON.stringify(manifest, null, 2) + "\n",
  };
}

async function renderCre(dir: string, configText: string, config: CreGeneratorConfig): Promise<Record<string, string>> {
  const data = await generateCre(config);
  const manifest = {
    schemaVersion: 1,
    synthetic: true,
    demo: "cre-loan-tieout",
    generator: { seed: config.seed, configHash: await sha256(configText.replace(/\r\n/g, "\n")) },
    fixtureCount: data.fixtures.length,
    fixtureHash: await fixtureHash(data.fixtures),
    origins: { authored: data.fixtures.filter((f) => f.origin === "authored").length, recorded: data.fixtures.filter((f) => f.origin === "recorded").length },
    note: "Authored fixtures were written by the seeded generator from each case definition. They are not model output and not recordings of any model.",
    entries: data.fixtures.map((f) => ({ key: f.key, origin: f.origin, requestHash: f.requestHash })),
  };
  return {
    [join(dir, "data", "examples.jsonl")]: jsonl(data.examples),
    [join(dir, "data", "servicing.jsonl")]: jsonl(data.servicing),
    [join(dir, "evaluation", "labels.jsonl")]: jsonl(data.labels),
    [join(dir, "fixtures", "responses.jsonl")]: jsonl(data.fixtures),
    [join(dir, "fixtures", "manifest.json")]: JSON.stringify(manifest, null, 2) + "\n",
  };
}

async function main(): Promise<void> {
  const folder = arg("--demo", "_template");
  const check = process.argv.includes("--check");
  const files = await renderGenerated(folder);
  let stale = 0;
  for (const [path, content] of Object.entries(files)) {
    if (check) {
      const current = existsSync(path) ? readFileSync(path, "utf8").replace(/\r\n/g, "\n") : null;
      if (current !== content) {
        stale += 1;
        process.stderr.write(`stale: ${path}\n`);
      }
    } else {
      writeFileSync(path, content);
      process.stdout.write(`wrote ${path}\n`);
    }
  }
  if (check) {
    process.stdout.write(stale === 0 ? "generated data is current\n" : `${stale} generated file(s) are stale\n`);
    process.exitCode = stale === 0 ? 0 : 1;
  }
}

if (isMain(import.meta.url)) {
  await main();
}
