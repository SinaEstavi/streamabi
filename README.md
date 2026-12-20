# streamabi

Test a streaming decoder offline. Split the same bytes at different offsets, compare the resulting turns, then check that a follow-up request preserves opaque reasoning fields. The first failure includes the cuts needed to replay it.

Node.js ≥22.13.0 · ESM · TypeScript declarations · MIT · zero runtime dependencies

## Try the demo

From the repository root with development dependencies installed, run `npm run demo`. To restrict reads to compiled files, run `node --permission --allow-fs-read=./dist dist/cli.js demo` after building. Both print this result.

```text
streamabi demo PASS
reference PASS
split UTF-8 CHUNK_MISMATCH cuts=[14] path=$[0].data expected=6a5069d4 actual=4efbc0b3
split CRLF CHUNK_MISMATCH cuts=[16] path=$[0].data expected=6a5069d4 actual=88e2c474
drop-sig OPAQUE_FIELD_LOST
```

The demo passes when the reference matches an independent expected result and all three negative controls fail as intended. The naive decoder resets UTF-8 and line-ending state on each chunk. The signature control modifies history separately.

## Check a recording

After `npm run build`, run these from the repository root. An installed package also exposes the `streamabi` command.

```sh
node dist/cli.js verify-sse fixtures/anthropic-valid.sse --provider anthropic --json
node dist/cli.js verify-history fixtures/anthropic-history-valid.json --provider anthropic --stream fixtures/anthropic-valid.sse
node dist/cli.js fuzz --fixture gemini-sdk-snake --provider gemini --mode sampled --seed 7
node dist/cli.js fuzz --fixture openai-responses --provider openai-responses --mode 1byte --compare events
node dist/cli.js --help
```

Use `-` for stdin. The two inputs to a history check cannot both use stdin. Add `--json` for machine output. Exit 0 means pass, 1 means violation or mismatch, 2 means usage, IO, JSON parse, size or budget error. Invalid nested tool JSON is a provider violation. `--decoder buggy` selects the bundled negative control. The CLI accepts no module paths.

| Provider | Stream checks | History checked |
| --- | --- | --- |
| `anthropic` | Message and block lifecycle, thinking and signature deltas, redacted data, text, citations and JSON object tool inputs | Last assistant in `messages`, or an assistant message. Preserve blocks and their order. |
| `openai-responses` | Sequence, item pairing, identity, text and argument completion, JSON arguments, encrypted content | Last assistant segment of `input` or `output`. Preserve reasoning IDs, opaque strings and adjacency to the following call. |
| `gemini` | `--profile gemini-rest` (default) or `gemini-sdk-snake`. Keep each candidate's parts, including signed empty text. Only the first call in a consecutive parallel group carries a signature. | Last `role: "model"` entry in `contents`, or all assembled `candidates`. A non-call part ends a parallel group. |
| `generic` | SSE framing and one JSON value per dispatched event. A bare `[DONE]` fails JSON parsing. | No history check |

For multi-turn history, supply the stream that produced the **last assistant turn** with `--stream`. Responses skips trailing user messages and `function_call_output` items, then looks back to the preceding user message or tool output. In `[user, reasoning1, call1, output1, reasoning2, call2, output2]`, only `reasoning2` and `call2` are compared. A user message between reasoning and its call breaks adjacency.

Bundled history files also carry an embedded `turn1` baseline and a `turn2Request`. A supplied stream takes precedence. Without either baseline, only structural checks are possible and `compared` is false. A Responses terminal status of failed or incomplete can still end a well-formed stream.

### Hosted tools and media

The verifier treats these payloads as opaque. It never executes code or fetches media.

- Anthropic keeps `*_tool_result` blocks such as `web_search_tool_result` in order and compares their full JSON values on replay.
- Responses accepts `response.<family>.*` progress events for `web_search_call`, `file_search_call`, `code_interpreter_call`, `mcp_call`, `mcp_list_tools` and `image_generation_call`. Sequence and terminal checks still apply. The assembled turn retains the paired output items.
- Gemini keeps `executableCode`, `codeExecutionResult`, `inlineData` and `fileData` in candidate order. Thought, signature and profile checks still apply.

## Use your own decoder

```js
import {
  assertChunkInvariant, checkChunkInvariant, createSSEDecoder, decodeSse,
  assembleTurn, verifyHistory, SYNTHETIC_FIXTURES,
} from "streamabi";

const input = Buffer.from("data: 🦊\r\n\r\n");
await assertChunkInvariant(input, createSSEDecoder, {
  mode: "boundaries",
  expected: [{ event: "message", data: "🦊" }],
});

const f = SYNTHETIC_FIXTURES.anthropic;
const { events } = decodeSse(f.sse);
const expected = assembleTurn(f.provider, events);
const history = verifyHistory(f.history, f.provider, { expected });
const report = await checkChunkInvariant(f.sse, createSSEDecoder, {
  provider: f.provider, mode: "sampled", seed: 7,
});
console.log(history.code, report.code);
```

