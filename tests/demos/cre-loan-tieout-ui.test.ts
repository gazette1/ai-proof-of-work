// Static UI checks for the CRE loan-file tie-out page (acceptance tests 34 and
// 37 applied to the demo's own page). Static checks do not prove computed
// contrast, keyboard use, or mobile layout; the browser harness and a manual
// keyboard review remain reviewer requirements.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../../node/demo-loader.ts";

const dir = join(ROOT, "demos", "cre-loan-tieout", "ui");
const html = readFileSync(join(dir, "index.html"), "utf8");
const css = readFileSync(join(dir, "demo.css"), "utf8");
const app = readFileSync(join(dir, "app.ts"), "utf8");
const tokens = readFileSync(join(ROOT, "ui", "tokens.css"), "utf8");
const bundlePath = join(ROOT, "generated", "ui", "app.js");
const bundle = existsSync(bundlePath) ? readFileSync(bundlePath, "utf8") : "";

const EMOJI = /\p{Extended_Pictographic}/u;
const HEX = /#[0-9a-fA-F]{3,8}\b/;

test("CRE UI: no emoji, inline handlers, inline scripts or styles, HTML injection APIs, or raw colors", () => {
  for (const [name, text] of [["index.html", html], ["demo.css", css], ["app.ts", app]] as const) assert.ok(!EMOJI.test(text), `${name} contains an emoji`);
  assert.ok(!/\son[a-z]+\s*=/i.test(html));
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html));
  assert.ok(!/\sstyle\s*=/i.test(html) && !/<style/i.test(html));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(app));
  if (bundle) assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(bundle));
  assert.ok(!HEX.test(css.replace(/\/\*[\s\S]*?\*\//g, "")), "demo.css uses tokens only");
  assert.ok(!HEX.test(html) && !HEX.test(app));
  assert.ok(!/linear-gradient|radial-gradient|backdrop-filter/.test(css));
});

test("CRE UI: the REPLAY banner, the authored-fixture label, and the synthetic label are persistent", () => {
  assert.match(html, /class="mode-bar"/);
  assert.match(css, /\.mode-bar\s*\{[^}]*position:\s*sticky/);
  assert.match(html, /REPLAY:<\/strong> recorded or authored fixture; no model API calls/);
  assert.match(html, /Authored fixture:<\/strong> the extraction step replays figures written by the demo author\. It is not model output\./);
  assert.match(html, /Synthetic data:/);
});

test("CRE UI: every static control has a visible label and an error element; dynamic radios are labeled", () => {
  const controls = [...html.matchAll(/<(input|select|textarea)\b([^>]*)>/g)];
  assert.ok(controls.length >= 2);
  for (const m of controls) {
    const attrs = m[2] ?? "";
    const id = /\sid="([^"]+)"/.exec(attrs)?.[1];
    assert.ok(id);
    assert.ok(new RegExp(`<label[^>]*\\sfor="${id}"[^>]*>[^<]+</label>`).test(html), `no label for #${id}`);
    const describedBy = /\saria-describedby="([^"]+)"/.exec(attrs)?.[1];
    assert.ok(describedBy && new RegExp(`id="${describedBy}"[^>]*class="field-error"`).test(html), `#${id} error element`);
  }
  assert.match(html, /<fieldset class="files" aria-describedby="file-error">\s*<legend>/);
  assert.match(app, /label\.htmlFor = `file-\$\{ex\.id\}`/);
  assert.match(app, /setAttribute\("aria-invalid", "true"\)/);
});

test("CRE UI: tables have captions and column headers, stack on small screens, and results never rely on color alone", () => {
  const tables = [...html.matchAll(/<table>\s*<caption id="[^"]+">[^<]+<\/caption>/g)];
  assert.equal(tables.length, 4);
  assert.match(css, /@media \(max-width: 760px\)[\s\S]*td::before\s*\{[^}]*content:\s*attr\(data-label\)/);
  assert.match(app, /td\.dataset\.label = label/);
  for (const word of ["Ties", "Differs", "Blocking", "Review", "Informational", "Pass at threshold", "Not computed"]) assert.ok(app.includes(`"${word}"`), word);
  assert.match(css, /\.badge\[data-kind="REVIEW"\][\s\S]*?border-style:\s*dashed/);
  assert.match(css, /\.badge\[data-kind="INFORMATIONAL"\][\s\S]*?border-style:\s*dotted/);
});

test("CRE UI: targets, base type, focus, loading feedback, live status, and reduced motion", () => {
  assert.match(css, /a\.cite\s*\{[^}]*min-height:\s*var\(--target-min\)[^}]*min-width:\s*var\(--target-min\)/);
  assert.match(css, /\.file-option input\s*\{[^}]*height:\s*var\(--target-min\)/);
  assert.match(tokens, /--font-size-base:\s*16px/);
  assert.match(html, /<link rel="stylesheet" href="styles\.css" \/>/, "kernel styles supply focus rings and the reduced-motion rule");
  assert.match(html, /id="status" class="status" role="status" aria-live="polite"/);
  assert.match(app, /setStatus\("Working\. Waiting for the server\."\)/);
  assert.match(app, /withLoading\(/);
  assert.match(app, /setAttribute\("aria-busy"/);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /class="skip-link" href="#main"/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1"/);
  assert.ok(!/(?:^|[^-])width:\s*\d{4,}px/.test(css));
});

test("CRE UI: the visitor flow shows results before any passcode, and the passcode appears only in the approval panel", () => {
  const approvalStart = html.indexOf('id="approval-panel"');
  const passcode = html.indexOf('id="passcode-input"');
  assert.ok(approvalStart > 0 && passcode > approvalStart, "the passcode field lives inside the approval panel");
  assert.equal([...html.matchAll(/type="password"/g)].length, 1);
  assert.match(html, /Everything above is visible without a passcode\. Only the approval needs one\./);
  assert.match(app, /No passcode is needed to see results\./);
});
