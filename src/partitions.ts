import {
  DEFAULT_MAX_AGGREGATE_REPLAY_BYTES,
  DEFAULT_MAX_CASES,
  DEFAULT_MAX_FUZZ_BYTES,
  DEFAULT_SAMPLE_COUNT,
  DEFAULT_SEED,
  MAX_ALLOWED_CASES,
  MAX_EXHAUSTIVE_BYTES,
  limit,
  StreamAbiError,
  type PartitionMode,
} from "./types.js";

export const ALL_PARTITION_MODES: readonly PartitionMode[] = [
  "auto",
  "single",
  "1byte",
  "mid-utf8",
  "mid-crlf",
  "boundaries",
  "single-cuts",
  "sampled",
  "exhaustive",
];

export interface PartitionCase {
  readonly id: number;
  readonly strategy: string;
  readonly offsets: readonly number[];
}

export interface PartitionScheduleOptions {
  readonly mode?: PartitionMode;
  readonly seed?: number;
  readonly sampleCount?: number;
  readonly maxCases?: number;
  readonly maxFuzzInputBytes?: number;
  readonly maxFuzzBytes?: number;
  readonly maxAggregateReplayBytes?: number;
}

export interface PartitionSchedule {
  readonly requestedMode: PartitionMode;
  readonly effectiveMode: string;
  readonly inputBytes: number;
  readonly seed: number;
  readonly strategies: readonly string[];
  readonly cases: readonly PartitionCase[];
  readonly plannedCases: number;
  readonly truncatedByBudget: boolean;
  readonly aggregateReplayBytes: number;
}

export function isPartitionMode(value: string): value is PartitionMode {
  return (ALL_PARTITION_MODES as readonly string[]).includes(value);
}

const MASK_64 = 0xffffffffffffffffn;

function splitmix64(x: bigint): bigint {
  let z = (x + 0x9e3779b97f4a7c15n) & MASK_64;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK_64;
  return (z ^ (z >> 31n)) & MASK_64;
}

export interface Prng {
  nextU64(): bigint;
  nextInt(maxExclusive: number): number;
}

export function createXorshift128Plus(seed: number): Prng {
  if (!Number.isInteger(seed) || seed < 0 || !Number.isSafeInteger(seed)) {
    throw new StreamAbiError(
      "INVALID_SEED",
      "PRNG seed must be a non-negative safe integer",
      2,
    );
  }
  let s0 = splitmix64(BigInt(seed));
  let s1 = splitmix64(s0 ^ 0x243f6a8885a308d3n);
  if (s0 === 0n && s1 === 0n) {
    s1 = 1n;
  }

  function nextU64(): bigint {
    let x = s0;
    const y = s1;
    s0 = y;
    x = (x ^ ((x << 23n) & MASK_64)) & MASK_64;
    x = (x ^ (x >> 17n)) & MASK_64;
    x = (x ^ y ^ (y >> 26n)) & MASK_64;
    s1 = x;
    return (s1 + y) & MASK_64;
  }

  return {
    nextU64,
    nextInt(maxExclusive: number): number {
      if (maxExclusive <= 1) {
        return 0;
      }
      return Number(nextU64() % BigInt(maxExclusive));
    },
  };
}

export function sliceByOffsets(bytes: Uint8Array, offsets: readonly number[]): Uint8Array[] {
  const n = bytes.byteLength;
  if (n === 0) {
    if (offsets.length > 0) {
      throw new StreamAbiError("INVALID_OFFSETS", "Empty buffer cannot have interior cut offsets", 2);
    }
    return [new Uint8Array(0)];
  }
  if (offsets.length === 0) {
    return [new Uint8Array(bytes)];
  }
  const chunks: Uint8Array[] = [];
  let prev = 0;
  for (let i = 0; i < offsets.length; i++) {
    const cut = offsets[i]!;
    if (!Number.isInteger(cut) || cut <= prev || cut >= n) {
      throw new StreamAbiError(
        "INVALID_OFFSETS",
        "Partition cut offsets must be strictly increasing integers within [1, n - 1]",
        2,
      );
    }
    chunks.push(new Uint8Array(bytes.subarray(prev, cut)));
    prev = cut;
  }
  chunks.push(bytes.slice(prev, n));
  return chunks;
}

