# Changelog

## 0.1.1

- Preserve Anthropic hosted-tool results, Responses hosted-tool output items and Gemini code and media parts. Accept Responses hosted-tool progress events.
- Check the last assistant turn in multi-turn Responses and Gemini histories, matching Anthropic replay behavior.
- Reject Anthropic tool inputs that decode to a scalar, array or null with `INVALID_TOOL_JSON`.
- Raise the default case limit to 2,048 so exhaustive mode covers 12-byte inputs without an override.

## 0.1.0

- Added offline streaming SSE decoding with strict and lenient EOF.
- Added synthetic Anthropic, Responses and Gemini stream and replay checks.
- Added deterministic partition schedules, independent expected output, counterexample shrinking and redacted CLI reports.
- Added the bundled negative-control demo, TypeScript API and agent documentation.
