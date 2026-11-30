// Browser-native computed-style and layout assertions. No library dependency.
// Load the page with the URL fragment #a11y-check at 375px and 1280px widths;
// the harness writes a revision-tagged JSON result into #a11y-result and
// window.__a11yResult. scripts/validate-a11y.ts validates saved results.
// Static checks alone do not prove contrast, keyboard use, or mobile layout.

export interface A11yCheck {
  name: string;
  pass: boolean;
  detail: string;
}

export interface A11yResult {
  schemaVersion: 1;
  revision: string;
  viewport: { width: number; height: number };
  userAgent: string;
  checkedAt: string;
  checks: A11yCheck[];
  pass: boolean;
}

function parseColor(value: string): [number, number, number, number] | null {
  const m = /rgba?\(([^)]+)\)/.exec(value);
  if (!m || !m[1]) return null;
  const parts = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1];
}

function luminance([r, g, b]: [number, number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrastRatio(fg: [number, number, number, number], bg: [number, number, number, number]): number {
  const a = luminance(fg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function effectiveBackground(node: Element | null): [number, number, number, number] {
  let current: Element | null = node;
  while (current) {
    const c = parseColor(getComputedStyle(current).backgroundColor);
    if (c && c[3] > 0) return c;
    current = current.parentElement;
  }
  return [255, 255, 255, 1];
}

function visible(e: Element): boolean {
  const r = e.getBoundingClientRect();
  const s = getComputedStyle(e);
  return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
}

export function runChecks(revision: string): A11yResult {
  const checks: A11yCheck[] = [];
  const root = document.documentElement;
  checks.push({
    name: "no horizontal overflow",
    pass: root.scrollWidth <= root.clientWidth,
    detail: `scrollWidth ${root.scrollWidth}, clientWidth ${root.clientWidth}`,
  });
  const body = getComputedStyle(document.body);
  checks.push({ name: "base font size 16px", pass: body.fontSize === "16px", detail: body.fontSize });
  checks.push({ name: "base line height 1.5", pass: body.lineHeight === "24px", detail: body.lineHeight });

  const controls = Array.from(document.querySelectorAll("button, input, select, textarea, a[href]")).filter(visible);
  const small = controls.filter((c) => {
    if (c.classList.contains("skip-link")) return false;
    const r = c.getBoundingClientRect();
    return r.height < 44 || r.width < 44;
  });
  checks.push({ name: "controls at least 44px", pass: small.length === 0, detail: `${small.length} of ${controls.length} below 44px` });

  const noFocus: string[] = [];
  for (const c of controls) {
    (c as HTMLElement).focus();
    const s = getComputedStyle(c);
    const ring = s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 2;
    if (!ring && s.boxShadow === "none") noFocus.push(c.id || c.tagName);
  }
  (document.activeElement as HTMLElement | null)?.blur();
  checks.push({ name: "visible focus styles", pass: noFocus.length === 0, detail: noFocus.length ? noFocus.join(", ") : "all controls show a focus ring" });

  const lowContrast: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const parent = node.parentElement;
    if (parent && node.textContent && node.textContent.trim() && visible(parent)) {
      const fg = parseColor(getComputedStyle(parent).color);
      if (fg) {
        const ratio = contrastRatio(fg, effectiveBackground(parent));
        if (ratio < 4.5) lowContrast.push(`${parent.tagName}#${parent.id}: ${ratio.toFixed(2)}`);
      }
    }
    node = walker.nextNode();
  }
  checks.push({ name: "text contrast at least 4.5:1", pass: lowContrast.length === 0, detail: lowContrast.slice(0, 10).join("; ") || "all text passes" });

  const unlabeled = Array.from(document.querySelectorAll("input, select, textarea")).filter((i) => {
    const id = i.getAttribute("id");
    return !id || !document.querySelector(`label[for="${id}"]`);
  });
  checks.push({ name: "inputs have visible labels", pass: unlabeled.length === 0, detail: `${unlabeled.length} unlabeled` });

  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce) {
    const animated = Array.from(document.querySelectorAll("*")).filter((e) => {
      const s = getComputedStyle(e);
      return parseFloat(s.transitionDuration) > 0 || (s.animationName !== "none" && parseFloat(s.animationDuration) > 0);
    });
    checks.push({ name: "reduced motion disables transitions", pass: animated.length === 0, detail: `${animated.length} animated elements` });
  }
  return {
    schemaVersion: 1,
    revision,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    userAgent: navigator.userAgent,
    checkedAt: new Date().toISOString(),
    checks,
    pass: checks.every((c) => c.pass),
  };
}

if (typeof window !== "undefined" && window.location.hash === "#a11y-check") {
  window.setTimeout(() => {
    const revision = (document.querySelector('meta[name="pow-revision"]') as HTMLMetaElement | null)?.content ?? "unknown";
    const result = runChecks(revision);
    (window as unknown as { __a11yResult: A11yResult }).__a11yResult = result;
    const pre = document.createElement("pre");
    pre.id = "a11y-result";
    pre.textContent = JSON.stringify(result, null, 2);
    document.body.appendChild(pre);
  }, 1000);
}
