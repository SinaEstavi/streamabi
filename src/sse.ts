import {
  DEFAULT_MAX_EVENT_BYTES, DEFAULT_MAX_EVENTS, DEFAULT_MAX_VERIFY_BYTES,
  inputBytes, limit, StreamAbiError, type Input,
} from "./types.js";

export interface SSEOptions {
  strictUtf8?: boolean;
  strictEof?: boolean;
  maxVerifyInputBytes?: number;
  maxEventBytes?: number;
  maxEvents?: number;
}
export interface SSEEvent {
  event: string;
  data: string;
  id?: string;
  retry?: number | string;
}
export interface SSEStatus {
  readonly trailingDiscarded: boolean;
  readonly eofMode: "strict" | "lenient";
  readonly inputBytes: number;
  readonly eventCount: number;
}
export interface SSEDecoder extends SSEStatus {
  push(chunk: Uint8Array): SSEEvent[];
  end(): SSEEvent[];
}
export interface DecodedSse extends SSEStatus {
  readonly events: SSEEvent[];
}

export function createSSEDecoder(opts: SSEOptions = {}): SSEDecoder {
  const maxInput = limit(opts.maxVerifyInputBytes, DEFAULT_MAX_VERIFY_BYTES);
  const maxEvent = limit(opts.maxEventBytes, DEFAULT_MAX_EVENT_BYTES);
  const maxEvents = limit(opts.maxEvents, DEFAULT_MAX_EVENTS);
  const strict = opts.strictEof !== false;
  // Handle exactly one BOM ourselves. Some Node builds strip a second BOM
  // when the first UTF-8 prefix arrives in separate buffers.
  let initial = true;
  const decoder = new TextDecoder("utf-8", { fatal: opts.strictUtf8 === true, ignoreBOM: true });
  let ended = false, discarded = false, skipLF = false;
  let size = 0, count = 0, frameBytes = 0, previousSize = 0;
  let pending = "", event = "";
  let id: string | undefined, retry: number | string | undefined;
  let data: string[] = [];

  function dispatch(out: SSEEvent[]) {
    if (data.length) {
      if (++count > maxEvents) throw new StreamAbiError("MAX_EVENTS");
      const item: SSEEvent = { event: event || "message", data: data.join("\n") };
      if (id !== undefined) item.id = id;
      if (retry !== undefined) item.retry = retry;
      out.push(item);
    }
    data = [];
    event = "";
    frameBytes = 0;
  }

  function line(text: string, out: SSEEvent[]) {
    if (!text) return dispatch(out);
    const at = text.indexOf(":");
    if (at === 0) return;
    const field = at < 0 ? text : text.slice(0, at);
    const value = at < 0 ? "" : text.slice(at + (text[at + 1] === " " ? 2 : 1));
    switch (field) {
      case "data": data.push(value); break;
      case "event": event = value; break;
      case "id": if (!value.includes("\0")) id = value; break;
      case "retry":
        if (/^[0-9]+$/.test(value)) {
          const ms = Number(value);
          retry = Number.isSafeInteger(ms) ? ms : value;
        }
    }
  }

  function decode(bytes?: Uint8Array) {
    try {
      const text = bytes ? decoder.decode(bytes, { stream: true }) : decoder.decode();
      if (!initial || !text) return text;
      initial = false;
      return text.startsWith("\uFEFF") ? text.slice(1) : text;
    }
    catch { throw new StreamAbiError("INVALID_UTF8", "INVALID_UTF8", 1); }
  }

  // CR and LF are single ASCII bytes and cannot occur inside a UTF-8 code point.
  // Feed terminators through TextDecoder too (flush incomplete scalars before a line break).
  return {
    get inputBytes() { return size; },
    get eventCount() { return count; },
    get trailingDiscarded() { return discarded; },
    eofMode: strict ? "strict" : "lenient",
    push(chunk) {
      if (ended) throw new StreamAbiError("DECODER_CLOSED");
      if (!(chunk instanceof Uint8Array)) throw new StreamAbiError("INVALID_INPUT");
      if ((size += chunk.length) > maxInput) throw new StreamAbiError("INPUT_TOO_LARGE");
      const out: SSEEvent[] = [];
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const b = chunk[i]!;
        if (skipLF) {
          skipLF = false;
          if (b === 10) {
            if (previousSize >= maxEvent) throw new StreamAbiError("MAX_EVENT_BYTES");
            if (frameBytes) frameBytes++;
            start = i + 1;
            continue;
          }
        }
        if (++frameBytes > maxEvent) throw new StreamAbiError("MAX_EVENT_BYTES");
        if (b !== 10 && b !== 13) continue;
        skipLF = b === 13;
        previousSize = frameBytes;
        line(pending + decode(chunk.subarray(start, i + 1)).slice(0, -1), out);
        pending = "";
        start = i + 1;
      }
      if (start < chunk.length) pending += decode(chunk.subarray(start));
      return out;
    },
    end() {
      if (ended) throw new StreamAbiError("DECODER_CLOSED");
      ended = true;
      const out: SSEEvent[] = [];
      pending += decode();
      if (pending) line(pending, out);
      if (strict) discarded = data.length > 0;
      else dispatch(out);
      return out;
    },
  };
}

export function decodeSse(input: Input | Iterable<Uint8Array>, opts: SSEOptions = {}): DecodedSse {
  const d = createSSEDecoder(opts);
  const chunks = typeof input === "string" || input instanceof Uint8Array
    ? [inputBytes(input, DEFAULT_MAX_VERIFY_BYTES)] : input;
  const events: SSEEvent[] = [];
  for (const bytes of chunks) events.push(...d.push(bytes));
  events.push(...d.end());
  const { inputBytes: size, eventCount, eofMode, trailingDiscarded } = d;
  return { events, inputBytes: size, eventCount, eofMode, trailingDiscarded };
}
