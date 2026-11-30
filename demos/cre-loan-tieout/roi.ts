// Executive ROI arithmetic for roi.json. Every input is a labeled placeholder
// assumption that a reader replaces with their own measurement. The output is
// a capacity value proxy, not cash savings.
// Usage: node demos/cre-loan-tieout/roi.ts --write   (recomputes outputs and sensitivity in roi.json)

export interface RoiInput {
  name: string;
  label: string;
  unit: string;
  value: number;
  classification: "ASSUMPTION" | "MEASURED" | "SOURCED";
  basis: string;
  measurementDate: string | null;
  low: number;
  base: number;
  high: number;
}

export interface RoiOutputs {
  proposedHoursPerFile: number;
  quarterlyCapacityHours: number;
  capacityValueProxy: number;
  quarterlyRunningCost: number;
  netQuarterlyValueProxy: number;
  breakEvenQuarters: number | null;
}

export interface SensitivityRow {
  scenario: string;
  currentHoursPerFile: number;
  exceptionRate: number;
  filesPerQuarter: number;
  quarterlyCapacityHours: number;
  capacityValueProxy: number;
  netQuarterlyValueProxy: number;
}

export interface RoiModel {
  schemaVersion: 1;
  synthetic: true;
  note: string;
  period: "quarter";
  inputs: RoiInput[];
  formulas: Record<string, string>;
  outputs: RoiOutputs;
  sensitivity: SensitivityRow[];
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

function value(model: RoiModel, name: string): number {
  const input = model.inputs.find((i) => i.name === name);
  if (!input || !Number.isFinite(input.value)) throw new Error(`ROI input ${name} is missing`);
  return input.value;
}

interface Values {
  Hc: number;
  Hr: number;
  E: number;
  He: number;
  F: number;
  W: number;
  A: number;
  Cm: number;
  Co: number;
  Ci: number;
}

function compute(v: Values): RoiOutputs {
  const proposed = v.Hr + v.E * v.He;
  const hours = v.F * v.A * (v.Hc - proposed);
  const capacity = hours * v.W;
  const running = v.F * v.A * v.Cm + v.Co;
  const net = capacity - running;
  return {
    proposedHoursPerFile: round2(proposed),
    quarterlyCapacityHours: round2(hours),
    capacityValueProxy: round2(capacity),
    quarterlyRunningCost: round2(running),
    netQuarterlyValueProxy: round2(net),
    breakEvenQuarters: net > 0 ? round2(v.Ci / net) : null,
  };
}

export function computeRoi(model: RoiModel): { outputs: RoiOutputs; sensitivity: SensitivityRow[] } {
  const base: Values = {
    Hc: value(model, "Hc"),
    Hr: value(model, "Hr"),
    E: value(model, "E"),
    He: value(model, "He"),
    F: value(model, "F"),
    W: value(model, "W"),
    A: value(model, "A"),
    Cm: value(model, "Cm"),
    Co: value(model, "Co"),
    Ci: value(model, "Ci"),
  };
  const range = (name: string) => {
    const i = model.inputs.find((x) => x.name === name);
    if (!i) throw new Error(`ROI input ${name} is missing`);
    return { low: i.low, base: i.base, high: i.high };
  };
  const hc = range("Hc");
  const e = range("E");
  const f = range("F");
  const rows: SensitivityRow[] = [];
  for (const [hcName, hcValue] of [["low", hc.low], ["base", hc.base], ["high", hc.high]] as const) {
    for (const [eName, eValue] of [["low", e.low], ["base", e.base], ["high", e.high]] as const) {
      const out = compute({ ...base, Hc: hcValue, E: eValue });
      rows.push({
        scenario: `current hours ${hcName}, exception rate ${eName}`,
        currentHoursPerFile: hcValue,
        exceptionRate: eValue,
        filesPerQuarter: base.F,
        quarterlyCapacityHours: out.quarterlyCapacityHours,
        capacityValueProxy: out.capacityValueProxy,
        netQuarterlyValueProxy: out.netQuarterlyValueProxy,
      });
    }
  }
  for (const [fName, fValue] of [["low", f.low], ["high", f.high]] as const) {
    const out = compute({ ...base, F: fValue });
    rows.push({
      scenario: `files per quarter ${fName}, other inputs base`,
      currentHoursPerFile: base.Hc,
      exceptionRate: base.E,
      filesPerQuarter: fValue,
      quarterlyCapacityHours: out.quarterlyCapacityHours,
      capacityValueProxy: out.capacityValueProxy,
      netQuarterlyValueProxy: out.netQuarterlyValueProxy,
    });
  }
  return { outputs: compute(base), sensitivity: rows };
}

const entry = typeof process !== "undefined" ? process.argv[1] ?? "" : "";
if (entry.replace(/\\/g, "/").endsWith("demos/cre-loan-tieout/roi.ts") && process.argv.includes("--write")) {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const path = fileURLToPath(new URL("./roi.json", import.meta.url));
  const model = JSON.parse(readFileSync(path, "utf8")) as RoiModel;
  const { outputs, sensitivity } = computeRoi(model);
  writeFileSync(path, `${JSON.stringify({ ...model, outputs, sensitivity }, null, 2)}\n`);
  process.stdout.write("roi.json outputs and sensitivity recomputed\n");
}
