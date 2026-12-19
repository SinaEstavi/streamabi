import { record } from "./canonical.js";
import { StreamAbiError, type GeminiProfile, type JsonObject, type Provider } from "./types.js";

export interface Finding {
  code: string;
  eventIndex?: number;
  blockIndex?: number;
  path?: string;
}
export class Violation extends StreamAbiError {
  constructor(readonly finding: Finding) {
    super(finding.code, finding.code, 1);
  }
}
export function requireRule(ok: unknown, code: string, blockIndex?: number, path?: string): asserts ok {
  if (!ok) throw new Violation({ code, ...(blockIndex === undefined ? {} : { blockIndex }), ...(path ? {path} : {}) });
}
export function obj(x: unknown): JsonObject {
  requireRule(record(x), "INVALID_SHAPE");
  return x;
}
export function array(x: unknown): unknown[] {
  requireRule(Array.isArray(x), "INVALID_SHAPE");
  return x;
}
export function str(x: unknown, code = "INVALID_SHAPE"): string {
  requireRule(typeof x === "string", code);
  return x;
}
export function nonempty(x: unknown, code = "INVALID_SHAPE"): string {
  const value = str(x, code);
  requireRule(value.length > 0, code);
  return value;
}
export function index(x: unknown): number {
  requireRule(typeof x === "number" && Number.isSafeInteger(x) && x >= 0, "INVALID_INDEX");
  return x;
}
export function parseJson(s: string, code = "INVALID_JSON"): unknown {
  try { return JSON.parse(s); }
  catch { throw new Violation({code}); }
}
export function checkProvider(provider: Provider, profile?: GeminiProfile) {
  if (!["anthropic", "openai-responses", "gemini", "generic"].includes(provider))
    throw new StreamAbiError("INVALID_PROVIDER");
  if (profile !== undefined && (provider !== "gemini" ||
    (profile !== "gemini-rest" && profile !== "gemini-sdk-snake")))
    throw new StreamAbiError("INVALID_PROFILE");
}
export interface Assembler {
  accept(value: unknown): void;
  finish(): JsonObject;
}
