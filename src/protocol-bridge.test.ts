import * as assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { group, http, json, post, provider, setup } from "./gateway.test.js";
import { normalizeRemoteModels } from "./adapter-presets.js";
import { createSseBridgeTransform, translateJsonResponse, translateRequestBody } from "./protocol-bridge.js";
import { selectModel, upstreamRequestBody } from "./upstream.js";

const [chat, responses, anthropic] = ["openai-chat", "openai-responses", "anthropic-messages"] as const;
const wire = (value: unknown) => JSON.parse(JSON.stringify(value));

test("Responses bridges expose only message text and refusals in JSON and SSE", async () => {
  const output = [
    { type: "reasoning", content: [{ type: "output_text", text: "private reasoning" }] },
    { type: "message", content: [{ type: "reasoning_text", text: "private part" }, { type: "output_text", text: "visible" },
      { text: " legacy" }, { type: "refusal", refusal: " refused" }] },
  ];
  const json = translateJsonResponse(responses, chat, { output });
  assert.match(JSON.stringify(json), /"content":"visible legacy refused"/);
  assert.doesNotMatch(JSON.stringify(json), /private/);
  const messages = [
    { type: "response.output_item.done", output_index: 0, item: output[0] },
    { type: "response.completed", response: { output } },
  ];
  const bridge = createSseBridgeTransform(responses, chat);
  let text = "";
  for await (const chunk of Readable.from(messages.map(item => "data: " + JSON.stringify(item) + "\n\n")).pipe(bridge)) text += chunk;
  assert.doesNotMatch(text, /private/);
  const deltas = text.split("\n").flatMap(line => {
    if (!line.startsWith("data: {")) return [];
    return [JSON.parse(line.slice(6)).choices?.[0]?.delta?.content ?? ""];
  });
  assert.equal(deltas.join(""), "visible legacy refused");
});

test("cross-protocol history keeps a tool batch with its consecutive assistant content", () => {
  const call = { type: "function_call", call_id: "first", name: "lookup", arguments: "{}" };
  const body = { input: [call, { role: "assistant", content: "Looking up the answer." },
    { type: "function_call_output", call_id: "first", output: "found" }] };
  const { messages } = wire(translateRequestBody(responses, chat, body));
  assert.deepEqual(messages.map((message: { role: string }) => message.role), ["assistant", "tool"]);
  assert.equal(messages[0].content, "Looking up the answer.");
  assert.equal(messages[0].tool_calls[0].id, messages[1].tool_call_id);

  const converted = wire(translateRequestBody(chat, anthropic, {
    messages: [messages[0], { role: "assistant", content: "Still looking." }, messages[1]],
  }));
  assert.deepEqual(converted.messages.map((message: { role: string }) => message.role), ["assistant", "user"]);
  assert.deepEqual(converted.messages[0].content.map((part: { type: string }) => part.type), ["text", "tool_use", "text"]);
  assert.equal(converted.messages[1].content[0].tool_use_id, "first");
});

test("Anthropic to Chat keeps adjacent assistant blocks and tool results in the same turn", () => {
  const { messages } = wire(translateRequestBody(anthropic, chat, { messages: [
    { role: "user", content: "Look up both entries." },
    { role: "assistant", content: [{ type: "tool_use", id: "first", name: "lookup", input: { entry: 1 } }] },
    { role: "assistant", content: "Checking." },
    { role: "assistant", content: [{ type: "text", text: "Comparing." }, { type: "tool_use", id: "second", name: "lookup", input: { entry: 2 } }] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "first", content: "One" }, { type: "tool_result", tool_use_id: "second", content: "Two" },
    ] },
    { role: "assistant", content: "Both found." },
  ] }));
  assert.deepEqual(messages.map((message: { role: string }) => message.role), ["user", "assistant", "tool", "tool", "assistant"]);
  assert.equal(messages[1].content, "Checking.\nComparing.");
  assert.deepEqual(messages[1].tool_calls.map((call: { id: string }) => call.id), ["first", "second"]);
  assert.deepEqual([messages[2].tool_call_id, messages[3].tool_call_id], ["first", "second"]);
  assert.equal(messages[4].content, "Both found.");
});

