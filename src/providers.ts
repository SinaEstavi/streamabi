import { anthropic } from "./anthropic.js";
import { canonicalJson, record, sha256Prefix8 } from "./canonical.js";
import { gemini } from "./gemini.js";
import { responses } from "./responses.js";
import { checkProvider, parseJson, requireRule, Violation, type Assembler, type Finding } from "./rules.js";
import { decodeSse, type SSEOptions, type SSEEvent, type SSEStatus } from "./sse.js";
import { StreamAbiError, type GeminiProfile, type Input, type JsonObject, type Provider } from "./types.js";

export interface ProfileOptions { profile?: GeminiProfile }
export interface VerifyOptions extends ProfileOptions, SSEOptions { showPayload?: boolean }
export interface Report {
  ok: boolean;
  code: string;
  provider: Provider;
  profile?: GeminiProfile;
  findings: Finding[];
  turnHash?: string;
  payload?: unknown;
}
export interface SSEReport extends Report, SSEStatus {}

export function failure(err: unknown): Finding {
  if (err instanceof Violation) return err.finding;
  return {code: err instanceof StreamAbiError ? err.code : "INVALID_INPUT"};
}

function assembler(provider: Provider, profile: GeminiProfile): Assembler {
  switch (provider) {
    case "anthropic": return anthropic();
    case "openai-responses": return responses();
    case "gemini": return gemini(profile);
    case "generic": {
      const values: unknown[] = [];
      return { accept(value) { values.push(value); }, finish() { return {values}; } };
    }
  }
}

// Accept framed SSE or already-parsed provider events. This API returns payload.
export function assembleTurn(provider: Provider, events: readonly unknown[], opts: ProfileOptions = {}): JsonObject {
  checkProvider(provider, opts.profile);
  const state = assembler(provider, opts.profile ?? "gemini-rest");
  events.forEach((event, eventIndex) => {
    try {
      if (record(event) && typeof event.data === "string" && !("type" in event)) {
        const data = parseJson(event.data);
        if ((provider === "anthropic" || provider === "openai-responses") &&
          event.event && event.event !== "message")
          requireRule(record(data) && event.event === data.type, "EVENT_TYPE");
        state.accept(data);
      } else state.accept(event);
    } catch (err) {
      throw new Violation({ ...failure(err), eventIndex });
    }
  });
  const turn = state.finish();
  canonicalJson(turn);
  return turn;
}

export function baseReport(provider: Provider, opts: ProfileOptions): Report {
  checkProvider(provider, opts.profile);
  const report: Report = { ok: true, code: "PASS", provider, findings: [] };
  if (provider === "gemini") report.profile = opts.profile ?? "gemini-rest";
  return report;
}

export function verifySSE(input: Input, provider: Provider, opts?: VerifyOptions): SSEReport;
export function verifySSE(input: Input, opts: VerifyOptions & {provider: Provider}): SSEReport;
export function verifySSE(input: Input, config: Provider | (VerifyOptions & {provider: Provider}), options: VerifyOptions = {}): SSEReport {
  const opts = typeof config === "string" ? options : config;
  const provider = typeof config === "string" ? config : config.provider;
  const report = baseReport(provider, opts);
  let status: SSEStatus = {
    inputBytes: typeof input === "string" ? Buffer.byteLength(input) : input.length, eventCount: 0,
    eofMode: opts.strictEof === false ? "lenient" : "strict", trailingDiscarded: false,
  };
  let events: SSEEvent[] = [];
  try {
    ({events, ...status} = decodeSse(input, opts));
    const turn = assembleTurn(provider, events, opts);
    report.turnHash = sha256Prefix8(canonicalJson(turn));
  } catch (err) {
    const finding = failure(err);
    report.ok = false;
    report.code = finding.code;
    report.findings.push(finding);
  }
  if (opts.showPayload === true) report.payload = events;
  return {...report, ...status};
}