export function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) {
    total += c.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function isContinuationByte(b: number | undefined): boolean {
  return b !== undefined && (b & 0xc0) === 0x80;
}

export function findMidUtf8Offsets(bytes: Uint8Array): number[] {
  const n = bytes.byteLength;
  const cuts: number[] = [];
  let i = 0;
  while (i < n) {
    const b0 = bytes[i]!;
    if (b0 < 0x80) {
      i += 1;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf && i + 1 < n && isContinuationByte(bytes[i + 1])) {
      cuts.push(i + 1);
      i += 2;
      continue;
    }
    if (
      b0 >= 0xe0 &&
      b0 <= 0xef &&
      i + 2 < n &&
      isContinuationByte(bytes[i + 1]) &&
      isContinuationByte(bytes[i + 2])
    ) {
      cuts.push(i + 1, i + 2);
      i += 3;
      continue;
    }
    if (
      b0 >= 0xf0 &&
      b0 <= 0xf4 &&
      i + 3 < n &&
      isContinuationByte(bytes[i + 1]) &&
      isContinuationByte(bytes[i + 2]) &&
      isContinuationByte(bytes[i + 3])
    ) {
      cuts.push(i + 1, i + 2, i + 3);
      i += 4;
      continue;
    }
    i += 1;
  }
  return cuts;
}

export function findMidCrlfOffsets(bytes: Uint8Array): number[] {
  const n = bytes.byteLength;
  const cuts: number[] = [];
  for (let i = 0; i + 1 < n; i++) {
    if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) {
      cuts.push(i + 1);
    }
  }
  return cuts;
}

export function findInterestingOffsets(bytes: Uint8Array): number[] {
  const n = bytes.byteLength;
  const set = new Set<number>();
  const done = Buffer.from("data: [DONE]");

  if (n >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    set.add(1);
    set.add(2);
    if (n > 3) {
      set.add(3);
    }
  }

  for (const o of findMidUtf8Offsets(bytes)) {
    set.add(o);
  }
  for (const o of findMidCrlfOffsets(bytes)) {
    set.add(o);
  }

  for (let i = 0; i < n; i++) {
    const b = bytes[i]!;
    if (b === 100 && bytes[i + 11] === 93 &&
        Buffer.from(bytes.subarray(i, i + 12)).equals(done)) {
      for (let j = 1; j < 12; j++) set.add(i + j);
    }
    if (b === 0x3a) {
      if (i + 1 < n) {
        set.add(i + 1);
      }
      if (i + 2 < n && bytes[i + 1] === 0x20) {
        set.add(i + 2);
      }
    } else if (b === 0x0a && i + 1 < n && bytes[i + 1] === 0x0a) {
      set.add(i + 1);
    } else if (b === 0x0d && i + 1 < n && bytes[i + 1] === 0x0d) {
      set.add(i + 1);
    } else if (
      b === 0x0d &&
      i + 3 < n &&
      bytes[i + 1] === 0x0a &&
      bytes[i + 2] === 0x0d &&
      bytes[i + 3] === 0x0a
    ) {
      set.add(i + 2);
    }
  }

  return Array.from(set)
    .filter((o) => o >= 1 && o < n)
    .sort((a, b) => a - b);
}

function maskOffsets(mask: number): number[] {
  const offsets = [];
  for (let i = 1; mask; i++, mask >>>= 1) if (mask & 1) offsets.push(i);
  return offsets;
}