test("Anthropic SSE combines split counts before serializing bridged cache usage", async () => {
  const frames = [
    { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 60, cache_creation_input_tokens: 5 } } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 12, output_tokens: 3 } },
    { type: "message_stop" },
  ];
  const source = Readable.from(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`));
  let output = "";
  for await (const chunk of source.pipe(createSseBridgeTransform(anthropic, responses))) output += chunk;
  const completed = [...output.matchAll(/^data: (.+)$/gm)].map(match => JSON.parse(match[1]))
    .find(frame => frame.type === "response.completed");
  assert.deepEqual(completed?.response.usage, { input_tokens: 77, output_tokens: 3, total_tokens: 80,
    input_tokens_details: { cached_tokens: 60, cache_creation_tokens: 5 } });
});

test("Chat formatting preserves the parallel tool batch, and Anthropic keeps tool images nested", () => {
  const ids = ["first", "second"];
  const body = { input: [
    { role: "developer", content: [{ type: "input_text", text: "Be concise." }] },
    { role: "assistant", content: [{ type: "output_text", text: "Checking." }] },
    ...ids.map(call_id => ({ type: "function_call", call_id, name: "lookup", arguments: "{}" })),
    ...ids.map(call_id => ({ type: "function_call_output", call_id, output: [
      { type: "input_text", text: "" }, { type: "input_image", image_url: `https://example.test/${call_id}.png` }, { type: "input_file", file_id: "pdf" },
    ] })),
  ] };
  const { messages } = wire(translateRequestBody(responses, chat, body));
  assert.deepEqual(messages.map((m: { role: string }) => m.role), ["system", "assistant", "tool", "tool", "user"]);
  assert.deepEqual([messages[0].content, messages[1].content], ["Be concise.", "Checking."]);
  assert.match(messages[2].content, /Attached document omitted.*\n.*Tool result images are attached/);
  assert.deepEqual(messages[4].content.map((m: { image_url: { url: string } }) => m.image_url.url), ids.map(id => `https://example.test/${id}.png`));
  const request = wire(translateRequestBody(responses, anthropic, body));
  const results = request.messages[1].content;
  assert.deepEqual(results.map((part: { tool_use_id: string }) => part.tool_use_id), ids);
  assert.deepEqual(results[0].content, [{ type: "image", source: { type: "url", url: "https://example.test/first.png" } },
    { type: "text", text: "[Attached document omitted during cross-protocol bridging]" }]);
  for (const block of [request.system[0], results[1]]) assert.deepEqual(block.cache_control, { type: "ephemeral" });
});

test("bridge requests enforce output limits, function schemas and subscription compatibility", () => {
  for (const [from, to, source, target] of [[responses, chat, "max_output_tokens", "max_completion_tokens"],
    [chat, anthropic, "max_tokens", "max_tokens"]] as const) {
    for (const [explicit, declared, expected] of [[100, 200, 100], [undefined, 200, 200], [undefined, undefined, 8192]]) {
      assert.equal(translateRequestBody(from, to, { [source]: explicit }, undefined, declared)[target], expected);
    }
  }
  for (const [from, body] of [[anthropic, { tools: [{ type: "web_search_20250305" }] }],
    [responses, { tools: [{ type: "web_search" }] }], [responses, { text: { format: { type: "json_schema" } } }],
    [chat, { response_format: { type: "json_object" } }]] as const) {
    assert.throws(() => translateRequestBody(from, from === chat ? anthropic : chat, body), { code: "INVALID_ARGUMENT" });
  }
  const tool = { type: "custom", name: "lookup", description: "Look up", input_schema: { type: "object" }, defer_loading: true };
  const gateway: ProviderGateway = { kind: "gateway", id: "plan", name: "Plan", tags: [], document: {},
    authMode: "subscription", protocol: responses, upstreamUrl: "https://example.test" };
  for (const [from, body] of [[anthropic, { system: "Be concise.", tools: [tool], max_tokens: 200 }], [chat, { max_tokens: 200 }]] as const) {
    const request = translateRequestBody(from, responses, { ...body, messages: [{ role: "user", content: "Hello" }],
      temperature: 0.5, top_p: 0.8 });
    assert.equal(request.store, false);
    if (from === anthropic) assert.deepEqual(wire(request.tools), [{ type: "function", name: "lookup", description: "Look up", parameters: { type: "object" } }]);
    const sent = JSON.parse(upstreamRequestBody(gateway, "", request));
    assert.deepEqual([sent.stream, sent.store, sent.temperature, sent.top_p, sent.max_output_tokens], [true, false, undefined, undefined, undefined]);
    assert.deepEqual(sent.input, [{ type: "message", role: "user", content: [{ type: "input_text", text: "Hello" }] }]);
    if (from === anthropic) assert.deepEqual([sent.instructions, sent.tool_choice], ["Be concise.", "auto"]);
    else assert.ok(typeof sent.instructions === "string" && sent.instructions.length);
  }
  const models = normalizeRemoteModels([{ id: "model", top_provider: { max_completion_tokens: 200 } }, { id: "bad", max_output_tokens: -1 }]);
  assert.deepEqual(models.map(model => model.maxOutputTokens), [200, undefined]);
  assert.equal(selectModel({ ...gateway, models }, "model").declaredMaxOutputTokens, 200);
  const deepseek = { ...gateway, authMode: "api-key", protocol: chat, adapter: "deepseek" } as const;
  assert.deepEqual(JSON.parse(upstreamRequestBody(deepseek, "", { max_completion_tokens: 200 })), { max_tokens: 200 });
});

