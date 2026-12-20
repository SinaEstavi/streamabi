import { isHostedResult } from "./anthropic.js";
import { canonicalJson, record, sha256Prefix8 } from "./canonical.js";
import { checkParts, signatureKey } from "./gemini.js";
import { assembleTurn, baseReport, failure, type Report, type VerifyOptions } from "./providers.js";
import { isHostedTool } from "./responses.js";
import { array, nonempty, obj, parseJson, requireRule } from "./rules.js";
import { decodeSse, type SSEStatus } from "./sse.js";
import { DEFAULT_MAX_VERIFY_BYTES, limit, type GeminiProfile, type Input, type JsonObject, type Provider } from "./types.js";

export interface HistoryOptions extends VerifyOptions {
  stream?: Input;
  expected?: JsonObject;
}
export interface HistoryReport extends Report, Partial<SSEStatus> {
  compared: boolean;
}
type ReplayProvider = Exclude<Provider, "generic">;

function assistant(history: unknown) {
  if (Array.isArray(history) && !history.some(v => record(v) && "role" in v)) return history;
  const messages = Array.isArray(history) ? history : obj(history).messages ?? [history];
  const last = array(messages).findLast(v => record(v) && v.role === "assistant");
  requireRule(last, "MISSING_ASSISTANT");
  return array(obj(last).content);
}

function openai(history: unknown) {
  const items = array(Array.isArray(history) ? history : obj(history).input ?? obj(history).output);
  // Skip trailing inputs, then stop at the preceding turn boundary.
  let first = -1, end = items.length;
  for (let i = end - 1; i >= 0; i--) {
    const item = obj(items[i]);
    if (item.type === "function_call_output" || item.role === "user") {
      if (i === end - 1) { end--; continue; }
      // A user message cannot separate reasoning from its call.
      const prior = items[i - 1];
      if (item.role === "user" && record(prior) && prior.type === "reasoning")
        requireRule(obj(items[i + 1]).type !== "function_call", "BLOCK_ORDER_DRIFT");
      break;
    }
    if (item.type === "reasoning" || item.type === "function_call" || isHostedTool(item.type) ||
      (item.type === "message" && item.role === "assistant")) first = i;
  }
  requireRule(first >= 0, "MISSING_ASSISTANT");
  return items.slice(first, end);
}

function parts(history: unknown) {
  if (record(history) && "candidates" in history) {
    return array(history.candidates).map((candidate, i) => {
      const c = obj(candidate);
      return { index: c.index ?? i, ...model(obj(c.content)) };
    });
  }
  const contents = Array.isArray(history) ? history : obj(history).contents ?? [history];
  const last = array(contents).findLast(v => record(v) && v.role === "model");
  requireRule(last, "MISSING_ASSISTANT");
  return [{ index: 0, ...model(obj(last)) }];
}
function model(content: JsonObject) {
  requireRule(content.role === "model", "INVALID_ROLE");
  return { parts: array(content.parts) };
}

function opaqueKey(p: JsonObject, provider: ReplayProvider, profile: GeminiProfile) {
  if (provider === "gemini") return signatureKey(profile);
  if (provider === "openai-responses") return p.type === "reasoning" ? "encrypted_content" : undefined;
  if (p.type === "redacted_thinking") return "data";
  if (p.type === "thinking") return "signature";
  return undefined;
}

function compareBlocks(actual: unknown[], expected: unknown[], provider: ReplayProvider, profile: GeminiProfile) {
  requireRule(actual.length === expected.length, "BLOCK_ORDER_DRIFT");
  const tokens = new Set(expected.map(value => {
    const b = obj(value);
    const key = opaqueKey(b, provider, profile);
    return key ? b[key] : undefined;
  }));
  expected.forEach((value, i) => {
    const a = obj(actual[i]), b = obj(value);
    const key = opaqueKey(b, provider, profile);
    requireRule(a.type === b.type && a.id === b.id && a.call_id === b.call_id, "BLOCK_ORDER_DRIFT", i);
    if (key && b[key] != null) {
      requireRule(a[key] != null && a[key] !== "", "OPAQUE_FIELD_LOST", i, "$." + key);
      if (a[key] !== b[key]) requireRule(false,
        tokens.has(a[key]) ? "BLOCK_ORDER_DRIFT" : "SIGNATURE_MUTATED", i, "$." + key);
    } else if (key) requireRule(a[key] == null, "BLOCK_ORDER_DRIFT", i);
    // OpenAI permits summary/status metadata to differ in a replay.
    if (provider === "openai-responses") {
      if (a.type === "function_call")
        requireRule(a.arguments === b.arguments && a.name === b.name, "TOOL_DRIFT", i);
    } else requireRule(canonicalJson(a) === canonicalJson(b), "BLOCK_ORDER_DRIFT", i);
  });
}

