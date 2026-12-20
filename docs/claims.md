# Claims and limits

| Claim | Evidence | Limit |
| --- | --- | --- |
| SSE decoding follows the listed WHATWG framing rules | `tests/sse.test.mjs` splits the conformance table at every byte | No EventSource networking, reconnection or browser certification |
| Stream assembly and replay check opaque strings | `tests/providers.test.mjs` checks synthetic valid and corrupted inputs | No signature authentication, cryptographic verification, complete vendor schema validation or live API guarantee |
| Hosted-tool traffic passes through | `tests/providers.test.mjs` covers Anthropic `*_tool_result`, six Responses event families and Gemini code and media parts | Tool payloads are opaque. Anthropic blocks and Gemini parts retain their order. Responses retains paired items and checks sequence and terminal state without reconstructing tool progress. |
| Multi-turn replay checks the last assistant turn | `tests/providers.test.mjs` and `tests/cli.test.mjs` exercise turn three with and without `--stream` | Responses uses user messages and function outputs as boundaries. Gemini selects the last model entry in `contents`. Earlier turns are outside the comparison. A baseline is required to detect changed opaque values. |
| Exhaustive mode covers inputs through 12 bytes by default | `tests/cli.test.mjs` runs all 2,048 partitions at 12 bytes with `DEFAULT_MAX_CASES` | Smaller case or replay budgets can prevent exhaustive coverage. The time limit still applies. |
| Chunk comparisons preserve input bytes | `tests/invariance.test.mjs` rejoins partitions and uses independent expected results | Invariance alone cannot establish correctness. Only a complete exhaustive run covers every partition of one input. |
| Default CLI reports omit payloads | `tests/cli.test.mjs` checks both output channels and a packaged consumer | User callbacks and explicit payload output can disclose data. Short hashes are diagnostic only. |

Canonical comparison retains JSON values after parsing. It does not distinguish JSON whitespace, escape spelling or object-key order. Opaque fields must match exactly as decoded strings. The profiles concentrate on the specified turn fields. Additional provider metadata can be ignored or rejected.

The tested CLI includes no remote API client, MCP server, untrusted module loading or automatic repair. All shipped recordings and opaque tokens are synthetic.
