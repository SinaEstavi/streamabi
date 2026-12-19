import { createHash } from "node:crypto";
import { StreamAbiError, type JsonObject } from "./types.js";

export const sha256Prefix8 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 8);
export function record(x: unknown): x is JsonObject {
  return x !== null && typeof x === "object" && !Array.isArray(x);
}

// Construct a JSON-only snapshot without calling user-provided toJSON methods.
// Limit both depth and expanded size (a small DAG can encode an enormous tree).
export function canonicalJson(value: unknown): string {
  let remaining = 1_000_000, chars = 16 * 1024 * 1024;
  const seen = new Set<object>();
  function reject(): never { throw new StreamAbiError("NON_CANONICAL_OUTPUT", "NON_CANONICAL_OUTPUT", 1); }
  function visit(v: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > 128) reject();
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "string") {
      if ((chars -= v.length) < 0) reject();
      return v;
    }
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v !== "object" || seen.has(v)) return reject();
    seen.add(v);
    const keys = Object.keys(v);
    if (keys.length > remaining || Object.getOwnPropertySymbols(v).length) reject();
    if (Array.isArray(v)) {
      if (keys.length !== v.length) reject();
      const a = [];
      for (let i = 0; i < v.length; i++) {
        if (!Object.hasOwn(v, i)) reject();
        a.push(visit(v[i], depth + 1));
      }
      seen.delete(v);
      return a;
    }
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) reject();
    const copy: JsonObject = Object.create(null);
    for (const k of keys.sort()) {
      if ((chars -= k.length) < 0) reject();
      copy[k] = visit((v as JsonObject)[k], depth + 1);
    }
    seen.delete(v);
    return copy;
  }
  return JSON.stringify(visit(value, 0));
}

const safeKeys = new Set([
  "data", "event", "id", "retry", "text", "type", "input", "signature", "thinking", "content",
  "output", "call_id", "arguments", "encrypted_content", "candidates", "parts", "thoughtSignature",
  "thought_signature", "thought", "functionCall", "function_call", "index", "role", "stop_reason",
]);

// Even JSON property names can contain private payloads.
export function findFirstDiffPath(expected: string, actual: string): string {
  function diff(a: unknown, b: unknown, path: string): string | undefined {
    if (a === b) return;
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const d = diff(a[i], b[i], path + "[" + i + "]");
        if (d) return d;
      }
    } else if (record(a) && record(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const child = safeKeys.has(key) ? path + "." + key : path + "[*]";
        if (!Object.hasOwn(a, key) || !Object.hasOwn(b, key)) return child;
        const d = diff(a[key], b[key], child);
        if (d) return d;
      }
    } else return path;
    return undefined;
  }
  return diff(JSON.parse(expected), JSON.parse(actual), "$") ?? "$";
}
