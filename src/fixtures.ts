import { readFileSync } from "node:fs";
import { StreamAbiError, type GeminiProfile, type Provider, type JsonObject } from "./types.js";

export type BundledFixtureName =
  | "anthropic"
  | "openai-responses"
  | "gemini-rest"
  | "gemini-sdk-snake";

const SSE_FIXTURE_FILES: Readonly<Record<BundledFixtureName, string>> = {
  anthropic: "anthropic-valid.sse",
  "openai-responses": "openai-responses-valid.sse",
  "gemini-rest": "gemini-rest-valid.sse",
  "gemini-sdk-snake": "gemini-sdk-snake-valid.sse",
};

export const BUNDLED_FIXTURES: readonly BundledFixtureName[] = [
  "anthropic",
  "openai-responses",
  "gemini-rest",
  "gemini-sdk-snake",
];

export function resolveFixtureName(input: string): BundledFixtureName {
  if (input === "gemini") {
    return "gemini-rest";
  }
  if (
    input === "anthropic" ||
    input === "openai-responses" ||
    input === "gemini-rest" ||
    input === "gemini-sdk-snake"
  ) {
    return input;
  }
  throw new StreamAbiError(
    "UNKNOWN_FIXTURE",
    "UNKNOWN_FIXTURE",
    2,
  );
}

export function loadBundledSseFixture(name: BundledFixtureName | "gemini"): {
  readonly provider: BundledFixtureName;
  readonly filename: string;
  readonly bytes: Uint8Array;
} {
  const resolved = resolveFixtureName(name);
  const filename = SSE_FIXTURE_FILES[resolved];
  const url = new URL(`../fixtures/${filename}`, import.meta.url);
  try {
    const buf = readFileSync(url);
    return {
      provider: resolved,
      filename,
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    };
  } catch {
    throw new StreamAbiError(
      "FIXTURE_READ_ERROR",
      `Failed to read bundled SSE fixture "${filename}"`,
      2,
    );
  }
}

export type HistoryVariant = "valid" | "drop-sig" | "alter-sig" | "reorder-blocks";

export function loadBundledHistoryFixture(
  provider: BundledFixtureName | "gemini",
  variant: HistoryVariant,
): {
  readonly provider: BundledFixtureName;
  readonly filename: string;
  readonly payload: Record<string, unknown>;
} {
  const resolved = resolveFixtureName(provider);
  if (!["valid", "drop-sig", "alter-sig", "reorder-blocks"].includes(variant) || typeof variant !== "string")
    throw new StreamAbiError("UNKNOWN_VARIANT");
  const filename = `${resolved}-history-${variant}.json`;
  const url = new URL(`../fixtures/${filename}`, import.meta.url);
  try {
    const raw = readFileSync(url, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return {
      provider: resolved,
      filename,
      payload: parsed as Record<string, unknown>,
    };
  } catch {
    throw new StreamAbiError(
      "FIXTURE_READ_ERROR",
      `Failed to load bundled history fixture "${filename}"`,
      2,
    );
  }
}

export interface SyntheticFixture {
  synthetic: true;
  provider: Exclude<Provider, "generic">;
  profile?: GeminiProfile;
  sse: string;
  history: JsonObject;
}

function load(name: BundledFixtureName): SyntheticFixture {
  return {
    synthetic: true,
    ...(name === "gemini-rest" || name === "gemini-sdk-snake"
      ? {provider: "gemini", profile: name} : {provider: name}),
    sse: Buffer.from(loadBundledSseFixture(name).bytes).toString("utf8"),
    history: loadBundledHistoryFixture(name, "valid").payload,
  };
}

// Disk access is lazy. Importing the library and running the demo require only dist.
export const SYNTHETIC_FIXTURES = {
  get anthropic() { return load("anthropic"); },
  get "openai-responses"() { return load("openai-responses"); },
  get "gemini-rest"() { return load("gemini-rest"); },
  get "gemini-sdk-snake"() { return load("gemini-sdk-snake"); },
} as const;
