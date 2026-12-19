# Claims and limits

| Claim | Evidence | Limit |
| --- | --- | --- |
| SSE decoding follows the listed WHATWG framing rules | `tests/sse.test.mjs` splits the conformance table at every byte | No EventSource networking, reconnection or browser certification |
| Stream assembly and replay check opaque strings | `tests/providers.test.mjs` checks synthetic valid and corrupted inputs | No signature authentication, cryptographic verification, complete vendor schema validation or live API guarantee |
| Chunk comparisons preserve input bytes | `tests/invariance.test.mjs` rejoins partitions and uses independent expected results | Invariance alone cannot establish correctness. Only a complete exhaustive run covers every partition of one input. |
| Default CLI reports omit payloads | `tests/cli.test.mjs` checks both output channels and a packaged consumer | User callbacks and explicit payload output can disclose data. Short hashes are diagnostic only. |

Canonical comparison retains JSON values after parsing. It does not distinguish JSON whitespace, escape spelling or object-key order. Opaque fields must match exactly as decoded strings. The profiles concentrate on the specified turn fields. Additional provider metadata can be ignored or rejected.

The tested CLI includes no remote API client, MCP server, untrusted module loading or automatic repair. All shipped recordings and opaque tokens are synthetic.
