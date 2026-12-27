import { Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import { baseRespStatusCode } from "./adapter-http.js";
import { scanResponsesFrame } from "./responses-frame.js";

export interface ExtractedUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  freshInputTokens?: number;
  visibleOutputTokens?: number;
  reasoningTokens?: number;
}

const JSON_FULL_PARSE_LIMIT = 256 * 1024;
const JSON_TAIL_WINDOW = 32 * 1024;
const SSE_MAX_LINE_BYTES = 64 * 1024;
const RESPONSES_MAX_SSE_LINE_BYTES = 256 * 1024;

function hasBusinessError(response: Record<string, unknown>): boolean {
  const code = baseRespStatusCode(response);
  return code !== undefined && code !== "0";
}

export function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

export function hasCoreTokens(usage: ExtractedUsage | undefined):
  usage is ExtractedUsage & { inputTokens: number; outputTokens: number } {
  return usage?.inputTokens !== undefined && usage.outputTokens !== undefined;
}

export function normalizeTokenUsage(usage: ExtractedUsage | undefined): ExtractedUsage | undefined {
  if (!usage) return;
  const read = nonNegInt(usage.cacheReadTokens);
  const write = nonNegInt(usage.cacheWriteTokens);
  const cache = (read ?? 0) + (write ?? 0);
  const rawInput = nonNegInt(usage.inputTokens);
  const fresh = nonNegInt(usage.freshInputTokens) ?? (rawInput === undefined ? undefined : Math.max(0, rawInput - cache));
  const reasoning = nonNegInt(usage.reasoningTokens);
  const declaredVisible = nonNegInt(usage.visibleOutputTokens);
  const rawOutput = nonNegInt(usage.outputTokens) ?? (declaredVisible === undefined ? reasoning : declaredVisible + (reasoning ?? 0));
  const output = rawOutput === undefined ? undefined : Math.max(rawOutput, reasoning ?? 0);
  return {
    ...(fresh !== undefined && { freshInputTokens: fresh, inputTokens: fresh + cache }),
    ...(output !== undefined && { outputTokens: output, visibleOutputTokens: output - (reasoning ?? 0) }),
    ...(read !== undefined && { cacheReadTokens: read }),
    ...(write !== undefined && { cacheWriteTokens: write }),
    ...(reasoning !== undefined && { reasoningTokens: reasoning }),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function chatStreamUsage(frame: Record<string, unknown>): unknown {
  return frame.usage ?? asRecord(frame.x_groq)?.usage;
}

export function readUsageParts(protocol: GatewayProtocol, raw: unknown): ExtractedUsage | undefined {
  const u = asRecord(raw);
  if (!u) return;
  const anthropic = protocol === "anthropic-messages";
  const chat = protocol === "openai-chat";
  const input = nonNegInt(chat ? u.prompt_tokens : u.input_tokens) ?? nonNegInt(chat ? u.input_tokens : u.prompt_tokens);
  const output = nonNegInt(chat ? u.completion_tokens : u.output_tokens) ?? nonNegInt(chat ? u.output_tokens : u.completion_tokens);
  const details = asRecord(chat ? u.prompt_tokens_details ?? u.input_tokens_details : u.input_tokens_details ?? u.prompt_tokens_details);
  const outDetails = asRecord(chat ? u.completion_tokens_details ?? u.output_tokens_details : u.output_tokens_details ?? u.completion_tokens_details);
  const creation = asRecord(u.cache_creation);
  const read = anthropic ? nonNegInt(u.cache_read_input_tokens)
    : nonNegInt(details?.cached_tokens) ?? nonNegInt(details?.cached_input_tokens) ?? nonNegInt(u.cached_tokens) ?? nonNegInt(u.cached_input_tokens);
  const write = anthropic ? nonNegInt(u.cache_creation_input_tokens) ?? (creation
    ? (nonNegInt(creation.ephemeral_5m_input_tokens) ?? 0) + (nonNegInt(creation.ephemeral_1h_input_tokens) ?? 0) : undefined)
    : nonNegInt(details?.cache_creation_tokens) ?? nonNegInt(details?.cache_write_tokens) ?? nonNegInt(details?.cache_write_input_tokens)
      ?? nonNegInt(u.cache_creation_tokens) ?? nonNegInt(u.cache_write_tokens) ?? nonNegInt(u.cache_write_input_tokens);
  const reasoning = anthropic ? nonNegInt(outDetails?.thinking_tokens)
    : nonNegInt(outDetails?.reasoning_tokens) ?? nonNegInt(outDetails?.reasoning_output_tokens)
      ?? nonNegInt(u.reasoning_tokens) ?? nonNegInt(u.reasoning_output_tokens);
  if ([input, output, read, write, reasoning].every(value => value === undefined)) return;
  // Some Chat endpoints (xAI) report visible completion and reasoning separately.
  const total = nonNegInt(u.total_tokens);
  const separate = chat && total !== undefined && input !== undefined && output !== undefined &&
    reasoning !== undefined && total - input === output + reasoning;
  return {
    ...(input !== undefined && (anthropic ? { freshInputTokens: input } : { inputTokens: input })),
    ...(output !== undefined && { outputTokens: separate ? total - input : output }),
    ...(read !== undefined && { cacheReadTokens: read }),
    ...(write !== undefined && { cacheWriteTokens: write }),
    ...(reasoning !== undefined && { reasoningTokens: reasoning }),
  };
}

export function parseUsageObject(protocol: GatewayProtocol, raw: unknown): ExtractedUsage | undefined {
  return normalizeTokenUsage(readUsageParts(protocol, raw));
}

const hasText = (...values: unknown[]) => values.some(value => typeof value === "string" && value.length > 0);

function hasStreamToken(protocol: GatewayProtocol, event: Record<string, unknown>): boolean {
  if (protocol === "anthropic-messages") {
    if (event.type !== "content_block_delta" && event.type !== "content_block_start") return false;
    const delta = asRecord(event.delta ?? event.content_block);
    return hasText(delta?.text, delta?.thinking, delta?.partial_json) || delta?.type === "tool_use" && hasText(delta.name, delta.id);
  }
  if (protocol === "openai-responses") {
    const item = asRecord(event.item);
    if (event.type === "response.output_item.added") return item?.type === "function_call" && hasText(item.name);
    return typeof event.type === "string" && /^response\.(?:output_text|refusal|reasoning|reasoning_text|reasoning_summary_text|function_call_arguments)\.delta$/.test(event.type)
      && hasText(event.delta);
  }
  return Array.isArray(event.choices) && event.choices.some(choice => {
    const delta = asRecord(asRecord(choice)?.delta);
    const fn = asRecord(delta?.function_call);
    return hasText(delta?.content, delta?.reasoning_content, delta?.reasoning, fn?.name, fn?.arguments)
      || Array.isArray(delta?.tool_calls) && delta.tool_calls.some(tool => {
        const item = asRecord(tool);
        const call = asRecord(item?.function);
        return hasText(item?.id, call?.name, call?.arguments);
      });
  });
}

function mergeUsage(target: ExtractedUsage | undefined, next: ExtractedUsage | undefined): ExtractedUsage | undefined {
  return next ? { ...(target ?? {}), ...next } : target;
}

function extractTailUsageObject(tail: string): unknown {
  for (const match of [...tail.matchAll(/"usage"\s*:\s*\{/g)].reverse()) {
    const start = match.index! + match[0].length - 1;
    let depth = 0, quoted = false, escaped = false;
    for (let end = start; end < tail.length; end++) {
      const char = tail[end];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) {
        try { return JSON.parse(tail.slice(start, end + 1)); } catch { break; }
      }
    }
  }
  return undefined;
}

export function createUsagePeek(
  protocol: GatewayProtocol,
  contentType: string,
  onFirstToken?: (at: number) => void,
  recognizeMiniMaxErrors = false,
) {
  const lower = contentType.toLowerCase();
  const isSse = lower.includes("text/event-stream");
  const isJson = lower.includes("application/json") || (!isSse && !lower);
  const decoder = new StringDecoder("utf8");
  const maxSseLine = protocol === "openai-responses" ? RESPONSES_MAX_SSE_LINE_BYTES : SSE_MAX_LINE_BYTES;

  let usage: ExtractedUsage | undefined;
  let anthropicOutputReported = false;
  let protocolError = false;
  let sawTerminal = false;
  let lineBuf = "";
  let lineSize = 0;
  let lineOverflow = false;
  let overflowFrame: ReturnType<typeof scanResponsesFrame> | undefined;
  let currentEvent = "";
  const terminalEvent = /^(?:response\.(?:completed|incomplete|failed)|error)$/;
  const handleResponsesEvent = (type: unknown, rawUsage: unknown) => {
    if (typeof type !== "string" || !terminalEvent.test(type)) return;
    if (type === "response.failed" || type === "error") protocolError = true;
    if (type === "error") return;
    sawTerminal = true;
    usage = mergeUsage(usage, readUsageParts(protocol, rawUsage));
  };
  let jsonBytes = 0;
  let jsonOverflow = false;
  const jsonChunks: Buffer[] = [];
  let tailBuf: Buffer = Buffer.alloc(0);
  let firstTokenAt: number | undefined;
  const markFirstToken = () => {
    if (firstTokenAt !== undefined) return;
    firstTokenAt = performance.now();
    onFirstToken?.(firstTokenAt);
  };

  const handleSseLine = (rawLine: string) => {
    if (!rawLine) { currentEvent = ""; return; }
    if (rawLine.startsWith("event:")) { currentEvent = rawLine.slice(6).trim(); return; }
    if (!rawLine.startsWith("data:")) return;
    const payload = rawLine.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(payload) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      parsed = value as Record<string, unknown>;
    } catch { return; }

    if (recognizeMiniMaxErrors && hasBusinessError(parsed)) protocolError = true;
    if (firstTokenAt === undefined && hasStreamToken(protocol, parsed)) markFirstToken();
    if (protocol === "anthropic-messages") {
      if (parsed.type === "message_start" && parsed.message && typeof parsed.message === "object") {
        usage = mergeUsage(usage, readUsageParts(protocol, (parsed.message as Record<string, unknown>).usage));
      } else if (parsed.type === "message_delta") {
        const delta = readUsageParts(protocol, parsed.usage);
        if (delta?.outputTokens !== undefined) anthropicOutputReported = true;
        usage = mergeUsage(usage, delta);
      } else if (parsed.type === "error") protocolError = true;
    } else if (protocol === "openai-responses") {
      handleResponsesEvent(parsed.type, asRecord(parsed.response)?.usage);
    } else {
      if (parsed.error) protocolError = true;
      usage = mergeUsage(usage, readUsageParts(protocol, chatStreamUsage(parsed)));
    }
  };

  const appendSseLine = (segment: string) => {
    if (!lineOverflow) {
      lineSize += protocol === "openai-responses" ? Buffer.byteLength(segment) : segment.length;
      if (lineSize <= maxSseLine) {
        lineBuf += segment;
        return;
      }
      lineOverflow = true;
      if (protocol === "openai-responses") {
        const prefixMissing = Math.max(0, 5 - lineBuf.length);
        if (lineBuf.slice(0, 5) + segment.slice(0, prefixMissing) === "data:") {
          overflowFrame = scanResponsesFrame();
          overflowFrame.feed(lineBuf.slice(5));
          overflowFrame.feed(segment.slice(prefixMissing));
        }
      }
      lineBuf = "";
    } else overflowFrame?.feed(segment);
  };

  const finishSseLine = () => {
    if (lineOverflow) {
      const result = overflowFrame?.result();
      if (result) handleResponsesEvent(terminalEvent.test(currentEvent) ? currentEvent : result.type, result.usage);
    }
    else handleSseLine(lineBuf.replace(/\r$/, ""));
    lineBuf = "";
    overflowFrame = undefined;
    lineSize = 0;
    lineOverflow = false;
  };

  const feedSseText = (text: string) => {
    let start = 0;
    for (let end = text.indexOf("\n", start); end !== -1; end = text.indexOf("\n", start)) {
      appendSseLine(text.slice(start, end));
      finishSseLine();
      start = end + 1;
    }
    if (start < text.length) appendSseLine(text.slice(start));
  };

  const transform = new Transform({
    transform(chunk, _enc, cb) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (isSse) {
        feedSseText(decoder.write(buf));
      } else if (isJson) {
        if (!jsonOverflow && jsonBytes + buf.byteLength <= JSON_FULL_PARSE_LIMIT) {
          jsonChunks.push(buf);
          jsonBytes += buf.byteLength;
        } else {
          const prior = jsonOverflow ? tailBuf : Buffer.concat(jsonChunks, jsonBytes);
          const next = buf.subarray(-JSON_TAIL_WINDOW);
          tailBuf = Buffer.concat([prior.subarray(Math.max(0, prior.length + next.length - JSON_TAIL_WINDOW)), next]);
          jsonOverflow = true;
          jsonChunks.length = 0;
        }
      }
      cb(null, chunk);
    },
    flush(cb) {
      if (isSse) {
        const rest = decoder.end();
        if (rest) feedSseText(rest);
        if (lineOverflow || lineBuf) finishSseLine();
      } else if (isJson) {
        if (!jsonOverflow && jsonChunks.length > 0) {
          try {
            const parsed = JSON.parse(Buffer.concat(jsonChunks).toString("utf8")) as Record<string, unknown>;
            if (parsed && (parsed.error || (recognizeMiniMaxErrors && hasBusinessError(parsed)))) protocolError = true;
            usage = readUsageParts(protocol, parsed?.usage);
          } catch { /* non-JSON or malformed */ }
          jsonChunks.length = 0;
        } else if (jsonOverflow && tailBuf.length > 0) {
          usage = readUsageParts(protocol, extractTailUsageObject(tailBuf.toString("utf8")));
          tailBuf = Buffer.alloc(0);
        }
      }
      cb();
    },
  });

  return {
    transform,
    hasProtocolError: () => protocolError,
    hasTerminalEvent: () => sawTerminal,
    getUsage(): ExtractedUsage | undefined {
      if (protocol === "anthropic-messages" && isSse && (!anthropicOutputReported || protocolError)) return;
      const normalized = normalizeTokenUsage(usage);
      return hasCoreTokens(normalized) ? normalized : undefined;
    },
  };
}
