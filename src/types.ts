export const VERSION = "0.1.0";
export const DEFAULT_MAX_FUZZ_BYTES = 64 * 1024;
export const DEFAULT_MAX_VERIFY_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_EVENT_BYTES = 1024 * 1024;
export const DEFAULT_MAX_EVENTS = 10_000;
export const DEFAULT_MAX_AGGREGATE_REPLAY_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_CASES = 2_000;
export const DEFAULT_TIME_BUDGET_MS = 5_000;
export const MAX_EXHAUSTIVE_BYTES = 12;
export const MAX_ALLOWED_CASES = 2048;
export const DEFAULT_SEED = 1;
export const DEFAULT_SAMPLE_COUNT = 64;

export type PartitionMode = "auto" | "single" | "1byte" | "mid-utf8" | "mid-crlf"
  | "boundaries" | "single-cuts" | "sampled" | "exhaustive";
export type Provider = "anthropic" | "openai-responses" | "gemini" | "generic";
export type GeminiProfile = "gemini-rest" | "gemini-sdk-snake";
export type Input = string | Uint8Array;
export type JsonObject = Record<string, unknown>;

export interface Decoder<T> {
  push(chunk: Uint8Array): T[] | Promise<T[]>;
  end(): T[] | Promise<T[]>;
}
export type DecoderFactory<T> = () => Decoder<T>;

export class StreamAbiError extends Error {
  constructor(readonly code: string, message = code, readonly exitCode: 1 | 2 = 2) {
    super(message);
    this.name = "StreamAbiError";
  }
}
export function limit(value: number | undefined, max: number): number {
  if (value === undefined) return max;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new StreamAbiError("INVALID_LIMIT");
  return value;
}
export function inputBytes(input: Input, max: number): Uint8Array {
  if (typeof input === "string") {
    if (input.length > max || Buffer.byteLength(input) > max) throw new StreamAbiError("INPUT_TOO_LARGE");
    return Buffer.from(input);
  }
  if (!(input instanceof Uint8Array)) throw new StreamAbiError("INVALID_INPUT");
  if (input.byteLength > max) throw new StreamAbiError("INPUT_TOO_LARGE");
  return input;
}
