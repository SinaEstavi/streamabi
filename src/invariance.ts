import { canonicalJson, findFirstDiffPath, sha256Prefix8 } from "./canonical.js";
import { generatePartitions, sliceByOffsets, type PartitionScheduleOptions } from "./partitions.js";
import { assembleTurn, type ProfileOptions } from "./providers.js";
import { checkProvider, Violation } from "./rules.js";
import {
  DEFAULT_MAX_AGGREGATE_REPLAY_BYTES, DEFAULT_MAX_EVENTS, DEFAULT_MAX_FUZZ_BYTES, DEFAULT_TIME_BUDGET_MS,
  inputBytes, limit, StreamAbiError, type DecoderFactory, type Input, type Provider,
} from "./types.js";

type Emitted<T> = T extends readonly (infer E)[] ? E : T;
export function fromAsyncDecoder<T>(
  fn: (chunks: AsyncIterable<Uint8Array>) => T | Promise<T>,
): DecoderFactory<Emitted<T>> {
  return () => {
    const chunks: Uint8Array[] = [];
    return {
      push(bytes) { chunks.push(new Uint8Array(bytes)); return []; },
      async end() {
        const result = await fn({
          async *[Symbol.asyncIterator]() {
            for (const chunk of chunks) yield new Uint8Array(chunk);
          },
        });
        return (Array.isArray(result) ? result : [result]) as Emitted<T>[];
      },
    };
  };
}

export interface InvarianceOptions<T = unknown> extends PartitionScheduleOptions, ProfileOptions {
  provider?: Provider;
  compare?: "turn" | "events";
  expected?: unknown;
  normalize?: (events: T[]) => unknown;
  timeBudgetMs?: number;
  maxShrinkProbes?: number;
}
export interface Counterexample {
  offsets: number[];
  firstDiffPath: string;
  expectedHash: string;
  actualHash: string;
}
export interface InvarianceReport {
  ok: boolean;
  code: string;
  compare: "turn" | "events";
  mode: string;
  seed: number;
  inputBytes: number;
  cases: number;
  plannedCases: number;
  truncatedByBudget: boolean;
  aggregateReplayBytes: number;
  oracleChecked: boolean;
  counterexample?: Counterexample;
  shrinkComplete?: boolean;
}
export class ChunkInvariantError extends StreamAbiError {
  constructor(readonly report: InvarianceReport) {
    super(report.code, report.code, 1);
    this.name = "ChunkInvariantError";
  }
}

type Result = { canonical: string; code?: string };
function difference(offsets: readonly number[], expected: Result, actual: Result): Counterexample {
  return {
    offsets: [...offsets],
    firstDiffPath: expected.code || actual.code ? "$" : findFirstDiffPath(expected.canonical, actual.canonical),
    expectedHash: sha256Prefix8(expected.code ?? expected.canonical),
    actualHash: sha256Prefix8(actual.code ?? actual.canonical),
  };
}

// Merge groups first, then remove one cut at a time. Restart after every
// successful merge because it may make a previously necessary cut redundant.
async function reduceCuts(initial: number[], fails: (candidate: number[]) => Promise<boolean>) {
  let cuts = initial;
  let size = Math.ceil(cuts.length / 2);
  while (cuts.length > 1 && size > 0) {
    let reduced = false;
    for (let i = 0; i < cuts.length; i += size) {
      const candidate = [...cuts.slice(0, i), ...cuts.slice(i + size)];
      if (candidate.length && await fails(candidate)) {
        cuts = candidate;
        size = Math.min(size, Math.ceil(cuts.length / 2));
        reduced = true;
        break;
      }
    }
    if (!reduced) size = Math.floor(size / 2);
  }
}

