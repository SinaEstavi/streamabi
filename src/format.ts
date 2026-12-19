import type { demo } from "./demo.js";
import type { Finding } from "./rules.js";

type Demo = Awaited<ReturnType<typeof demo>>;

export function formatDemo(result: Demo) {
  const rows = ["streamabi demo " + result.code, "reference " + result.reference.code];
  for (const [name, control] of [["split UTF-8", result.utf8], ["split CRLF", result.crlf]] as const) {
    const c = control.counterexample;
    rows.push(name + " " + control.code + (c ? " cuts=[" + c.offsets.join(",") + "] path=" +
      c.firstDiffPath + " expected=" + c.expectedHash + " actual=" + c.actualHash : ""));
  }
  rows.push("drop-sig " + result.history.code);
  return rows.join("\n");
}

function formatFindingLine(f: Finding): string {
  const parts = [f.code];
  if (f.path) parts.push("path=" + f.path);
  if (f.eventIndex !== undefined) parts.push("event=" + f.eventIndex);
  if (f.blockIndex !== undefined) parts.push("block=" + f.blockIndex);
  return parts.join(" ");
}
export function formatReportText(report: { ok: boolean; code: string; findings?: Finding[] }) {
  const {code, ok, findings, ...details} = report;
  const lines = ["streamabi " + (ok ? "PASS" : "FAIL " + code)];
  for (const finding of findings ?? []) lines.push(formatFindingLine(finding));
  lines.push(...Object.entries(details).map(([k,v]) => k + "=" + JSON.stringify(v)));
  return lines.join("\n");
}
