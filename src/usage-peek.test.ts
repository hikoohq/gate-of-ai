import * as assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { test } from "node:test";
import { createUsagePeek } from "./usage-peek.js";

test("oversized Responses frames recover nested terminal usage across chunks and at EOF", async () => {
  const usage = { input_tokens: 18, output_tokens: 12, input_tokens_details: { cached_tokens: 5 },
    output_tokens_details: { reasoning_tokens: 7 }, note: 'quoted braces } { and \\ " escapes' };
  const output = [{ type: "message", content: [{ type: "output_text", text: "x".repeat(320 * 1024) + "返回" }] }];
  const expected = { inputTokens: 18, outputTokens: 12, cacheReadTokens: 5, freshInputTokens: 13,
    reasoningTokens: 7, visibleOutputTokens: 5 };
  for (const [data, ending, withEvent] of [[{ output, usage }, "\r\n\r\n", true], [{ usage, output }, "", false],
    [{ output, usage }, "", false]] as const) {
    const peek = createUsagePeek("openai-responses", "text/event-stream");
    const type = "response.completed";
    const buffer = Buffer.from((withEvent ? "event: " + type + "\n" : "") + "data: " +
      JSON.stringify({ type, response: data }) + ending);
    assert.ok(buffer.length > 300 * 1024);
    const chunks: Buffer[] = [];
    for (let i = 0; i < buffer.length; i += 8_003) chunks.push(buffer.subarray(i, i + 8_003));
    await pipeline(Readable.from(chunks), peek.transform, new Writable({ write(_chunk, _encoding, done) { done(); } }));
    assert.equal(peek.hasTerminalEvent(), true);
    assert.deepEqual(peek.getUsage(), expected);
  }
});

test("oversized Responses frames read only response.usage and the root event type", async () => {
  const output = [{ text: '"usage": {"input_tokens": 410, "output_tokens": 420} } \\ 返回'.repeat(8_000) }];
  const usage = { input_tokens: 18, output_tokens: 12, input_tokens_details: { cached_tokens: 5 },
    output_tokens_details: { reasoning_tokens: 7 } };
  const tool = { parameters: { properties: { usage: { input_tokens: 999, output_tokens: 999 } } } };
  const tools = Array.from({ length: 44 }, () => ({ ...tool, description: "x".repeat(1024) }));
  const completed = "response.completed";
  const expected = { inputTokens: 18, outputTokens: 12, cacheReadTokens: 5, freshInputTokens: 13,
    reasoningTokens: 7, visibleOutputTokens: 5 };
  const cases = [
    { event: { type: completed, response: { output, usage, tools } }, terminal: true, counts: expected },
    { event: { response: { output, usage, tools: [tool] }, type: completed }, terminal: true, counts: expected },
    { event: { type: completed, response: { output, tools } }, terminal: true },
    { event: { item: { type: completed, usage }, output, type: "response.output_item.done" }, terminal: false },
  ];
  for (const { event, terminal, counts } of cases) {
    for (const ending of ["\r\n\r\n", ""]) {
      const peek = createUsagePeek("openai-responses", "text/event-stream");
      const buffer = Buffer.from("data: " + JSON.stringify(event) + ending);
      const chunks: Buffer[] = [buffer.subarray(0, 3), buffer.subarray(3, 7)];
      for (let i = 7; i < buffer.length; i += 8_003) chunks.push(buffer.subarray(i, i + 8_003));
      await pipeline(Readable.from(chunks), peek.transform, new Writable({ write(_chunk, _encoding, done) { done(); } }));
      assert.equal(peek.hasTerminalEvent(), terminal);
      assert.deepEqual(peek.getUsage(), counts);
    }
  }
});

test("W5-23 peek joins data per event, prefers payload type, and preserves bytes and first token", async () => {
  for (const newline of ["\n", "\r\n", "\r"]) {
    for (const length of [1, 300 * 1024]) {
      let first = 0;
      const peek = createUsagePeek("openai-responses", "text/event-stream", () => { first++; });
      const bytes = Buffer.from([
        "\uFEFFevent: response.output_text.delta", 'data: {"delta":', 'data: "中文"}', "",
        'data: {"type":"response.output_text.delta","delta":"again"}', "",
        "event: response.failed", ": comment", 'data: {"type": "response.completed",',
        'data: "response": {"output":[{"usage":{"input_tokens":999},"text":"' + "x".repeat(length) + '"}],',
        'data: "usage": {"input_tokens": 5,', 'data: "output_tokens":3}}}',
      ].join(newline));
      const chunks: Buffer[] = [];
      for (let i = 0; i < bytes.length;) {
        const next = i + (i < 100 ? 1 : 4093);
        chunks.push(bytes.subarray(i, next));
        i = next;
      }
      const received: Buffer[] = [];
      await pipeline(Readable.from(chunks), peek.transform, new Writable({ write(chunk, _enc, done) { received.push(chunk); done(); } }));
      assert.deepEqual(Buffer.concat(received), bytes);
      assert.deepEqual([first, peek.hasTerminalEvent(), peek.hasProtocolError(), peek.getUsage()?.inputTokens,
        peek.getUsage()?.outputTokens], [1, true, false, 5, 3]);
    }
  }
});

test("W5-22/23 explicit SSE errors win over terminal markers for every protocol", async () => {
  for (const [protocol, end] of [["openai-chat", "[DONE]"], ["openai-responses", '{"type":"response.completed"}'],
    ["anthropic-messages", '{"type":"message_stop"}']] as const) {
    const peek = createUsagePeek(protocol, "text/event-stream");
    const wire = 'event: error\ndata: {"message":\ndata: "failed"}\n\ndata: ' + end + '\n\n';
    await pipeline(Readable.from([wire]), peek.transform, new Writable({ write(_c, _e, done) { done(); } }));
    assert.equal(peek.hasProtocolError(), true);
  }
});