const exhausted = Symbol("budget");
async function run<T>(
  input: Input, factory: DecoderFactory<T>, opts: InvarianceOptions<T>, only?: readonly number[],
): Promise<InvarianceReport> {
  const timeout = limit(opts.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS, 2_147_483_647);
  const deadline = performance.now() + timeout;
  const bytes = new Uint8Array(inputBytes(input, DEFAULT_MAX_FUZZ_BYTES));
  const schedule = generatePartitions(bytes, only ? {...opts, mode: "single"} : opts);
  const requested = only ? [{ offsets: only }] : schedule.cases;
  const compare = opts.compare ?? "turn";
  if (compare !== "turn" && compare !== "events") throw new StreamAbiError("INVALID_COMPARE");
  if (typeof factory !== "function") throw new StreamAbiError("INVALID_DECODER");
  if (opts.provider !== undefined || opts.profile !== undefined) checkProvider(opts.provider ?? "generic", opts.profile);
  if (only) sliceByOffsets(bytes, only);
  const replay = opts.maxAggregateReplayBytes ?? DEFAULT_MAX_AGGREGATE_REPLAY_BYTES;
  // The empty cut set reuses the baseline. Both baseline runs cost bytes.
  let slots = bytes.length ? Math.floor(replay / bytes.length) - 2 : Infinity;
  const cases = requested.filter(c => c.offsets.length === 0 || slots-- > 0);
  const trimmed = cases.length !== requested.length;
  if (schedule.requestedMode === "exhaustive" && (trimmed || replay < bytes.length * 2))
    throw new StreamAbiError("EXHAUSTIVE_EXCEEDS_REPLAY_BUDGET");
  const probes = limit(opts.maxShrinkProbes ?? 512, 2048);
  const report: InvarianceReport = {
    ok: false, code: "BUDGET_EXCEEDED", compare, mode: trimmed ? schedule.requestedMode : schedule.effectiveMode, seed: schedule.seed,
    inputBytes: bytes.length, cases: 0, plannedCases: cases.length, truncatedByBudget: trimmed || schedule.truncatedByBudget,
    aggregateReplayBytes: 0, oracleChecked: false,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const alarm = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(exhausted), Math.max(1, deadline - performance.now()));
  });
  function checkTime() {
    if (performance.now() >= deadline) throw exhausted;
  }
  function normalize(value: unknown): string {
    if (!Array.isArray(value)) return canonicalJson(value);
    if (opts.normalize) return canonicalJson(opts.normalize(value));
    if (compare === "turn" && opts.provider)
      return canonicalJson(assembleTurn(opts.provider, value, opts));
    return canonicalJson(value);
  }

  const instances = new WeakSet<object>();
  async function replayCase(offsets: readonly number[]): Promise<Result> {
    checkTime();
    if (report.aggregateReplayBytes + bytes.length > replay) throw exhausted;
    report.aggregateReplayBytes += bytes.length;
    const events: T[] = [];
    try {
      const decoder = factory();
      if (instances.has(decoder)) return { code: "SHARED_STATE", canonical: "null" };
      instances.add(decoder);
      function append(batch: T[]) {
        if (!Array.isArray(batch) || batch.length + events.length > DEFAULT_MAX_EVENTS)
          throw new Error();
        for (const value of batch) events.push(value);
      }
      for (const chunk of sliceByOffsets(bytes, offsets)) {
        checkTime();
        append(await decoder.push(chunk));
      }
      checkTime();
      append(await decoder.end());
    } catch (err) {
      if (err === exhausted) throw err;
      return { code: "DECODER_THROW", canonical: "null" };
    }
    checkTime();
    try { return { canonical: normalize(events) }; }
    catch (err) {
      // Only classify JSON errors from our own provider projection. Never
      // propagate a callback's error code or message into a report.
      const parseError = !opts.normalize && compare === "turn" && opts.provider &&
        err instanceof Violation && err.code === "INVALID_JSON";
      return { code: parseError ? "INVALID_JSON" : "NON_CANONICAL_OUTPUT", canonical: "null" };
    }
  }

  async function verify() {
    let oracle: Result | undefined;
    if (Object.hasOwn(opts, "expected")) {
      try { oracle = { canonical: normalize(opts.expected) }; }
      catch { throw new StreamAbiError("INVALID_ORACLE"); }
    }
    const baseline = await replayCase([]);
    if (baseline.code) {
      report.code = baseline.code;
      report.counterexample = difference([], oracle ?? { canonical: "null" }, baseline);
      return;
    }
    const repeat = await replayCase([]);
    if (repeat.code || repeat.canonical !== baseline.canonical) {
      report.code = repeat.code ?? "SHARED_STATE";
      report.counterexample = difference([], baseline, repeat);
      return;
    }
    if (!cases.length) throw exhausted;
    for (const c of cases) {
      const result = c.offsets.length ? await replayCase(c.offsets) : baseline;
      report.cases++;
      if (result.code || result.canonical !== baseline.canonical) {
        // Invalid JSON only after splitting is a decoder violation, even if a
        // malformed single-buffer recording would instead be a parse error.
        report.code = result.code === "INVALID_JSON" ? "CHUNK_MISMATCH" : result.code ?? "CHUNK_MISMATCH";
        report.counterexample = difference(c.offsets, baseline, result);
        report.shrinkComplete = false;
        let used = 0;
        await reduceCuts([...c.offsets], async candidate => {
          if (++used > probes) throw exhausted;
          const test = await replayCase(candidate);
          if (test.code !== result.code || (!test.code && test.canonical === baseline.canonical)) return false;
          report.counterexample = difference(candidate, baseline, test);
          return true;
        });
        report.shrinkComplete = true;
        return;
      }
    }
    checkTime();
    if (oracle) {
      report.oracleChecked = true;
      if (oracle.canonical !== baseline.canonical) {
        report.code = "ORACLE_MISMATCH";
        report.counterexample = difference([], oracle, baseline);
        return;
      }
    }
    report.ok = true;
    report.code = "PASS";
  }

  try { await Promise.race([verify(), alarm]); }
  catch (err) {
    if (err !== exhausted) throw err;
    report.truncatedByBudget = true;
  } finally { clearTimeout(timer); }
  return { ...report };
}

export function checkChunkInvariant<T>(input: Input, factory: DecoderFactory<T>, opts: InvarianceOptions<T> = {}) {
  return run(input, factory, opts);
}
export async function assertChunkInvariant<T>(input: Input, factory: DecoderFactory<T>, opts: InvarianceOptions<T> = {}) {
  const report = await checkChunkInvariant(input, factory, opts);
  if (!report.ok) throw new ChunkInvariantError(report);
  return report;
}
export async function shrinkCounterexample<T>(input: Input, factory: DecoderFactory<T>,
  offsets: readonly number[], opts: InvarianceOptions<T> = {}): Promise<Counterexample> {
  const report = await run(input, factory, opts, offsets);
  if (!report.counterexample) throw new StreamAbiError(report.ok ? "NOT_FAILING" : report.code);
  return report.counterexample;
}