function checkHistory(history: unknown, provider: ReplayProvider, profile: GeminiProfile, expected?: JsonObject) {
  if (provider === "gemini") {
    const actual = parts(history);
    const wanted = expected && parts(expected);
    requireRule(!wanted || wanted.length === actual.length, "BLOCK_ORDER_DRIFT");
    actual.forEach((candidate, i) => {
      const prior = wanted?.[i];
      if (prior) {
        requireRule(prior.index === candidate.index, "BLOCK_ORDER_DRIFT", i);
        compareBlocks(candidate.parts, prior.parts, provider, profile);
      }
      checkParts(candidate.parts, profile);
    });
    return;
  }
  const extract = provider === "anthropic" ? assistant : openai;
  const actual = extract(history);
  if (expected) compareBlocks(actual, extract(expected), provider, profile);
  let tool = false, reasoning = false;
  actual.forEach((value, i) => {
    const b = obj(value);
    const key = opaqueKey(b, provider, profile);
    if (provider === "anthropic") {
      if (key) {
        requireRule(!tool, "BLOCK_ORDER_DRIFT", i);
        nonempty(b[key], "OPAQUE_FIELD_LOST");
        if (b.type === "thinking") requireRule(typeof b.thinking === "string", "INVALID_SHAPE", i);
      } else if (b.type === "tool_use" || b.type === "server_tool_use") {
        tool = true;
        requireRule(record(b.input), "INVALID_TOOL_JSON", i);
      } else requireRule(isHostedResult(b.type) ||
        (b.type === "text" && typeof b.text === "string"), "INVALID_SHAPE", i);
    } else {
      nonempty(b.id, "ITEM_IDENTITY");
      if (b.type === "reasoning") {
        if (!expected || b.encrypted_content != null) nonempty(b.encrypted_content, "OPAQUE_FIELD_LOST");
        reasoning = true;
      } else if (b.type === "function_call") {
        if (reasoning) requireRule(obj(actual[i - 1]).type === "reasoning", "BLOCK_ORDER_DRIFT", i);
        nonempty(b.call_id, "ITEM_IDENTITY");
        parseJson(nonempty(b.arguments, "INVALID_TOOL_JSON"), "INVALID_TOOL_JSON");
        reasoning = false;
      }
    }
  });
}

export function verifyHistory(history: unknown, provider: ReplayProvider, opts?: HistoryOptions): HistoryReport;
export function verifyHistory(history: unknown, opts: HistoryOptions & {provider: ReplayProvider}): HistoryReport;
export function verifyHistory(history: unknown, config: ReplayProvider | (HistoryOptions & {provider: ReplayProvider}),
  options: HistoryOptions = {}): HistoryReport {
  const opts = typeof config === "string" ? options : config;
  const provider = typeof config === "string" ? config : config.provider;
  const report: HistoryReport = { ...baseReport(provider, opts), compared: false };
  try {
    requireRule(provider === "anthropic" || provider === "gemini" || provider === "openai-responses", "INVALID_PROVIDER");
    const canon = canonicalJson(history);
    requireRule(Buffer.byteLength(canon) <= limit(opts.maxVerifyInputBytes, DEFAULT_MAX_VERIFY_BYTES), "INPUT_TOO_LARGE");
    let expected = opts.expected;
    if (opts.stream !== undefined) {
      const { events, ...status } = decodeSse(opts.stream, opts);
      Object.assign(report, status);
      expected = assembleTurn(provider, events, opts);
    }
    let replay = history;
    if (record(history) && Object.hasOwn(history, "turn2Request")) {
      replay = history.turn2Request;
      if (!expected && history.turn1 !== undefined) {
        const original = obj(history.turn1);
        switch (provider) {
          case "anthropic": expected = {role: "assistant", content: original.blocks}; break;
          case "openai-responses": expected = {output: original.items}; break;
          case "gemini": expected = {role: "model", parts: original.parts}; break;
        }
        // An embedded baseline must itself satisfy the structural rules.
        checkHistory(expected, provider, opts.profile ?? "gemini-rest");
      }
    }
    report.compared = expected !== undefined;
    checkHistory(replay, provider, opts.profile ?? "gemini-rest", expected);
    report.turnHash = sha256Prefix8(canon);
  } catch (err) {
    const finding = failure(err);
    report.ok = false;
    report.code = finding.code;
    report.findings.push(finding);
  }
  if (opts.showPayload === true) report.payload = history;
  return report;
}
