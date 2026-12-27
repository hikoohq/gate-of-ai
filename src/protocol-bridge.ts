import { randomUUID } from "node:crypto";
import { invalidArgument } from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  anthropicOutput, argumentsObject, chatTool, finishReason, object, protocolError, readUsage,
  renderUsage, responseMessagePartText, responsesOutput, rows, string, textOf, toolPart, type JsonObject, type ModelOutput,
} from "./protocol-content.js";
import { thoughtSignature, type CaptureToolContext, type ReadToolContext } from "./protocol-tool-history.js";

export { createSseBridgeTransform } from "./protocol-sse.js";

const documentPlaceholder = "[Attached document omitted during cross-protocol bridging]";
const defaultMaxOutputTokens = 8192;

function isDocument(part: JsonObject): boolean {
  return part.type === "document" || part.type === "input_file" || part.type === "file";
}

function toChatContent(value: unknown): unknown {
  if (typeof value === "string") return value;
  return rows(value).flatMap<JsonObject>((part) => {
    if (isDocument(part)) return [{ type: "text", text: documentPlaceholder }];
    if (typeof part.text === "string") return [{ type: "text", text: part.text }];
    if (part.type === "input_image" && typeof part.image_url === "string") {
      return [{ type: "image_url", image_url: { url: part.image_url, detail: part.detail } }];
    }
    const source = object(part.source);
    if (part.type === "image" && source?.type === "url") return [{ type: "image_url", image_url: { url: source.url } }];
    if (part.type === "image" && source?.type === "base64") {
      return [{ type: "image_url", image_url: { url: `data:${source.media_type};base64,${source.data}` } }];
    }
    return [];
  });
}

function fromChatContent(value: unknown, to: GatewayProtocol, role: unknown): JsonObject[] {
  const parts = typeof value === "string" ? [{ type: "text", text: value }] : rows(value);
  return parts.flatMap<JsonObject>((part) => {
    if (part.type === "text" || isDocument(part)) {
      const text = isDocument(part) ? documentPlaceholder : string(part.text);
      if (text === undefined || (to === "anthropic-messages" && text === "")) return [];
      const type = to === "anthropic-messages" ? "text" : role === "assistant" ? "output_text" : "input_text";
      return [{ type, text }];
    }
    const image = object(part.image_url);
    const url = string(image?.url);
    if (part.type !== "image_url" || !url) return [];
    if (to === "openai-responses") return [{ type: "input_image", image_url: url, detail: image?.detail ?? "auto" }];
    const dataUrl = /^data:(image\/[^;]+);base64,(.+)$/s.exec(url);
    const source = dataUrl ? { type: "base64", media_type: dataUrl[1], data: dataUrl[2] } : { type: "url", url };
    return [{ type: "image", source }];
  });
}

function responsesMessages(body: JsonObject): JsonObject[] {
  const messages: JsonObject[] = [];
  if (typeof body.instructions === "string") messages.push({ role: "system", content: body.instructions });
  if (typeof body.input === "string") return [...messages, { role: "user", content: body.input }];
  for (const item of rows(body.input)) {
    if (item.type === "function_call") {
      const call = chatTool(toolPart(item.call_id, item.name, item.arguments));
      const last = messages.at(-1);
      if (last?.role === "assistant") last.tool_calls = [...rows(last.tool_calls), call];
      else messages.push({ role: "assistant", content: null, tool_calls: [call] });
    } else if (item.type === "function_call_output") {
      messages.push({ role: "tool", tool_call_id: item.call_id, content: toChatContent(item.output) });
    } else if (typeof item.role === "string") {
      const content = toChatContent(item.content);
      const last = messages.at(-1);
      if (item.role === "assistant" && last?.role === "assistant") {
        const parts = (value: unknown) => typeof value === "string" ? [{ type: "text", text: value }] : rows(value);
        last.content = [...parts(last.content), ...parts(content)];
      } else messages.push({ role: item.role, content });
    }
  }
  return messages;
}

