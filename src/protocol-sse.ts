import { randomUUID } from "node:crypto";
import { Transform } from "node:stream";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  anthropicOutput, argumentsText, chatTool, finishReason, object, outputItemId, protocolError, readUsage, renderUsage,
  responseItem, responseMessagePartText, responsesOutput, responseText, rows, string, toolPart, type JsonObject, type ModelOutput, type ModelPart,
} from "./protocol-content.js";
import { thoughtSignature, type CaptureToolContext } from "./protocol-tool-history.js";
import { createSseEvents } from "./sse-events.js";
import { normalizeTokenUsage, readUsageParts, type ExtractedUsage } from "./usage-peek.js";

type ToolPart = Extract<ModelPart, { type: "tool" }>;

class ModelStream {
  private readonly output: ModelOutput;
  private readonly partIndices = new Map<string, number>();
  private readonly toolIndices = new Map<number, number>();
  private readonly toolsWithArgs = new Set<number>();
  private readonly chatTools = new Map<string, { id?: string; name?: string; args: string; signature?: string }>();
  private reasoningContent?: string;
  private usageParts?: ExtractedUsage;
  private started = false;
  failed = false;
  private ended = false;
  private sequence = 0;

  constructor(
    private readonly from: GatewayProtocol,
    private readonly to: GatewayProtocol,
    private readonly model: string | undefined,
    private readonly write: (frame: string) => void,
    private readonly captureTool?: CaptureToolContext,
  ) {
    this.output = { id: randomUUID(), model: model ?? "", created: Math.floor(Date.now() / 1000), parts: [] };
  }

  private sse(value: JsonObject, event?: string): void {
    this.write((event ? "event: " + event + "\n" : "") + "data: " + JSON.stringify(value) + "\n\n");
  }

  private event(type: string, fields: JsonObject): void {
    this.sse({ ...fields, type, ...(this.to === "openai-responses" ? { sequence_number: this.sequence++ } : {}) }, type);
  }

  private chat(delta: JsonObject, finish: string | null = null, usage?: JsonObject): void {
    const { id, created, model } = this.output;
    this.sse({
      id, object: "chat.completion.chunk", created, model,
      choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    });
  }

  private begin(metadata?: JsonObject): void {
    if (this.started) return;
    this.started = true;
    if (metadata) {
      this.output.id = string(metadata.id) ?? this.output.id;
      this.output.model = this.model ?? string(metadata.model) ?? "";
      const created = metadata.created ?? metadata.created_at;
      if (typeof created === "number") this.output.created = created;
    }
    if (this.to === "openai-chat") this.chat({ role: "assistant", content: "" });
    else if (this.to === "anthropic-messages") this.event("message_start", {
      message: anthropicOutput({ ...this.output, usage: normalizeTokenUsage(this.usageParts) }, true),
    });
    else this.event("response.created", { response: responsesOutput(this.output, true) });
  }

  private startAnthropicBlock(index: number, part: ModelPart): void {
    const contentBlock = part.type === "text" ? { type: "text", text: "" } : { type: "tool_use", id: part.id, name: part.name, input: {} };
    this.event("content_block_start", { index, content_block: contentBlock });
  }

  private anthropicDelta(index: number, type: ModelPart["type"], value: string): void {
    const delta = type === "text" ? { type: "text_delta", text: value } : { type: "input_json_delta", partial_json: value };
    this.event("content_block_delta", { index, delta });
  }

  private part(key: string, value: ModelPart): number {
    const existing = this.partIndices.get(key);
    if (existing !== undefined) return existing;
    this.begin();
    const index = this.output.parts.push(value) - 1;
    this.partIndices.set(key, index);
    if (value.type === "tool") this.toolIndices.set(index, this.toolIndices.size);

    if (this.to === "openai-chat") {
      if (value.type === "tool") {
        this.chat({ tool_calls: [{ index: this.toolIndices.get(index), ...chatTool(value) }] });
      }
    } else if (this.to === "anthropic-messages") {
      // Chat and Responses can interleave deltas. Stream the first block and buffer the rest for ordered emission.
      if (index === 0) this.startAnthropicBlock(index, value);
    } else {
      const itemId = outputItemId(this.output.id, value, index);
      const item = responseItem(value, itemId, "in_progress");
      if (value.type === "text") item.content = [];
      this.event("response.output_item.added", { output_index: index, item });
      if (value.type === "text") this.event("response.content_part.added", {
        item_id: itemId, output_index: index, content_index: 0, part: responseText(""),
      });
    }
    return index;
  }

  private text(key: string, delta: string): void {
    if (!delta) return;
    const index = this.part(key, { type: "text", text: "" });
    const part = this.output.parts[index];
    if (part.type !== "text") return;
    if (this.to === "openai-chat") this.chat({ content: delta });
    else if (this.to === "anthropic-messages") {
      if (index === 0) this.anthropicDelta(index, part.type, delta);
      else part.text += delta;
    } else {
      part.text += delta;
      this.event("response.output_text.delta", {
        item_id: outputItemId(this.output.id, part, index), output_index: index, content_index: 0, delta, logprobs: [],
      });
    }
  }

