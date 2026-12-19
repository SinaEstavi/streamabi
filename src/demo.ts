import { verifyHistory } from "./history.js";
import { checkChunkInvariant } from "./invariance.js";
import { createSSEDecoder, decodeSse } from "./sse.js";

// Deliberate negative control. Both decoding and line-ending normalization
// incorrectly assume that each network chunk is self-contained.
export function buggyDecoder() {
  let s = "";
  return {
    push(chunk: Uint8Array) {
      s += new TextDecoder().decode(chunk).replace(/\r\n?/g, "\n");
      return [];
    },
    end() { return decodeSse(s).events; },
  };
}

export async function demo() {
  const wire = "data: س€🦊\r\ndata: example\r\n\r\n";
  const expected = [{event: "message", data: "س€🦊\nexample"}];
  const reference = await checkChunkInvariant(wire, createSSEDecoder, {expected, mode: "auto"});
  const utf8 = await checkChunkInvariant(wire, buggyDecoder, {expected, mode: "mid-utf8"});
  const crlf = await checkChunkInvariant(wire, buggyDecoder, {expected, mode: "mid-crlf"});
  const thinking = {type: "thinking", thinking: "synthetic"};
  const dropped = {synthetic: true, role: "assistant", content: [thinking]};
  const history = verifyHistory(dropped, "anthropic", {
    expected: {...dropped, content: [{...thinking, signature: "syn_sig_demo"}]},
  });
  const ok = reference.ok && reference.oracleChecked && utf8.code === "CHUNK_MISMATCH" &&
    crlf.code === "CHUNK_MISMATCH" && history.code === "OPAQUE_FIELD_LOST";
  return { ok, code: ok ? "PASS" : "DEMO_FAILURE", reference, utf8, crlf, history };
}
