import { array, index, nonempty, obj, parseJson, requireRule, str, type Assembler } from "./rules.js";
import type { JsonObject } from "./types.js";

const hostedTools = new Set([
  "web_search_call", "file_search_call", "code_interpreter_call",
  "mcp_call", "mcp_list_tools", "image_generation_call",
]);
export function isHostedTool(type: unknown) {
  return typeof type === "string" && hostedTools.has(type);
}

interface Field { fragments: string[]; done?: string }
interface Item {
  added: JsonObject;
  text: Map<number, Field>;
  args: Field;
  done?: JsonObject;
}

function match(item: JsonObject, prior: JsonObject, i: number) {
  requireRule(item.id === prior.id && item.type === prior.type &&
    item.call_id === prior.call_id, "ITEM_IDENTITY", i);
  if (prior.type === "reasoning" && prior.encrypted_content != null) {
    nonempty(item.encrypted_content, "OPAQUE_FIELD_LOST");
    requireRule(item.encrypted_content === prior.encrypted_content, "SIGNATURE_MUTATED", i);
  }
}

function finishItem(item: Item, output: JsonObject, i: number) {
  match(output, item.added, i);
  if (output.type === "reasoning" && output.encrypted_content != null)
    nonempty(output.encrypted_content, "OPAQUE_FIELD_LOST");
  if (output.type === "function_call") {
    requireRule(item.args.done !== undefined && item.args.done === output.arguments, "ARGUMENTS_MISMATCH", i);
  }
  if (output.type === "message") {
    const parts = array(output.content);
    for (const [j, f] of item.text) {
      requireRule(f.done !== undefined && f.done === obj(parts[j]).text, "TEXT_MISMATCH", i);
    }
    parts.forEach((part, j) => {
      if (obj(part).type === "output_text") requireRule(item.text.has(j), "TEXT_MISMATCH", i);
    });
  }
  item.done = output;
}

export function responses(): Assembler {
  const items: Item[] = [];
  const ids = new Set<string>(), calls = new Set<string>();
  let seq = -1, terminal = "", responseId: unknown = null;
  return {
    accept(value) {
      const e = obj(value);
      const type = str(e.type);
      requireRule(type !== "error", "PROVIDER_ERROR");
      const next = index(e.sequence_number);
      requireRule(next > seq, "SEQUENCE_ORDER");
      requireRule(!terminal && ((seq === -1) === (type === "response.created")), "LIFECYCLE");
      seq = next;
      if (type === "response.created") {
        if (e.response != null) responseId = obj(e.response).id ?? null;
        return;
      }
      if (["response.completed", "response.failed", "response.incomplete"].includes(type)) {
        terminal = type;
        requireRule(items.every(item => item.done), "UNPAIRED_ITEM");
        if (e.response != null) {
          const r = obj(e.response);
          if (r.id != null && responseId !== null) requireRule(r.id === responseId, "ITEM_IDENTITY");
          if (r.output != null) {
            const output = array(r.output);
            requireRule(output.length === items.length, "BLOCK_ORDER_DRIFT");
            output.forEach((v, i) => {
              const item = items[i]!;
              match(obj(v), item.done!, i);
              finishItem(item, obj(v), i);
            });
          }
        }
        return;
      }
      if (type === "response.in_progress" || type === "response.queued") return;
      // Hosted progress frames are opaque. Their output items still pair below.
      const [prefix, family, phase] = type.split(".", 3);
      if (prefix === "response" && isHostedTool(family) && phase) return;
      const i = index(e.output_index);
      if (type === "response.output_item.added") {
        const added = obj(e.item);
        const id = nonempty(added.id);
        nonempty(added.type);
        requireRule(i === items.length && !ids.has(id), "ITEM_IDENTITY", i);
        ids.add(id);
        if (added.type === "function_call") {
          const cid = nonempty(added.call_id);
          requireRule(!calls.has(cid), "ITEM_IDENTITY", i);
          calls.add(cid);
        }
        items.push({ added, text: new Map(), args: { fragments: [] } });
        return;
      }
      const item = items[i];
      requireRule(item && !item.done, "UNPAIRED_ITEM", i);
      if (e.item_id !== undefined) requireRule(e.item_id === item.added.id, "ITEM_IDENTITY", i);
      if (e.call_id !== undefined) requireRule(e.call_id === item.added.call_id, "ITEM_IDENTITY", i);
      if (type === "response.output_item.done") return finishItem(item, obj(e.item), i);
      // These frames carry metadata outside the checked incremental fields.
      if (/^response\.(content_part|reasoning_summary_part|reasoning_summary_text|reasoning_text|refusal|output_text\.annotation)\.(added|delta|done)$/.test(type)) return;
      const isText = type === "response.output_text.delta" || type === "response.output_text.done";
      const isArgs = type === "response.function_call_arguments.delta" ||
        type === "response.function_call_arguments.done";
      requireRule(isText || isArgs, "UNKNOWN_EVENT");
      requireRule(item.added.type === (isText ? "message" : "function_call"), "DELTA_TYPE", i);
      let field = item.args;
      if (isText) {
        const j = index(e.content_index ?? 0);
        field = item.text.get(j) ?? { fragments: [] };
        item.text.set(j, field);
      }
      requireRule(field.done === undefined, "LIFECYCLE", i);
      if (type.endsWith(".delta")) field.fragments.push(str(e.delta));
      else {
        field.done = str(isText ? e.text : e.arguments);
        requireRule(field.fragments.join("") === field.done, isText ? "TEXT_MISMATCH" : "ARGUMENTS_MISMATCH", i);
        if (isArgs) parseJson(field.done, "INVALID_TOOL_JSON");
      }
    },
    finish() {
      requireRule(terminal, "INCOMPLETE_STREAM");
      return { id: responseId, terminal, output: items.map(item => item.done!) };
    },
  };
}