async function streamFrames(to: typeof responses | typeof anthropic, frames: (string | object)[]) {
  const source = Readable.from(frames.map(value => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`));
  let output = "";
  for await (const chunk of source.pipe(createSseBridgeTransform(chat, to))) output += chunk;
  return [...output.matchAll(/^data: (.+)$/gm)].map(match => JSON.parse(match[1]));
}

test("SSE skips malformed frames and orders Anthropic blocks without losing interleaved tool arguments", async () => {
  const chunk = (delta: object) => ({ choices: [{ delta }] });
  const tool = (index: number, args: string) => ({ index, function: { name: "lookup", arguments: args } });
  const frames = await streamFrames(anthropic, [chunk({ content: "" }), "not JSON",
    chunk({ tool_calls: [tool(0, "[1,"), tool(1, "[2,")] }), chunk({ tool_calls: [tool(0, "3]"), tool(1, "4]")] }), "[DONE]"]);
  const blocks = frames.filter(frame => /content_block_(start|stop)/.test(frame.type));
  assert.deepEqual(blocks.map(frame => [frame.type, frame.index]), [
    ["content_block_start", 0], ["content_block_stop", 0], ["content_block_start", 1], ["content_block_stop", 1],
  ]);
  const ids = blocks.filter(block => block.content_block).map(block => block.content_block.id);
  assert.ok(ids.every(id => typeof id === "string" && id.length) && new Set(ids).size === 2);
  const args = [0, 1].map(index => frames.filter(frame => frame.index === index && frame.delta)
    .map(frame => frame.delta.partial_json).join(""));
  assert.deepEqual(args, ["[1,3]", "[2,4]"]);
  const [failure] = await streamFrames(responses, [{ error: { type: "upstream_error", message: "Connection lost" } }]);
  assert.deepEqual([failure.type, failure.response.status, failure.response.error], [
    "response.failed", "failed", { code: "upstream_error", message: "Connection lost" },
  ]);
});

test("W5-24 both OpenAI protocols preserve optional strict and parallel flags on the wire", () => {
  const fn = { name: "calc", parameters: { type: "object" } };
  const functions = [{ ...fn, strict: true }, { ...fn, name: "two", strict: false }, { ...fn, name: "three" }];
  const chatTools = functions.map(f => ({ type: "function", function: f }));
  const responseTools = functions.map(f => ({ type: "function", ...f }));
  for (const parallel of [true, false, undefined]) {
    for (const [from, to, tools, expected] of [[chat, responses, chatTools, responseTools], [responses, chat, responseTools, chatTools]] as const) {
      const sent = wire(translateRequestBody(from, to, { tools, parallel_tool_calls: parallel }));
      assert.deepEqual(sent.tools, expected);
      assert.equal(sent.parallel_tool_calls, parallel);
    }
  }
  const messages = wire(translateRequestBody(chat, anthropic, { tools: chatTools, parallel_tool_calls: false }));
  assert.ok(!("parallel_tool_calls" in messages) && !("strict" in messages.tools[0]));
});

test("W5-25 reasoning effort preserves non-empty strings and omits unrepresentable fields", () => {
  const gateway: ProviderGateway = { kind: "gateway", id: "plan", name: "Plan", tags: [], document: {},
    authMode: "subscription", protocol: responses, upstreamUrl: "https://example.test" };
  for (const effort of ["low", "high", "xhigh", "future", undefined, null]) {
    const request = translateRequestBody(chat, responses, { reasoning_effort: effort });
    const sent = JSON.parse(upstreamRequestBody(gateway, "", request));
    assert.deepEqual(sent.reasoning, effort == null ? undefined : { effort });
    const reverse = wire(translateRequestBody(responses, chat, { reasoning: { effort, summary: "auto" } }));
    assert.equal(reverse.reasoning_effort, effort ?? undefined);
    assert.equal(reverse.reasoning, undefined);
  }
  for (const from of [chat, responses]) {
    const body = (effort: unknown) => from === chat ? { reasoning_effort: effort } : { reasoning: { effort } };
    const to = from === chat ? responses : chat;
    for (const effort of [" ", 1, {}, null, undefined]) {
      const result = wire(translateRequestBody(from, to, body(effort)));
      assert.equal(result.reasoning_effort ?? result.reasoning, undefined);
    }
    const omitted = wire(translateRequestBody(from, anthropic, body("high")));
    assert.ok(!("reasoning_effort" in omitted) && !("reasoning" in omitted));
    const same = body(" ");
    assert.equal(translateRequestBody(from, from, same), same);
  }
});

test("W5-23 bridge joins SSE data at event boundaries including a split BOM, CRLF and EOF", async () => {
  const input = Buffer.from('\uFEFFdata: {"choices":\r\ndata: [{"delta":{"content":"你好"}}]}\r\rdata: [DONE]');
  const transform = createSseBridgeTransform(chat, responses);
  let wire = "";
  for await (const chunk of Readable.from([...input].map(b => Buffer.from([b]))).pipe(transform)) wire += chunk;
  assert.match(wire, /response.completed/);
  assert.match(wire, /"delta":"你好"/);
  assert.equal(transform.hasProtocolError(), false);
});

test("W5-20/21 DeepSeek adapter preserves max_tokens and never exposes private context on the public wire", () => {
  const gateway: ProviderGateway = { kind: "gateway", id: "deep", name: "Deep", tags: [], document: {},
    authMode: "api-key", protocol: chat, adapter: "deepseek", upstreamUrl: "https://example.test" };
  const message = { role: "assistant", reasoning_content: "private thought", tool_calls: [{ id: "c",
    function: { name: "run", arguments: "{}" }, extra_content: { google: { thought_signature: "opaque" } } }] };
  const sent = JSON.parse(upstreamRequestBody(gateway, "", { messages: [message], max_completion_tokens: 256 }));
  assert.deepEqual(sent, { messages: [message], max_tokens: 256 });
  for (const protocol of [responses, anthropic]) {
    const output = translateJsonResponse(chat, protocol, { choices: [{ message, finish_reason: "tool_calls" }] });
    assert.doesNotMatch(JSON.stringify(output), /private thought|opaque/);
  }
});

test("W5-20/21 opens a tool on the first delta and captures its published ID even if the upstream ID arrives late", async () => {
  for (const to of [responses, anthropic]) {
    const captured: string[] = [];
    const stream = createSseBridgeTransform(chat, to, undefined, id => captured.push(id));
    let text = "";
    stream.on("data", chunk => { text += chunk; });
    const delta = (call: unknown) => "data: " + JSON.stringify({ choices: [{ delta: { tool_calls: [call] } }] }) + "\n\n";
    stream.write(delta({ index: 0, function: { arguments: '{"x":' } }));
    const id = text.match(/"(?:call_id|id)":"(call_[^"]+)"/)?.[1];
    assert.ok(id);
    assert.match(text, /function_call_arguments\.delta|input_json_delta/);
    stream.end(delta({ index: 0, id: "late", function: { name: "fn", arguments: "1}" } }) + "data: [DONE]\n\n");
    await new Promise<void>(resolve => stream.once("end", resolve));
    assert.deepEqual(captured, [id]);
    assert.ok(!text.includes('"late"'));
  }
});

test("W10-24 DeepSeek Chat disables thinking from the first bridged tool turn only", async t => {
  const sent: { tools?: unknown[]; thinking?: { type: string }; messages: { tool_call_id?: string }[] }[] = [];
  const origin = await http(t, async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    sent.push(JSON.parse(data));
    json(res, { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  });
  const app = await setup(t);
  const ds = await app.save("ds", provider(origin, { adapter: "deepseek" }));
  const virtual = await app.save("bridge", group([], { virtualModels: [{ id: "v", routes: [{ gatewayId: "ds", model: "real" }] }] }));
  const { endpoint } = await app.issue(virtual, undefined, responses);
  await post(endpoint, { model: "v", input: "hi", tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }] });
  await post(endpoint, { model: "v", input: [{ type: "function_call", call_id: "one", name: "lookup", arguments: "{}" },
    { type: "function_call_output", call_id: "one", output: "ok" }] });
  await post((await app.issue(ds)).endpoint, { tools: sent[0].tools, thinking: { type: "enabled" } });
  assert.deepEqual(sent.map(body => body.thinking?.type), ["disabled", "disabled", "enabled"]);
  assert.equal(sent[1].messages.at(-1)?.tool_call_id, "one");
});
