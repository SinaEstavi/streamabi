import { array, index, nonempty, obj, requireRule, str, type Assembler } from "./rules.js";
import type { GeminiProfile } from "./types.js";

export function signatureKey(profile: GeminiProfile) {
  return profile === "gemini-rest" ? "thoughtSignature" : "thought_signature";
}

export function checkParts(parts: unknown[], profile: GeminiProfile) {
  const key = signatureKey(profile);
  const other = key === "thoughtSignature" ? "thought_signature" : "thoughtSignature";
  let inCalls = false;
  parts.forEach((part, i) => {
    const p = obj(part);
    requireRule(!Object.hasOwn(p, other), "PROFILE_MISMATCH", i);
    const signed = Object.hasOwn(p, key);
    if (signed) nonempty(p[key], "OPAQUE_FIELD_LOST");
    if ("thought" in p) requireRule(typeof p.thought === "boolean", "INVALID_SHAPE", i);
    if ("text" in p) str(p.text);
    if ("function_call" in p)
      requireRule(profile === "gemini-sdk-snake" && !("functionCall" in p), "PROFILE_MISMATCH", i);
    const call = "functionCall" in p || "function_call" in p;
    if (call) {
      const fn = obj(p.functionCall ?? p.function_call);
      nonempty(fn.name);
      if ("args" in fn) requireRule(typeof fn.args === "object" && fn.args !== null &&
        !Array.isArray(fn.args), "INVALID_TOOL_JSON", i);
      requireRule(inCalls ? !signed : signed, inCalls ? "SIGNATURE_PLACEMENT" : "OPAQUE_FIELD_LOST", i);
    } else requireRule("text" in p || signed || "executableCode" in p || "codeExecutionResult" in p ||
      "inlineData" in p || "fileData" in p, "UNSUPPORTED_PART", i);
    inCalls = call;
  });
}

export function gemini(profile: GeminiProfile): Assembler {
  const candidates: { index: number; content: { role: string; parts: unknown[] } }[] = [];
  const positions = new Map<number, number>();
  let chunks = 0;
  return {
    accept(value) {
      const e = obj(value);
      requireRule(!("error" in e), "PROVIDER_ERROR");
      if (!("candidates" in e) && ("usageMetadata" in e || "usage_metadata" in e)) return;
      const indices = new Set<number>();
      array(e.candidates).forEach((candidate, j) => {
        const c = obj(candidate);
        const i = index(c.index ?? j);
        requireRule(!indices.has(i), "BLOCK_ORDER_DRIFT", i);
        indices.add(i);
        if (!("content" in c) && ("finishReason" in c || "finish_reason" in c)) return;
        const content = obj(c.content);
        const role = str(content.role ?? "model");
        requireRule(role === "model", "INVALID_ROLE", i);
        if (!positions.has(i)) {
          positions.set(i, candidates.length);
          candidates.push({index: i, content: {role, parts: []}});
        }
        const parts = candidates[positions.get(i)!]!.content.parts;
        for (const p of array(content.parts)) parts.push(p);
      });
      chunks++;
    },
    finish() {
      requireRule(chunks && candidates.length, "INCOMPLETE_STREAM");
      for (const candidate of candidates) checkParts(candidate.content.parts, profile);
      return { candidates };
    },
  };
}
