// Locates the TypeScript compiler and esbuild without installing anything.
// Order: TSC_PATH / ESBUILD_PATH environment variables, this repository's
// node_modules/.bin, then the sibling "Case Study" checkout that already has
// both tools installed (see CONTRIBUTING.md). Paths are never printed with
// environment contents.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT } from "../node/demo-loader.ts";

const isWindows = process.platform === "win32";

function candidates(tool: "tsc" | "esbuild", envName: string): string[] {
  const exe = isWindows ? `${tool}.cmd` : tool;
  const fromEnv = process.env[envName];
  return [
    ...(fromEnv ? [fromEnv] : []),
    join(ROOT, "node_modules", ".bin", exe),
    resolve(ROOT, "..", "Case Study", "node_modules", ".bin", exe),
  ];
}

export function findTool(tool: "tsc" | "esbuild"): string {
  const envName = tool === "tsc" ? "TSC_PATH" : "ESBUILD_PATH";
  for (const c of candidates(tool, envName)) if (existsSync(c)) return c;
  throw new Error(`${tool} was not found. Set ${envName} to the executable path (see CONTRIBUTING.md).`);
}

export function runTool(tool: "tsc" | "esbuild", args: string[]): { status: number; stdout: string; stderr: string } {
  const path = findTool(tool);
  const quoted = [`"${path}"`, ...args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))].join(" ");
  const r = spawnSync(quoted, [], { encoding: "utf8", cwd: ROOT, shell: true });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}
