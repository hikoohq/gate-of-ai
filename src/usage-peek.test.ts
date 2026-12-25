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