function anthropicMessages(body: JsonObject): JsonObject[] {
  const messages: JsonObject[] = [];
  if (body.system !== undefined) messages.push({ role: "system", content: toChatContent(body.system) });
  const parts = (value: unknown) => typeof value === "string" ? [{ type: "text", text: value }] : rows(value);
  const append = (role: unknown, content: unknown, calls: JsonObject[] = []) => {
    const previous = messages.at(-1);
    if (role === "assistant" && previous?.role === "assistant") {
      const merged = [...parts(previous.content), ...parts(content)];
      previous.content = merged.length ? merged : null;
      if (calls.length) previous.tool_calls = [...rows(previous.tool_calls), ...calls];
    } else {
      messages.push({ role, content, ...(calls.length && { tool_calls: calls }) });
    }
  };
  for (const message of rows(body.messages)) {
    if (typeof message.content === "string") {
      append(message.role, message.content);
      continue;
    }
    let content: JsonObject[] = [];
    let calls: JsonObject[] = [];
    const flush = () => {
      if (content.length || calls.length) append(message.role, content.length ? content : null, calls);
      content = [];
      calls = [];
    };
    for (const part of rows(message.content)) {
      if (part.type === "tool_result") {
        flush();
        messages.push({ role: "tool", tool_call_id: part.tool_use_id, content: toChatContent(part.content ?? "") });
      } else if (part.type === "tool_use") {
        calls.push(chatTool(toolPart(part.id, part.name, part.input)));
      } else {
        content.push(...rows(toChatContent([part])));
      }
    }
    flush();
  }
  return messages;
}

function bridgeTools(from: GatewayProtocol, to: GatewayProtocol, raw: unknown): JsonObject[] {
  return rows(raw).map((tool) => {
    const anthropic = from === "anthropic-messages";
    const custom = anthropic ? tool.type === undefined || tool.type === "custom" : tool.type === "function";
    const fn = from === "openai-chat" ? object(tool.function) : tool;
    if (!custom || !fn) {
      throw invalidArgument("Only function tools can be used across gateway protocols.");
    }
    const { name, description } = fn;
    const parameters = anthropic ? fn.input_schema : fn.parameters;
    if (to === "anthropic-messages") return { name, description, input_schema: parameters ?? { type: "object" } };
    const definition = { name, description, parameters, ...(!anthropic && typeof fn.strict === "boolean" && { strict: fn.strict }) };
    if (to === "openai-responses") return { type: "function", ...definition };
    return { type: "function", function: definition };
  });
}

function toChatChoice(from: GatewayProtocol, value: unknown): unknown {
  const choice = object(value);
  if (!choice) return value;
  if (from === "anthropic-messages" && choice.type === "any") return "required";
  if (choice.type === "auto" || choice.type === "none") return choice.type;
  return { type: "function", function: { name: choice.name } };
}

function asChat(from: GatewayProtocol, body: JsonObject): JsonObject {
  if (from === "openai-chat") return body;
  const responses = from === "openai-responses";
  if (responses && body.previous_response_id) {
    throw invalidArgument("Send complete conversation history when switching the model protocol.");
  }
  return {
    messages: responses ? responsesMessages(body) : anthropicMessages(body),
    ...(body.tool_choice !== undefined ? { tool_choice: toChatChoice(from, body.tool_choice) } : {}),
    max_completion_tokens: responses ? body.max_output_tokens : body.max_tokens,
    stop: body.stop_sequences,
    temperature: body.temperature,
    top_p: body.top_p,
    stream: body.stream,
  };
}