A factory returns a fresh `{ push(chunk), end() }` each time. Each method returns an array or a promise of an array. `fromAsyncDecoder(fn)` adapts an async iterable consumer. It passes fresh private byte copies, emits an array result as events and wraps a scalar as one event. Typed arrays remain writable inside the consumer. Only use trusted callbacks. A deadline can stop awaiting a promise but cannot preempt synchronous JavaScript.

- The baseline runs twice to check for shared state. A decoder exception produces `DECODER_THROW`. An assertion throws `ChunkInvariantError` with the redacted report.
- Default `compare: "turn"` assembles events for the selected provider. Without a provider, emitted values are compared directly. Use `compare: "events"` for strict event order or `normalize(events)` to define a projection. Arrays supplied as `expected` take the same projection. A preassembled expected object is compared directly.
- Equality uses full canonical JSON. Key order is irrelevant, array order and string contents are exact. Cycles, non-finite numbers, non-JSON objects and excessive nesting fail. Only an independent `expected` can catch a decoder that is consistently wrong across all partitions (`ORACLE_MISMATCH`).
- `partitions(bytes, options)` yields arrays of copied chunks. `generatePartitions` exposes their interior byte offsets. `shrinkCounterexample(bytes, factory, offsets, options)` merges chunks while preserving a failure. A completed shrink is locally minimal under single-cut removal. Check `shrinkComplete` in the full report when a budget binds.

## Coverage and limits

Schedules are `single`, `1byte`, `mid-utf8`, `mid-crlf`, `boundaries`, `single-cuts`, `sampled`, `exhaustive` and `auto`. Boundaries include single cuts and pairs around UTF-8, line endings, field separators, spaces and `data: [DONE]`. Sampling uses xorshift128+ with seed 1 and 64 samples by default. A bounded pass covers only the tested partitions. Inspect `cases` and `truncatedByBudget`.

| Limit | Default |
| --- | --- |
| Cases / time | 2,048 (`DEFAULT_MAX_CASES`) / 5,000 ms |
| Fuzz input / aggregate replay | 64 KiB / 16 MiB, including baseline repeats and shrinking |
| Verify input / event / count | 4 MiB / 1 MiB / 10,000 |
| Exhaustive | All 2,048 partitions of a 12-byte input fit by default. Larger inputs or insufficient capacity give exit 2. |

Strict EOF discards a pending event without the terminating blank line. Inspect `trailingDiscarded` and `eofMode`. Use `--lenient-eof` to flush instead, or `--strict-utf8` to reject malformed UTF-8. The decoder strips one initial BOM. IDs and valid retries persist. Very large digit-only retries are retained as strings to avoid rounding.

## Privacy and scope

Reports suppress payloads by default. Eight hex digits of SHA-256 are diagnostic fingerprints. They can reveal low-entropy values by guessing. Keep reports local. `--show-payload` explicitly prints local verification data. The decoder and assembly APIs return raw data by design.

All fixtures are synthetic. No API calls, telemetry, live API guarantee, cryptographic signature verification or automatic repairs. See [claims and limits](docs/claims.md) and [agent instructions](SKILL.md).

---

## Companion Lab, Browser Tool & Podcast

![streamabi architecture blueprint](docs/architecture-blueprint.webp)

- **7-Asset Learning Hub (video explainer, 13-slide deck, quiz, flashcards & study guide):** [sinaestavi.com/lab/streamabi/](https://sinaestavi.com/lab/streamabi/)
- **Zero-Backend Browser Tool (WHATWG SSE chunk & Turn-2 verifier, strict `connect-src 'none'`):** [sinaestavi.com/lab/tools/sse-chunk-visualizer/](https://sinaestavi.com/lab/tools/sse-chunk-visualizer/)
- **Engineering Monograph (Paper #15):** [English](https://sinaestavi.com/lab/research/sse-chunk-invariance-and-reasoning-signatures/) · [Persian (فارسی)](https://sinaestavi.com/lab/fa/research/sse-chunk-invariance-and-reasoning-signatures/)
- **Podcast Deep Dive:** [English Episode #10](https://sinaestavi.com/podcast/sse-chunk-invariance-and-reasoning-signatures/)
- **Standalone Agent Skill:** [sinaestavi.com/lab/skills/streamabi.md](https://sinaestavi.com/lab/skills/streamabi.md)

*by Sina Estavi · [sinaestavi.com](https://sinaestavi.com/)*