export function generatePartitions(bytes: Uint8Array, opts: PartitionScheduleOptions = {}): PartitionSchedule {
  const mode = opts.mode ?? "auto";
  if (!isPartitionMode(mode)) throw new StreamAbiError("INVALID_MODE");
  const maxBytes = limit(opts.maxFuzzInputBytes ?? opts.maxFuzzBytes, DEFAULT_MAX_FUZZ_BYTES);
  if (!(bytes instanceof Uint8Array)) throw new StreamAbiError("INVALID_INPUT");
  const n = bytes.length;
  if (n > maxBytes) throw new StreamAbiError("FUZZ_MAX_INPUT_BYTES");
  const seed = opts.seed ?? DEFAULT_SEED;
  const prng = createXorshift128Plus(seed);
  const samples = limit(opts.sampleCount ?? DEFAULT_SAMPLE_COUNT, MAX_ALLOWED_CASES);
  const maxCases = limit(opts.maxCases ?? DEFAULT_MAX_CASES, MAX_ALLOWED_CASES);
  const replay = limit(opts.maxAggregateReplayBytes, DEFAULT_MAX_AGGREGATE_REPLAY_BYTES);
  const capacity = Math.min(maxCases, n ? Math.floor(replay / n) : maxCases);
  if (!capacity) throw new StreamAbiError("REPLAY_BUDGET");
  const total = n <= MAX_EXHAUSTIVE_BYTES ? 2 ** Math.max(n - 1, 0) : Infinity;
  if (mode === "exhaustive" && total === Infinity) throw new StreamAbiError("EXHAUSTIVE_TOO_LARGE");
  if (mode === "exhaustive" && total > capacity) {
    throw new StreamAbiError(total > maxCases ? "EXHAUSTIVE_EXCEEDS_MAX_CASES" : "EXHAUSTIVE_EXCEEDS_REPLAY_BUDGET");
  }

  const cases: PartitionCase[] = [];
  const seen = new Set<string>();
  const effectiveMode = mode === "auto" && total <= capacity ? "exhaustive" : mode;
  let truncatedByBudget = false;
  function add(strategy: PartitionMode, offsets: number[]) {
    const key = offsets.join(",");
    if (seen.has(key)) return true;
    if (cases.length >= capacity) {
      truncatedByBudget = true;
      return false;
    }
    seen.add(key);
    cases.push({ id: cases.length, strategy, offsets });
    return true;
  }

  function sampled() {
    // Sample without replacement. A deterministic prefix of masks fills any remaining
    // slots if duplicate draws dominate a small partition space.
    const target = Math.min(total, cases.length + samples);
    const width = Math.min(64, n - 1);
    for (let i = 0; i < samples * 3 && cases.length < target; i++) {
      if (n <= MAX_EXHAUSTIVE_BYTES) {
        if (!add("sampled", maskOffsets(prng.nextInt(total)))) return;
      } else {
        const count = 1 + prng.nextInt(width);
        const cuts = new Set<number>();
        for (let j = n - count; j < n; j++) {
          const v = 1 + prng.nextInt(j);
          cuts.add(cuts.has(v) ? j : v);
        }
        if (!add("sampled", [...cuts].sort((a, b) => a - b))) return;
      }
    }
    for (let i = 0; cases.length < target; i++) if (!add("sampled", maskOffsets(i))) return;
  }

  if (effectiveMode === "exhaustive") {
    for (let i = 0; i < total; i++) add("exhaustive", maskOffsets(i));
  } else {
    const include = (s: PartitionMode) => mode === "auto" || mode === s;
    if (include("single")) add("single", []);
    if (include("1byte")) add("1byte", Array.from({ length: n - 1 }, (_, i) => i + 1));
    if (include("mid-utf8")) add("mid-utf8", findMidUtf8Offsets(bytes));
    if (include("mid-crlf")) add("mid-crlf", findMidCrlfOffsets(bytes));
    if (include("sampled")) sampled();
    if (include("boundaries")) {
      const cuts = findInterestingOffsets(bytes);
      for (const c of cuts) if (!add("boundaries", [c])) break;
      // Stop immediately at capacity even for O(n^2) possible pairs.
      pairs: for (let j = 1; j < cuts.length; j++) {
        for (let i = 0; i < j; i++) if (!add("boundaries", [cuts[i]!, cuts[j]!])) break pairs;
      }
    }
    if (include("single-cuts")) {
      for (let i = 1; i < n; i++) if (!add("single-cuts", [i])) break;
    }
  }
  if (!cases.length) add("single", []);
  return {
    requestedMode: mode, effectiveMode, inputBytes: n, seed, cases,
    strategies: [...new Set(cases.map(c => c.strategy))],
    plannedCases: cases.length, truncatedByBudget, aggregateReplayBytes: cases.length * n,
  };
}

export function partitions(bytes: Uint8Array, opts: PartitionScheduleOptions = {}): IterableIterator<Uint8Array[]> {
  const schedule = generatePartitions(bytes, opts);
  const source = new Uint8Array(bytes);
  return (function* () {
    for (const c of schedule.cases) yield sliceByOffsets(source, c.offsets);
  })();
}
