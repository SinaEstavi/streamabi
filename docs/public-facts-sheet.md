# streamabi 0.1.1

Sina Estavi · MIT · Node.js ≥22.13.0 · ESM · TypeScript declarations · zero runtime dependencies

The offline CLI decodes SSE, verifies history and replays byte partitions. The typed library accepts external decoder factories. The CLI uses built-in decoders only.

Bundled synthetic fixtures cover Anthropic Messages, OpenAI Responses and Gemini REST and SDK snake-case profiles. Each has a valid history plus dropped, mutated and reordered controls. Generic SSE verification checks JSON values.

Reproduce locally with `npm run typecheck`, `npm test` and `npm run demo` after installing development dependencies. The [README](../README.md) gives the exact demo output and [scope](claims.md) describes its limits.

Repository [SinaEstavi/streamabi](https://github.com/SinaEstavi/streamabi) · [Sina Estavi](https://sinaestavi.com)
