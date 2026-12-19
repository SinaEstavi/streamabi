#!/usr/bin/env node
import { createReadStream } from "node:fs";
import { parseArgs } from "node:util";
import { formatDemo, formatReportText } from "./format.js";
import { demo, buggyDecoder } from "./demo.js";
import {
  VERSION, DEFAULT_MAX_FUZZ_BYTES, DEFAULT_MAX_VERIFY_BYTES, DEFAULT_MAX_CASES, MAX_ALLOWED_CASES,
  StreamAbiError, SYNTHETIC_FIXTURES, checkChunkInvariant, isPartitionMode, createSSEDecoder,
  verifySSE, verifyHistory, type Provider, type VerifyOptions, type SyntheticFixture,
} from "./index.js";

const usage = [
  "streamabi verify-sse <file|-> --provider P [--profile PROFILE] [--lenient-eof] [--strict-utf8] [--show-payload] [--json]",
  "streamabi verify-history <history.json> --provider P [--stream <file>] [--profile PROFILE] [--show-payload] [--json]",
  "streamabi fuzz <file|--fixture NAME> --provider P [--profile PROFILE] [--mode auto|single|1byte|mid-utf8|mid-crlf|boundaries|single-cuts|sampled|exhaustive] [--seed N] [--max-cases N] [--compare turn|events] [--decoder reference|buggy] [--json]",
  "streamabi demo [--json]",
  "streamabi --help [--json]",
  "streamabi --version",
  "P = anthropic | openai-responses | gemini | generic (history excludes generic)",
  "PROFILE = gemini-rest | gemini-sdk-snake",
  "NAME = anthropic | openai-responses | gemini-rest | gemini-sdk-snake",
  "Exit 0 pass, 1 violation, 2 usage, parse, input or budget error.",
];
const argv = process.argv.slice(2);
const json = argv.includes("--json");
function usageError(): never { throw new StreamAbiError("USAGE"); }

async function read(file: string, max = DEFAULT_MAX_VERIFY_BYTES) {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    const input = file === "-" ? process.stdin : createReadStream(file);
    for await (const chunk of input) {
      size += chunk.length;
      if (size > max) throw new StreamAbiError("INPUT_TOO_LARGE");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } catch (err) {
    if (err instanceof StreamAbiError) throw err;
    throw new StreamAbiError("IO_ERROR");
  }
}

function integer(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) usageError();
  return Number(value);
}

function output(report: {ok: boolean; code: string}) {
  process.stdout.write((json ? JSON.stringify(report) : formatReportText(report)) + "\n");
  if (!report.ok) process.exitCode = ["INVALID_JSON", "INPUT_TOO_LARGE", "MAX_EVENT_BYTES",
    "MAX_EVENTS", "BUDGET_EXCEEDED"].includes(report.code) ? 2 : 1;
}

async function main() {
  const {values: v, positionals, tokens} = parseArgs({
    args: argv, strict: true, allowPositionals: true, tokens: true,
    options: {
      help: {type:"boolean"}, version: {type:"boolean"}, json: {type:"boolean"},
      "lenient-eof": {type:"boolean"}, "strict-utf8": {type:"boolean"}, "show-payload": {type:"boolean"},
      provider: {type:"string"}, profile: {type:"string"}, stream: {type:"string"}, fixture: {type:"string"},
      mode: {type:"string"}, seed: {type:"string"}, "max-cases": {type:"string"},
      compare: {type:"string"}, decoder: {type:"string"},
    },
  });
  const [command, file] = positionals;
  const flags = tokens.filter(t => t.kind === "option").map(t => t.name);
  if (new Set(flags).size !== flags.length || positionals.length > 2) usageError();
  function allow(...options: string[]) {
    if (flags.some(flag => flag !== "json" && !options.includes(flag))) usageError();
  }
  if (v.help || v.version) {
    allow(v.help ? "help" : "version");
    if (command !== undefined) usageError();
    console.log(json ? JSON.stringify({version: VERSION, ...(v.help && {usage})}) : v.help ? usage.join("\n") : VERSION);
    return;
  }
  if (command === "demo") {
    allow();
    if (file !== undefined) usageError();
    const result = await demo();
    if (json) return output(result);
    console.log(formatDemo(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const provider = v.provider;
  if (provider !== "anthropic" && provider !== "openai-responses" && provider !== "gemini" && provider !== "generic")
    usageError();
  const opts: VerifyOptions = {};
  if (v.profile !== undefined) {
    if (provider !== "gemini" || (v.profile !== "gemini-sdk-snake" && v.profile !== "gemini-rest")) usageError();
    opts.profile = v.profile;
  }
  const common = ["provider", "profile"];
  if (command === "verify-sse") {
    allow(...common, "show-payload", "lenient-eof", "strict-utf8");
    if (!file) usageError();
    return output(verifySSE(await read(file), provider, {
      ...opts, showPayload: !!v["show-payload"], strictEof: !v["lenient-eof"], strictUtf8: !!v["strict-utf8"],
    }));
  }
  if (command === "verify-history") {
    allow(...common, "show-payload", "stream");
    if (!file || provider === "generic" || (file === "-" && v.stream === "-")) usageError();
    const bytes = await read(file);
    let history: unknown;
    try { history = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes)); }
    catch { throw new StreamAbiError("INVALID_JSON"); }
    return output(verifyHistory(history, provider, {
      ...opts, showPayload: !!v["show-payload"], ...(v.stream !== undefined && {stream: await read(v.stream)}),
    }));
  }
  if (command !== "fuzz") usageError();
  allow(...common, "mode", "seed", "max-cases", "compare", "fixture", "decoder");
  const mode = v.mode ?? "auto", compare = v.compare ?? "turn";
  if (!isPartitionMode(mode) || (compare !== "turn" && compare !== "events")) usageError();
  if (v.decoder !== undefined && v.decoder !== "reference" && v.decoder !== "buggy") usageError();
  const maxCases = integer(v["max-cases"], DEFAULT_MAX_CASES);
  if (!maxCases || maxCases > MAX_ALLOWED_CASES) usageError();
  const seed = integer(v.seed, 1);
  let bytes: Buffer;
  if (v.fixture !== undefined) {
    if (file !== undefined || !Object.hasOwn(SYNTHETIC_FIXTURES, v.fixture)) usageError();
    const fixture: SyntheticFixture = SYNTHETIC_FIXTURES[v.fixture as keyof typeof SYNTHETIC_FIXTURES];
    if (fixture.provider !== provider || (opts.profile && opts.profile !== fixture.profile)) usageError();
    if (fixture.profile) opts.profile = fixture.profile;
    bytes = Buffer.from(fixture.sse);
  } else {
    if (!file) usageError();
    bytes = await read(file, DEFAULT_MAX_FUZZ_BYTES);
  }
  const factory = v.decoder === "buggy" ? buggyDecoder : createSSEDecoder;
  const result = await checkChunkInvariant(bytes, factory, { provider, mode, seed, maxCases, compare, ...opts });
  output({...result, ...identity(provider, opts)});
}
function identity(provider: Provider, opts: VerifyOptions) {
  return {provider, ...(provider === "gemini" && {profile: opts.profile ?? "gemini-rest"}), eofMode: "strict"};
}
main().catch(err => {
  const code = err instanceof StreamAbiError ? err.code : "USAGE";
  process.stderr.write((json ? JSON.stringify({ok: false, code}) : code) + "\n");
  process.exitCode = err instanceof StreamAbiError ? err.exitCode : 2;
});