function chatRequestMessages(messages: JsonObject[], readTool?: ReadToolContext): JsonObject[] {
  const output: JsonObject[] = [];
  const counts = new Map<string, number>();
  if (readTool) for (const message of messages) {
    for (const { id } of rows(message.tool_calls))
      if (typeof id === "string") counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  let images: JsonObject[] = [];
  const appendImages = () => {
    if (!images.length) return;
    output.push({ role: "user", content: images });
    images = [];
  };
  for (const message of messages) {
    const role = message.role === "developer" ? "system" : message.role;
    let { content } = message;
    if (role !== "tool") appendImages();
    if (role === "tool" && Array.isArray(content)) {
      const parts = rows(content);
      const attachments = parts.filter((part) => part.type === "image_url");
      if (attachments.length) {
        images.push(...attachments);
        content = [...parts.filter((part) => part.type !== "image_url"),
          { type: "text", text: "[Tool result images are attached to the next user message.]" }];
      }
    }
    if ((role === "system" || role === "assistant" || role === "tool") && Array.isArray(content) &&
        content.every((part) => object(part)?.type === "text")) {
      content = textOf(content);
    }
    if (readTool && role === "assistant") {
      for (const call of rows(message.tool_calls)) {
        const context = typeof call.id === "string" && counts.get(call.id) === 1 ? readTool(call.id) : undefined;
        if (context?.thoughtSignature !== undefined)
          call.extra_content = { google: { thought_signature: context.thoughtSignature } };
        if (context?.reasoningContent !== undefined) message.reasoning_content ??= context.reasoningContent;
      }
    }
    output.push({ ...message, role, content });
  }
  appendImages();
  return output;
}

function fromChatMessages(messages: JsonObject[], to: GatewayProtocol): JsonObject {
  const system: string[] = [];
  const input: JsonObject[] = [];
  const appendAnthropic = (role: unknown, content: JsonObject[]) => {
    if (!content.length) return;
    const previous = input.at(-1);
    if (previous?.role === role && previous) previous.content = [...rows(previous.content), ...content];
    else input.push({ role, content });
  };
  for (const message of messages) {
    const role = message.role;
    if (role === "system" || role === "developer") {
      system.push(textOf(message.content));
      continue;
    }
    if (role === "tool") {
      if (to === "openai-responses") {
        input.push({ type: "function_call_output", call_id: message.tool_call_id,
          output: typeof message.content === "string" ? message.content : fromChatContent(message.content, to, "user") });
      } else {
        const content = fromChatContent(message.content, to, "user");
        appendAnthropic("user", [{ type: "tool_result", tool_use_id: message.tool_call_id,
          ...(content.length ? { content } : {}) }]);
      }
      continue;
    }
    const content = fromChatContent(message.content, to, role);
    const calls = rows(message.tool_calls).map((call) => toolPart(call.id, object(call.function)?.name, object(call.function)?.arguments));
    if (to === "openai-responses") {
      if (content.length) input.push({ type: "message", role, content });
      input.push(...calls.map((call) => ({ type: "function_call", call_id: call.id, name: call.name, arguments: call.args })));
    } else {
      content.push(...calls.map((call) => ({
        type: "tool_use", id: call.id, name: call.name, input: argumentsObject(call.args),
      })));
      appendAnthropic(role, content);
    }
  }
  const instructions = system.filter(Boolean).join("\n\n") || undefined;
  if (to === "openai-responses") return { instructions, input };
  const cacheControl = { type: "ephemeral" };
  const lastBlock = rows(input.at(-1)?.content).at(-1);
  if (lastBlock) lastBlock.cache_control = cacheControl;
  return {
    system: instructions !== undefined ? [{ type: "text", text: instructions, cache_control: cacheControl }] : undefined,
    messages: input,
  };
}

function fromChatChoice(to: GatewayProtocol, value: unknown): unknown {
  const choice = object(value);
  if (to === "openai-responses") return choice ? { type: "function", name: object(choice.function)?.name } : value;
  if (choice) return { type: "tool", name: object(choice.function)?.name };
  return value === undefined ? undefined : { type: value === "required" ? "any" : value };
}

export function translateRequestBody(
  from: GatewayProtocol, to: GatewayProtocol, body: JsonObject, upstreamModel?: string, declaredMaxOutputTokens?: number,
  readTool?: ReadToolContext, onOmitted?: (field: "reasoning_effort" | "reasoning.effort") => void,
): JsonObject {
  const model = upstreamModel ?? body.model;
  if (from === to) return model === body.model ? body : { ...body, model };
  if ([body.response_format, object(body.text)?.format].some((format) => format != null && object(format)?.type !== "text")) {
    throw invalidArgument("Only plain text output can be requested across gateway protocols.");
  }
  const rawEffort = from === "openai-chat" ? body.reasoning_effort
    : from === "openai-responses" ? object(body.reasoning)?.effort : undefined;
  const effort = typeof rawEffort === "string" && rawEffort.trim() ? rawEffort : undefined;
  if (to === "anthropic-messages" && rawEffort != null)
    onOmitted?.(from === "openai-chat" ? "reasoning_effort" : "reasoning.effort");
  const parallel = from !== "anthropic-messages" && typeof body.parallel_tool_calls === "boolean"
    ? { parallel_tool_calls: body.parallel_tool_calls } : {};
  const chat = asChat(from, body);
  const maxTokens = chat.max_completion_tokens ?? chat.max_tokens;
  const tools = body.tools === undefined ? undefined : bridgeTools(from, to, body.tools);
  if (to === "openai-chat") {
    return {
      ...chat, model, messages: chatRequestMessages(rows(chat.messages), readTool), tools, ...parallel,
      ...(effort != null && { reasoning_effort: effort }),
      max_completion_tokens: maxTokens ?? declaredMaxOutputTokens ?? defaultMaxOutputTokens,
      ...(chat.stream === true ? { stream_options: { include_usage: true } } : {}),
    };
  }
  if (typeof chat.n === "number" && chat.n > 1) throw invalidArgument("Cross-protocol requests support one completion at a time.");
  const common = {
    ...fromChatMessages(rows(chat.messages), to), model, tools,
    tool_choice: fromChatChoice(to, chat.tool_choice), temperature: chat.temperature, top_p: chat.top_p, stream: chat.stream,
  };
  return to === "openai-responses"
    ? { ...common, store: false, max_output_tokens: maxTokens, ...parallel, ...(effort != null && { reasoning: { effort } }) }
    : { ...common, max_tokens: maxTokens ?? declaredMaxOutputTokens ?? defaultMaxOutputTokens,
        stop_sequences: typeof chat.stop === "string" ? [chat.stop] : chat.stop };
}

export function translateJsonResponse(
  from: GatewayProtocol, to: GatewayProtocol, json: JsonObject, logicalModel?: string,
  captureTool?: CaptureToolContext,
): JsonObject {
  if (from === to) return json;
  if (json.error) return protocolError(to, json.error);
  const output: ModelOutput = {
    id: string(json.id) ?? randomUUID(), model: logicalModel ?? string(json.model) ?? "",
    created: typeof (json.created_at ?? json.created) === "number" ? Number(json.created_at ?? json.created) : Math.floor(Date.now() / 1000),
    parts: [], usage: readUsage(from, json.usage),
  };
  if (from === "openai-chat") {
    const choice = rows(json.choices)[0];
    const message = object(choice?.message);
    const text = string(message?.content) ?? string(message?.refusal);
    if (text) output.parts.push({ type: "text", text });
    for (const call of rows(message?.tool_calls)) {
      const part = toolPart(call.id, object(call.function)?.name, object(call.function)?.arguments);
      output.parts.push(part);
      captureTool?.(part.id, { thoughtSignature: thoughtSignature(call), reasoningContent: string(message?.reasoning_content) });
    }
    output.finish = string(choice?.finish_reason);
  } else if (from === "openai-responses") {
    for (const item of rows(json.output)) {
      if (item.type === "function_call") output.parts.push(toolPart(item.call_id, item.name, item.arguments));
      if (item.type !== "message") continue;
      for (const part of rows(item.content)) {
        const text = responseMessagePartText(part);
        if (text) output.parts.push({ type: "text", text });
      }
    }
    output.finish = string(object(json.incomplete_details)?.reason);
  } else {
    for (const part of rows(json.content)) {
      if (part.type === "tool_use") output.parts.push(toolPart(part.id, part.name, part.input));
      else if (typeof part.text === "string" && part.text) output.parts.push({ type: "text", text: part.text });
    }
    output.finish = string(json.stop_reason);
    output.stopSequence = string(json.stop_sequence);
  }

  if (to === "openai-responses") return responsesOutput(output);
  if (to === "anthropic-messages") return anthropicOutput(output);
  const text = output.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
  const calls = output.parts.flatMap((part) => part.type === "tool" ? [chatTool(part)] : []);
  return {
    id: output.id, object: "chat.completion", created: output.created, model: output.model,
    choices: [{ index: 0, message: { role: "assistant", content: text || (calls.length ? null : ""),
      ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finishReason(output, to) }],
    ...(output.usage ? { usage: renderUsage(to, output.usage) } : {}),
  };
}
