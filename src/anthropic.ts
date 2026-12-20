import { record } from "./canonical.js";
import { array, index, nonempty, obj, parseJson, requireRule, str, type Assembler } from "./rules.js";
import type { JsonObject } from "./types.js";

export function isHostedResult(type: unknown) {
  return typeof type === "string" && /^[a-z0-9_]+_tool_result$/.test(type);
}

export function anthropic(): Assembler {
  const content: JsonObject[] = [];
  let state: "start" | "blocks" | "delta" | "stop" = "start";
  let block: JsonObject | undefined;
  let partial: string[] = [];
  let stopReason: unknown = null;
  const metadata: JsonObject = {};

  function active(i: unknown) {
    requireRule(block && index(i) === content.length, "BLOCK_ORDER_DRIFT", content.length);
    return block;
  }

  return {
    accept(value) {
      const e = obj(value);
      if (e.type === "ping") return;
      requireRule(e.type !== "error", "PROVIDER_ERROR");
      switch (e.type) {
        case "message_start":
          requireRule(state === "start", "LIFECYCLE");
          if (e.message !== undefined) {
            const message = obj(e.message);
            if ("role" in message) requireRule(message.role === "assistant", "INVALID_ROLE");
            if ("id" in message) metadata.id = str(message.id);
            if ("model" in message) metadata.model = str(message.model);
          }
          state = "blocks";
          break;
        case "content_block_start": {
          requireRule(state === "blocks" && !block, "LIFECYCLE");
          requireRule(index(e.index) === content.length, "BLOCK_ORDER_DRIFT", content.length);
          block = { ...obj(e.content_block) };
          switch (block.type) {
            case "thinking":
              block.thinking = str(block.thinking ?? "");
              block.signature = str(block.signature ?? "");
              break;
            case "redacted_thinking": nonempty(block.data, "OPAQUE_FIELD_LOST"); break;
            case "text":
              block.text = str(block.text ?? "");
              if (block.citations != null) block.citations = [...array(block.citations)];
              break;
            case "server_tool_use": case "tool_use": partial = []; break;
            default: requireRule(isHostedResult(block.type), "UNSUPPORTED_BLOCK");
          }
          break;
        }
        case "content_block_delta": {
          const b = active(e.index);
          const d = obj(e.delta);
          if (b.type === "thinking" && d.type === "thinking_delta") {
            b.thinking = str(b.thinking) + str(d.thinking);
          } else if (b.type === "thinking" && d.type === "signature_delta") {
            b.signature = str(b.signature) + str(d.signature);
          } else if (b.type === "text" && d.type === "text_delta") {
            b.text = str(b.text) + str(d.text);
          } else if (b.type === "text" && d.type === "citations_delta") {
            const citations = array(b.citations ?? []);
            citations.push(obj(d.citation));
            b.citations = citations;
          } else if ((b.type === "tool_use" || b.type === "server_tool_use") && d.type === "input_json_delta") {
            partial.push(str(d.partial_json));
          } else requireRule(false, "DELTA_TYPE", content.length);
          break;
        }
        case "content_block_stop": {
          const b = active(e.index);
          if (b.type === "thinking") requireRule(b.signature, "OPAQUE_FIELD_LOST", content.length, "$.signature");
          if (b.type === "tool_use" || b.type === "server_tool_use") {
            if (partial.length) b.input = parseJson(partial.join(""), "INVALID_TOOL_JSON");
            else if (!("input" in b)) b.input = {};
            requireRule(record(b.input), "INVALID_TOOL_JSON", content.length);
          }
          content.push(b);
          block = undefined;
          break;
        }
        case "message_delta":
          requireRule(state === "blocks" && !block, "LIFECYCLE");
          if (e.delta !== undefined) stopReason = obj(e.delta).stop_reason ?? null;
          state = "delta";
          break;
        case "message_stop":
          requireRule(state === "delta", "LIFECYCLE");
          state = "stop";
          break;
        default: requireRule(false, "UNKNOWN_EVENT");
      }
    },
    finish() {
      requireRule(state === "stop", "INCOMPLETE_STREAM");
      return { ...metadata, role: "assistant", content, stop_reason: stopReason };
    },
  };
}
