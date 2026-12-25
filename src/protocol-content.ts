import { randomUUID } from "node:crypto";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import { parseUsageObject, type ExtractedUsage } from "./usage-peek.js";

export type JsonObject = Record<string, unknown>;
export type ModelPart =
  | { type: "text"; text: string }
  | { type: "tool"; id: string; name: string; args: string };

export interface ModelOutput {
  id: string;
  model: string;
  created: number;
  parts: ModelPart[];
  usage?: ExtractedUsage;
  finish?: string;
  stopSequence?: string;
}

export function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

export function rows(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.map(object).filter((row): row is JsonObject => row !== undefined) : [];
}

export function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function responseMessagePartText(part: JsonObject): string | undefined {
  if (part.type === "refusal") return string(part.refusal) ?? string(part.text);
  if (part.type === "output_text") return string(part.text);
  if (!part.type) return string(part.text) ?? string(part.refusal);
}

export function textOf(value: unknown): string {
  return string(value) ?? rows(value).flatMap((row) => string(row.text) ?? []).join("\n");
}

export function argumentsText(value: unknown): string {
  return string(value) ?? JSON.stringify(value ?? {});
}

export function argumentsObject(value: string): JsonObject {
  try { return object(JSON.parse(value)) ?? {}; } catch { return {}; }
}

export function toolPart(id: unknown, name: unknown, args: unknown): Extract<ModelPart, { type: "tool" }> {
  const callId = string(id);
  return {
    type: "tool", id: callId?.trim() ? callId : "call_" + randomUUID().replace(/-/g, "").slice(0, 24),
    name: string(name) ?? "", args: argumentsText(args),
  };
}

export function chatTool(part: Extract<ModelPart, { type: "tool" }>) {
  return { id: part.id, type: "function", function: { name: part.name, arguments: part.args } };
}

export function readUsage(protocol: GatewayProtocol, raw: unknown): ExtractedUsage | undefined {
  return parseUsageObject(protocol, raw);
}

export function renderUsage(protocol: GatewayProtocol, usage: ExtractedUsage = {}): JsonObject {
  const { inputTokens = 0, outputTokens = 0, cacheReadTokens, cacheWriteTokens, reasoningTokens } = usage;
  if (protocol === "anthropic-messages") {
    return {
      input_tokens: Math.max(0, inputTokens - (cacheReadTokens ?? 0) - (cacheWriteTokens ?? 0)),
      output_tokens: outputTokens,
      ...(cacheReadTokens !== undefined ? { cache_read_input_tokens: cacheReadTokens } : {}),
      ...(cacheWriteTokens !== undefined ? { cache_creation_input_tokens: cacheWriteTokens } : {}),
      ...(reasoningTokens !== undefined ? { output_tokens_details: { thinking_tokens: reasoningTokens } } : {}),
    };
  }
  const details = {
    cached_tokens: cacheReadTokens ?? 0,
    ...(cacheWriteTokens !== undefined ? { cache_creation_tokens: cacheWriteTokens } : {}),
  };
  const total_tokens = inputTokens + outputTokens;
  const outputDetails = reasoningTokens === undefined ? undefined : { reasoning_tokens: reasoningTokens };
  return protocol === "openai-chat" ? {
    prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens, prompt_tokens_details: details,
    ...(outputDetails && { completion_tokens_details: outputDetails }),
  } : {
    input_tokens: inputTokens, output_tokens: outputTokens, total_tokens, input_tokens_details: details,
    ...(outputDetails && { output_tokens_details: outputDetails }),
  };
}

export function finishReason(output: ModelOutput, to: GatewayProtocol): string {
  const reason = output.finish;
  const limited = reason === "max_tokens" || reason === "length" || reason === "max_output_tokens";
  const tools = reason === "tool_use" || reason === "tool_calls" || output.parts.some((part) => part.type === "tool");
  if (to === "openai-chat") {
    return limited ? "length" : reason === "content_filter" || reason === "refusal" ? "content_filter" : tools ? "tool_calls" : "stop";
  }
  if (to === "anthropic-messages") {
    return limited ? "max_tokens" : reason === "stop_sequence" ? reason : tools ? "tool_use" : reason === "content_filter" ? "refusal" : "end_turn";
  }
  return limited ? "max_output_tokens" : reason === "content_filter" || reason === "refusal" ? "content_filter" : "completed";
}

export function responseItem(part: ModelPart, id: string, status: "completed" | "in_progress" | "incomplete"): JsonObject {
  return part.type === "tool"
    ? { id, type: "function_call", call_id: part.id, name: part.name, arguments: part.args, status }
    : { id, type: "message", role: "assistant", content: [responseText(part.text)], status };
}

export function responseText(text: string) {
  return { type: "output_text", text, annotations: [], logprobs: [] };
}

export function outputItemId(responseId: string, part: ModelPart, index: number): string {
  return (part.type === "tool" ? "fc_" : "msg_") + responseId + "_" + index;
}

export function responsesOutput(output: ModelOutput, inProgress = false): JsonObject {
  const finish = finishReason(output, "openai-responses");
  const status = inProgress ? "in_progress" : finish === "completed" ? "completed" : "incomplete";
  return {
    id: output.id, object: "response", created_at: output.created, model: output.model, status, error: null,
    incomplete_details: status === "incomplete" ? { reason: finish } : null,
    output: output.parts.map((part, index) => responseItem(part, outputItemId(output.id, part, index), status)),
    usage: inProgress || !output.usage ? null : renderUsage("openai-responses", output.usage),
  };
}

export function anthropicOutput(output: ModelOutput, inProgress = false): JsonObject {
  return {
    id: output.id, type: "message", role: "assistant", model: output.model,
    content: output.parts.map((part) => part.type === "text" ? part : {
      type: "tool_use", id: part.id, name: part.name, input: argumentsObject(part.args),
    }),
    stop_reason: inProgress ? null : finishReason(output, "anthropic-messages"),
    stop_sequence: inProgress ? null : output.stopSequence ?? null,
    usage: renderUsage("anthropic-messages", output.usage),
  };
}

export function protocolError(to: GatewayProtocol, value: unknown): JsonObject {
  const detail = object(value) ?? {};
  const message = string(detail.message) ?? "Upstream model stream failed.";
  const type = string(detail.type) ?? "upstream_error";
  if (to === "anthropic-messages") return { type: "error", error: { type: type === "upstream_error" ? "api_error" : type, message } };
  return { error: { type, message, code: detail.code ?? null, param: detail.param ?? null } };
}