  private openTool(key: string, part: ToolPart): void {
    this.part(key, { ...part, args: "" });
    this.args(key, part.args);
  }

  private args(key: string, delta: string): void {
    const index = this.partIndices.get(key);
    if (index === undefined || !delta) return;
    const part = this.output.parts[index];
    if (part.type !== "tool") return;
    this.toolsWithArgs.add(index);
    if (this.to === "openai-chat") this.chat({ tool_calls: [{ index: this.toolIndices.get(index), function: { arguments: delta } }] });
    else if (this.to === "anthropic-messages") {
      if (index === 0) this.anthropicDelta(index, part.type, delta);
      else part.args += delta;
    } else {
      part.args += delta;
      this.event("response.function_call_arguments.delta", {
        item_id: outputItemId(this.output.id, part, index), output_index: index, delta,
      });
    }
  }

  private usage(raw: unknown): void {
    const usage = readUsageParts(this.from, raw);
    if (usage) this.usageParts = { ...this.usageParts, ...usage };
  }

  private complete(): void {
    if (this.ended) return;
    this.begin();
    this.openChatTools(true);
    for (const call of this.chatTools.values()) {
      if (call.id) this.captureTool?.(call.id, { thoughtSignature: call.signature, reasoningContent: this.reasoningContent });
    }
    for (const [key, index] of this.partIndices) {
      if (this.output.parts[index].type === "tool" && !this.toolsWithArgs.has(index)) this.args(key, "{}");
    }
    this.ended = true;
    this.output.usage = normalizeTokenUsage(this.usageParts);
    const finish = finishReason(this.output, this.to);
    if (this.to === "openai-chat") {
      this.chat({}, finish);
      if (this.output.usage) this.chat({}, null, renderUsage(this.to, this.output.usage));
      this.write("data: [DONE]\n\n");
    } else if (this.to === "anthropic-messages") {
      this.output.parts.forEach((part, index) => {
        if (index > 0) {
          this.startAnthropicBlock(index, part);
          this.anthropicDelta(index, part.type, part.type === "text" ? part.text : part.args);
        }
        this.event("content_block_stop", { index });
      });
      this.event("message_delta", {
        delta: { stop_reason: finish, stop_sequence: this.output.stopSequence ?? null }, usage: renderUsage(this.to, this.output.usage),
      });
      this.event("message_stop", {});
    } else {
      const response = responsesOutput(this.output);
      const items = rows(response.output);
      this.output.parts.forEach((part, index) => {
        const item = items[index];
        const fields = { item_id: item.id, output_index: index };
        if (part.type === "text") {
          this.event("response.output_text.done", { ...fields, content_index: 0, text: part.text, logprobs: [] });
          this.event("response.content_part.done", { ...fields, content_index: 0, part: responseText(part.text) });
        } else this.event("response.function_call_arguments.done", { ...fields, arguments: part.args, name: part.name });
        this.event("response.output_item.done", { output_index: index, item });
      });
      this.event(response.status === "incomplete" ? "response.incomplete" : "response.completed", { response });
    }
  }

  private fail(detail: unknown): void {
    if (this.ended) return;
    this.ended = true;
    this.failed = true;
    const payload = protocolError(this.to, detail);
    if (this.to === "openai-responses") {
      const error = object(payload.error);
      this.event("response.failed", { response: {
        ...responsesOutput({ ...this.output, usage: normalizeTokenUsage(this.usageParts) }), status: "failed", incomplete_details: null,
        error: { code: string(error?.code) ?? string(error?.type) ?? "upstream_error", message: error?.message },
      } });
    } else this.sse(payload, this.to === "anthropic-messages" ? "error" : undefined);
  }

  accept(eventName: string, data: string): void {
    if (this.ended) return;
    if (this.from === "openai-chat" && data.trim() === "[DONE]") {
      this.complete();
      return;
    }
    let payload: JsonObject | undefined;
    try { payload = object(JSON.parse(data)); } catch { return; }
    if (!payload) return;
    const type = string(payload.type) ?? eventName;
    if (type === "error" || payload.error) {
      this.fail(payload.error ?? payload);
    } else if (this.from === "openai-chat") {
      this.acceptChat(payload);
    } else if (this.from === "anthropic-messages") {
      this.acceptAnthropic(type, payload);
    } else {
      this.acceptResponses(type, payload);
    }
  }

  private openChatTools(final: boolean): void {
    for (const [key, call] of this.chatTools) {
      if (this.partIndices.has(key)) continue;
      // Both downstream protocols publish the ID on the opening event. Wait for late IDs in index order.
      if (!final && (!call.id || !call.name)) break;
      this.openTool(key, toolPart(call.id, call.name, call.args));
      call.args = "";
    }
  }

