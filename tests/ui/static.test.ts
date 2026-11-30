// Acceptance tests 34 (UI static checks), 36 (timing and motion, Node part),
// 37 (UI semantics), and 35 (browser checks: harness present; the real-browser
// run is skipped here). Static checks do not prove computed contrast,
// keyboard usability, or mobile layout; the token contrast test computes
// ratios of declared token pairs only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../../node/demo-loader.ts";
import { withLoading } from "../../ui/loading.ts";
import { validateA11y } from "../../scripts/validate-a11y.ts";

const html = readFileSync(join(ROOT, "ui", "index.html"), "utf8");
const tokens = readFileSync(join(ROOT, "ui", "tokens.css"), "utf8");
const styles = readFileSync(join(ROOT, "ui", "styles.css"), "utf8");
const app = readFileSync(join(ROOT, "ui", "app.ts"), "utf8");
const bundle = existsSync(join(ROOT, "generated", "ui", "app.js")) ? readFileSync(join(ROOT, "generated", "ui", "app.js"), "utf8") : "";

const EMOJI = /\p{Extended_Pictographic}/u;
const HEX = /#[0-9a-fA-F]{3,8}\b/;

test("34a. no emoji used as icons in markup, styles, or scripts", () => {
  for (const [name, text] of [["index.html", html], ["styles.css", styles], ["tokens.css", tokens], ["app.ts", app]] as const) {
    assert.ok(!EMOJI.test(text), `${name} contains an emoji`);
  }
});

test("34b. no inline event handlers, no inline scripts or styles, no innerHTML", () => {
  assert.ok(!/\son[a-z]+\s*=/i.test(html), "inline event handler attribute");
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), "inline script");
  assert.ok(!/\sstyle\s*=/i.test(html), "inline style attribute");
  assert.ok(!/<style/i.test(html), "inline style element");
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(app), "HTML injection API in app.ts");
  if (bundle) assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(bundle), "HTML injection API in the bundle");
});

test("34c. raw hex colors appear only in tokens.css", () => {
  assert.ok(!HEX.test(styles.replace(/\/\*[\s\S]*?\*\//g, "")), "styles.css contains a raw hex color");
  assert.ok(!HEX.test(html), "index.html contains a raw hex color");
  assert.ok(!HEX.test(app), "app.ts contains a raw hex color");
  assert.ok(HEX.test(tokens));
});

test("34d. every input has a visible label and an associated error element", () => {
  const controls = [...html.matchAll(/<(input|select|textarea)\b([^>]*)>/g)];
  assert.ok(controls.length >= 4);
  for (const m of controls) {
    const attrs = m[2] ?? "";
    const id = /\sid="([^"]+)"/.exec(attrs)?.[1];
    assert.ok(id, `control without id: ${m[0]}`);
    assert.ok(new RegExp(`<label[^>]*\\sfor="${id}"[^>]*>[^<]+</label>`).test(html), `no visible label for #${id}`);
    const describedBy = /\saria-describedby="([^"]+)"/.exec(attrs)?.[1];
    assert.ok(describedBy, `#${id} has no aria-describedby`);
    assert.ok(new RegExp(`id="${describedBy}"[^>]*class="field-error"|class="field-error"[^>]*id="${describedBy}"`).test(html), `#${id} error element missing`);
  }
});

