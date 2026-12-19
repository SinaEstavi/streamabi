---
name: streamabi
description: Diagnose split SSE corruption, lost reasoning signatures and Turn-2 replay failures offline.
---

# Diagnose a stream

Use Node ≥22.13.0 with an installed streamabi binary or a built checkout. Work on authorized local inputs. Keep payload display off.

| Symptom | First check |
| --- | --- |
| Split CRLF / UTF-8 SSE corruption | Run `streamabi fuzz capture.sse --provider generic --mode mid-crlf --compare events --json`, then repeat with `mid-utf8` and `1byte`. Use the library for your own decoder. |
| Missing Anthropic `signature_delta` | Run `streamabi verify-sse capture.sse --provider anthropic --json`. Inspect the block index at stop. |
| Changed `encrypted_content` | Run `streamabi verify-history request.json --stream capture.sse --provider openai-responses --json`. Check item ID and adjacency. |
| Gemini `thoughtSignature` | Verify history with `--provider gemini --profile gemini-rest`. Keep signed empty parts. |
| Gemini `thought_signature` | Use `--provider gemini --profile gemini-sdk-snake`. Check the first parallel call. |
| Turn-2 HTTP 400 | Check the original SSE, then supply it as `--stream` to verify history. A structural pass cannot explain every provider rejection. |

Record the rule code, profile, seed, cuts and hashes. A bounded fuzz pass covers tested cuts only. Supply independent expected output in the library for correctness. Exit 1 means a violation. Exit 2 means the check could not run as requested. Never import input paths as executable modules.

Run `streamabi demo` to test the installation using synthetic data. Opaque strings are compared exactly. Their authenticity and live API acceptance remain unknown.