  private acceptChat(payload: JsonObject): void {
    this.usage(payload.usage);
    this.begin(payload);
    const choice = rows(payload.choices).find(({ index }) => index === undefined || index === 0);
    const delta = object(choice?.delta);
    if (this.captureTool && typeof delta?.reasoning_content === "string")
      this.reasoningContent = (this.reasoningContent ?? "") + delta.reasoning_content;
    const text = string(delta?.content) ?? string(delta?.refusal);
    if (text !== undefined) this.text("text", text);
    rows(delta?.tool_calls).forEach((call, offset) => {
      const key = "tool:" + (call.index ?? offset);
      const fn = object(call.function);
      const args = string(fn?.arguments) ?? "";
      if (!this.chatTools.has(key)) this.chatTools.set(key, { args: "" });
      const tool = this.chatTools.get(key)!;
      if (typeof call.id === "string" && call.id.trim()) tool.id ??= call.id;
      if (typeof fn?.name === "string" && fn.name) tool.name ??= fn.name;
      tool.signature ??= thoughtSignature(call);
      if (this.partIndices.has(key)) this.args(key, args);
      else tool.args += args;
    });
    if (delta?.tool_calls) this.openChatTools(false);
    this.output.finish = string(choice?.finish_reason) ?? this.output.finish;
  }

  private acceptAnthropic(type: string, payload: JsonObject): void {
    const index = String(payload.index ?? 0);
    if (type === "message_start") {
      const message = object(payload.message);
      this.usage(message?.usage);
      this.begin(message);
    } else if (type === "content_block_start") {
      const block = object(payload.content_block);
      if (block?.type === "text") this.text(index, string(block.text) ?? "");
      if (block?.type === "tool_use") {
        const input = object(block.input);
        this.openTool(index, toolPart(block.id, block.name, input && Object.keys(input).length ? argumentsText(input) : ""));
      }
    } else if (type === "content_block_delta") {
      const delta = object(payload.delta);
      if (delta?.type === "text_delta") this.text(index, string(delta.text) ?? "");
      if (delta?.type === "input_json_delta") this.args(index, string(delta.partial_json) ?? "");
    } else if (type === "message_delta") {
      this.usage(payload.usage);
      const delta = object(payload.delta);
      this.output.finish = string(delta?.stop_reason) ?? this.output.finish;
      this.output.stopSequence = string(delta?.stop_sequence);
    } else if (type === "message_stop") {
      this.complete();
    }
  }

  private acceptResponses(type: string, payload: JsonObject): void {
    const index = String(payload.output_index ?? 0);
    const response = object(payload.response);
    const key = index + ":" + (payload.content_index ?? 0);
    if (type === "response.created" || type === "response.in_progress") {
      this.begin(response);
    } else if (type === "response.output_item.added" || type === "response.output_item.done") {
      const item = object(payload.item);
      if (item) this.responsesItem(index, item);
    } else if (type === "response.output_text.delta" || type === "response.refusal.delta") {
      this.text(key, string(payload.delta) ?? "");
    } else if (type === "response.function_call_arguments.delta") {
      this.args(index, string(payload.delta) ?? "");
    } else if (type === "response.completed" || type === "response.incomplete") {
      this.begin(response);
      rows(response?.output).forEach((item, offset) => this.responsesItem(String(offset), item));
      this.usage(response?.usage);
      this.output.finish = string(object(response?.incomplete_details)?.reason);
      this.complete();
    } else if (type === "response.failed") {
      this.fail(response?.error);
    }
  }

  private responsesItem(index: string, item: JsonObject): void {
    if (item.type === "function_call") {
      const args = string(item.arguments) ?? "";
      const part = this.partIndices.get(index);
      if (part === undefined) this.openTool(index, toolPart(item.call_id, item.name, args));
      else if (!this.toolsWithArgs.has(part)) this.args(index, args);
    } else if (item.type === "message") {
      rows(item.content).forEach((part, offset) => {
        const key = index + ":" + offset;
        const text = responseMessagePartText(part);
        if (!this.partIndices.has(key) && text !== undefined) this.text(key, text);
      });
    }
  }

  end(): void {
    if (this.ended) return;
    if (this.output.finish) this.complete();
    else this.fail({ message: "Upstream model stream ended before completion." });
  }
}

export function createSseBridgeTransform(
  from: GatewayProtocol, to: GatewayProtocol, logicalModel?: string, captureTool?: CaptureToolContext,
): Transform & { hasProtocolError(): boolean } {
  if (from === to) return Object.assign(new Transform({
    transform(chunk, _encoding, done) { done(null, chunk); },
  }), { hasProtocolError: () => false });
  const bridge = new ModelStream(from, to, logicalModel, (frame) => transform.push(frame), captureTool);
  let data = "";
  const events = createSseEvents(segment => { data += segment; }, event => {
    bridge.accept(event, data);
    data = "";
  });

  const transform = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      try { events.write(chunk); done(); }
      catch (error) { done(error as Error); }
    },
    flush(done) {
      try { events.end(); bridge.end(); done(); }
      catch (error) { done(error as Error); }
    },
  });
  return Object.assign(transform, { hasProtocolError: () => bridge.failed });
}