test("34e. no external or unversioned assets", () => {
  const refs = [...html.matchAll(/\s(?:src|href)="([^"]+)"/g)].map((m) => m[1] ?? "");
  for (const ref of refs) assert.ok(!/^(https?:)?\/\//i.test(ref), `external asset ${ref}`);
  assert.ok(!/@import\s+url\(\s*["']?https?:/i.test(styles + tokens));
});

function parseTokens(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) out[m[1] as string] = m[2] as string;
  return out;
}

function lum(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((s) => (s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)));
  return 0.2126 * (c[0] ?? 0) + 0.7152 * (c[1] ?? 0) + 0.0722 * (c[2] ?? 0);
}

function ratio(a: string, b: string): number {
  const x = lum(a);
  const y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

test("34f. declared token pairs meet 4.5:1 for text and 3:1 for focus and borders, in light and dark schemes", () => {
  const light = parseTokens(tokens.split("@media (prefers-color-scheme: dark)")[0] ?? "");
  const darkBlock = /@media \(prefers-color-scheme: dark\)\s*\{([\s\S]*?)\n\}/.exec(tokens)?.[1] ?? "";
  const dark = { ...light, ...parseTokens(darkBlock) };
  const textPairs: [string, string][] = [
    ["color-text", "color-bg"],
    ["color-text-muted", "color-bg"],
    ["color-text", "color-surface"],
    ["color-accent", "color-bg"],
    ["color-on-accent", "color-accent"],
    ["color-error", "color-bg"],
    ["color-success", "color-bg"],
    ["color-banner-text", "color-banner-bg"],
    ["color-disabled-text", "color-disabled-bg"],
  ];
  for (const [scheme, t] of [["light", light], ["dark", dark]] as const) {
    for (const [fg, bg] of textPairs) {
      const r = ratio(t[fg] as string, t[bg] as string);
      assert.ok(r >= 4.5, `${scheme} ${fg} on ${bg}: ${r.toFixed(2)}`);
    }
    for (const nonText of ["color-focus", "color-border"]) {
      const r = ratio(t[nonText] as string, t["color-bg"] as string);
      assert.ok(r >= 3, `${scheme} ${nonText} on color-bg: ${r.toFixed(2)}`);
    }
  }
});

test("34g. base typography, target sizes, focus styles, and small-screen rules are declared", () => {
  assert.match(tokens, /--font-size-base:\s*16px/);
  assert.match(tokens, /--line-height-base:\s*1\.5/);
  assert.match(tokens, /--target-min:\s*44px/);
  assert.match(styles, /button[\s\S]*?min-height:\s*var\(--target-min\)/);
  assert.match(styles, /min-width:\s*var\(--target-min\)/);
  assert.match(styles, /:focus-visible\s*\{[^}]*outline:\s*var\(--focus-width\)/);
  assert.match(styles, /overflow-wrap:\s*anywhere/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1"/);
  assert.ok(!/(?:^|[^-])width:\s*\d{4,}px/.test(styles), "fixed wide widths would cause horizontal scroll");
  assert.ok(!/linear-gradient|radial-gradient|backdrop-filter/.test(styles + tokens), "no gradients or glass effects");
});

test("36a. reduced motion disables nonessential transitions and animations", () => {
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*transition:\s*none !important/);
  assert.match(styles, /animation:\s*none !important/);
  assert.match(tokens, /@media \(prefers-reduced-motion: reduce\)[\s\S]*--motion-duration:\s*0ms/);
});

test("36b. with a 500 ms API delay, loading feedback appears within 300 ms (Node timers)", async () => {
  const started = Date.now();
  let shownAt: number | null = null;
  let hiddenAt: number | null = null;
  await withLoading(
    () => new Promise<string>((resolve) => setTimeout(() => resolve("ok"), 500)),
    () => (shownAt = Date.now() - started),
    () => (hiddenAt = Date.now() - started),
    { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }
  );
  assert.ok(shownAt !== null && shownAt < 300, `shown at ${String(shownAt)} ms`);
  assert.ok(hiddenAt !== null && hiddenAt >= 450);
  let shownFast = false;
  await withLoading(async () => "fast", () => (shownFast = true), () => {}, { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) });
  assert.equal(shownFast, false, "fast requests do not flicker");
  await assert.rejects(withLoading(async () => 1, () => {}, () => {}, { setTimeout: () => 0, clearTimeout: () => {} }, 300));
});

test("37. errors use aria-describedby, loading uses a live status region, data uses a captioned table", () => {
  assert.match(html, /id="status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(app, /setStatus\("Working\. Waiting for the server\."\)/);
  assert.match(app, /setAttribute\("aria-invalid", "true"\)/);
  assert.match(app, /setAttribute\("aria-busy"/);
  assert.match(html, /<table>\s*<caption>[^<]+<\/caption>/);
  const headers = [...html.matchAll(/<th scope="col">([^<]+)<\/th>/g)].map((m) => m[1]);
  assert.ok(headers.length >= 8 && headers.every((h) => h && h.length > 0));
  assert.match(html, /class="table-wrap" tabindex="0" role="region"/);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /class="skip-link" href="#main"/);
});

test("35a. the browser harness exists and its result validator rejects failing or incomplete results", () => {
  const harness = readFileSync(join(ROOT, "ui", "a11y-check.ts"), "utf8");
  for (const check of ["no horizontal overflow", "controls at least 44px", "visible focus styles", "text contrast at least 4.5:1", "base line height 1.5"]) {
    assert.ok(harness.includes(check), check);
  }
  const ok = (width: number) => ({
    schemaVersion: 1,
    revision: "abc",
    viewport: { width, height: 800 },
    checks: ["no horizontal overflow", "base font size 16px", "base line height 1.5", "controls at least 44px", "visible focus styles", "text contrast at least 4.5:1", "inputs have visible labels"].map((name) => ({ name, pass: true, detail: "" })),
    pass: true,
  });
  assert.equal(validateA11y([ok(375), ok(1280)], "abc").pass, true);
  assert.equal(validateA11y([ok(375)], "abc").pass, false, "a missing viewport fails");
  assert.equal(validateA11y([ok(375), ok(1280)], "other").pass, false, "a stale revision fails");
  const bad = ok(1280);
  (bad.checks[0] as { pass: boolean }).pass = false;
  assert.equal(validateA11y([ok(375), bad], "abc").pass, false);
});

test(
  "35b. UI browser checks at 375px and 1280px in a real browser",
  { skip: "Requires a real browser. Open the built page with #a11y-check at 375px and 1280px, save each #a11y-result JSON, and run scripts/validate-a11y.ts. Not run in this offline build." },
  () => {}
);

test(
  "36c. UI timing in a real browser with an injected 500 ms API delay",
  { skip: "Requires a real browser and a running server. The Node test 36b covers the loading helper with real timers." },
  () => {}
);
