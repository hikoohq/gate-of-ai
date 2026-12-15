import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

let cachedBundlePromise;
function loadUiTestBundle() {
  if (cachedBundlePromise) return cachedBundlePromise;
  cachedBundlePromise = (async () => {
    const resolveDir = fileURLToPath(new URL("../ui/src", import.meta.url));
    const reactStubPlugin = {
      name: "stateful-react-stub",
      setup(b) {
        b.onResolve({ filter: /^react(?:\/.*)?$/ }, (args) => ({
          path: args.path,
          namespace: "react-stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "react-stub" }, () => ({
          contents: [
            "const stateStore = { slot: 0, values: [] };",
            "export function __resetHookState() { stateStore.slot = 0; stateStore.values = []; }",
            "export function __beginRender() { stateStore.slot = 0; }",
            "export const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children });",
            "export const Fragment = Symbol.for('react.fragment');",
            "export const useState = (init) => {",
            "  const idx = stateStore.slot++;",
            "  if (!(idx in stateStore.values)) stateStore.values[idx] = typeof init === 'function' ? init() : init;",
            "  const setState = (next) => { stateStore.values[idx] = typeof next === 'function' ? next(stateStore.values[idx]) : next; };",
            "  return [stateStore.values[idx], setState];",
            "};",
            "export const useEffect = () => {};",
            "export const useLayoutEffect = () => {};",
            "export const useMemo = (fn) => fn();",
            "export const useCallback = (fn) => fn;",
            "export const useRef = (v) => ({ current: v });",
            "export const useId = () => 'test-id';",
            "export const useContext = () => null;",
            "export const createContext = () => ({ Provider: () => null });",
            "export const useSyncExternalStore = (_sub, snap) => snap();",
            "export const forwardRef = (fn) => fn;",
            "export const memo = (fn) => fn;",
            "export const jsx = (type, props) => ({ type, props: props ?? {}, children: props?.children !== undefined ? [props.children] : [] });",
            "export const jsxs = jsx;",
            "export default { createElement, Fragment, useState, useEffect, useMemo, useCallback, useRef };",
          ].join("\n"),
          loader: "js",
        }));
      },
    };
    const built = await esbuild({
      stdin: {
        contents: [
          'export { __beginRender, __resetHookState } from "react";',
          'export * from "./gateway-draft.ts";',
          'export { GATE_MESSAGES } from "./i18n.ts";',
          'export { ModelContextLengthField } from "./components/ProtocolEndpointsCard.tsx";',
        ].join("\n"),
        resolveDir,
        loader: "ts",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      jsx: "automatic",
      plugins: [reactStubPlugin],
    });
    return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
  })();
  return cachedBundlePromise;
}

function extractCssRulesByPrefix(css, prefixes) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const matched = [];
  const collect = (src) => {
    let pos = 0;
    while (pos < src.length) {
      const open = src.indexOf("{", pos);
      if (open < 0) break;
      const prelude = src.slice(pos, open).trim();
      let depth = 1;
      let j = open + 1;
      while (j < src.length && depth > 0) {
        if (src[j] === "{") depth += 1;
        else if (src[j] === "}") depth -= 1;
        j += 1;
      }
      const body = src.slice(open + 1, j - 1);
      if (prelude.startsWith("@")) {
        collect(body);
      } else if (prefixes.some((p) => prelude.includes(p))) {
        matched.push(`${prelude} { ${body} }`);
      }
      pos = j;
    }
  };
  collect(stripped);
  return matched.join("\n");
}

test("CONTEXT_LENGTH_PRESETS exposes required presets and parseContextLengthInput enforces strict separators", async () => {
  const { CONTEXT_LENGTH_PRESETS, parseContextLengthInput } = await loadUiTestBundle();

  assert.deepEqual(
    CONTEXT_LENGTH_PRESETS.map((p) => [p.label, p.value]),
    [
      ["128K", 128_000],
      ["200K", 200_000],
      ["256K", 256_000],
      ["512K", 512_000],
      ["1M", 1_000_000],
    ],
  );

  assert.deepEqual(parseContextLengthInput(""), { kind: "empty" });
  assert.deepEqual(parseContextLengthInput("   "), { kind: "empty" });

  assert.deepEqual(parseContextLengthInput("128000"), { kind: "valid", value: 128_000 });
  assert.deepEqual(parseContextLengthInput("1,048,576"), { kind: "valid", value: 1_048_576 });
  assert.deepEqual(parseContextLengthInput("256_000"), { kind: "valid", value: 256_000 });
  assert.deepEqual(parseContextLengthInput("256k"), { kind: "valid", value: 256_000 });
  assert.deepEqual(parseContextLengthInput("256 K"), { kind: "valid", value: 256_000 });
  assert.deepEqual(parseContextLengthInput("1M"), { kind: "valid", value: 1_000_000 });
  assert.deepEqual(parseContextLengthInput("1.5m"), { kind: "valid", value: 1_500_000 });
  assert.deepEqual(parseContextLengthInput("0.25M"), { kind: "valid", value: 250_000 });

  for (const invalid of [
    "0",
    "-128000",
    "0K",
    "0.0M",
    "128.5",
    "1.1234K",
    "1,,2",
    "1__2",
    "1,_2",
    ",1",
    "1,",
    "_1000",
    "1000_",
    "1,5M",
    "128 000",
    "abc",
    "128KB",
    "99999999999999999999",
  ]) {
    assert.deepEqual(parseContextLengthInput(invalid), { kind: "invalid" }, `expected invalid for ${invalid}`);
  }
});

test("ModelContextLengthField preserves confirmed value across partial/invalid edits and commits presets once", async () => {
  const { ModelContextLengthField, __beginRender, __resetHookState } = await loadUiTestBundle();

  function mount(initialValue) {
    __resetHookState();
    let currentValue = initialValue;
    const changes = [];
    const render = () => {
      __beginRender();
      const wrap = ModelContextLengthField({
        id: "ctx-0",
        name: "model-context-0",
        ariaLabel: "Context window tokens for gpt-5.4",
        value: currentValue,
        onChange: (next) => {
          changes.push(next);
          currentValue = next;
        },
      });
      const combo = wrap.children[0];
      return { wrap, combo };
    };
    return {
      render,
      get value() {
        return currentValue;
      },
      changes,
    };
  }

  // 1) Typing 1 -> 1. -> 1.5 from 1M must never overwrite confirmed 1M with 1 on blur
  const partialEdit = mount(1_000_000);
  let view = partialEdit.render();
  assert.equal(view.combo.props.value, "1000000");
  view.combo.props.onChange("1");
  view = partialEdit.render();
  assert.equal(partialEdit.value, 1_000_000);
  assert.equal(partialEdit.changes.length, 0);
  view.combo.props.onChange("1.");
  view = partialEdit.render();
  assert.equal(view.combo.props.ariaInvalid, true);
  view.combo.props.onChange("1.5");
  view = partialEdit.render();
  assert.equal(view.combo.props.ariaInvalid, true);
  view.wrap.props.onBlurCapture({ target: { value: "1.5" } });
  view = partialEdit.render();
  assert.equal(partialEdit.value, 1_000_000);
  assert.equal(partialEdit.changes.length, 0);
  assert.equal(view.combo.props.value, "1000000");
  assert.equal(view.combo.props.ariaInvalid, false);

  // 2) Clearing then typing invalid "abc" must revert to 1M instead of clearing parent value
  const clearThenInvalid = mount(1_000_000);
  view = clearThenInvalid.render();
  view.combo.props.onChange("");
  view = clearThenInvalid.render();
  assert.equal(clearThenInvalid.value, 1_000_000);
  view.combo.props.onChange("abc");
  view = clearThenInvalid.render();
  assert.equal(view.combo.props.ariaInvalid, true);
  view.wrap.props.onBlurCapture({ target: { value: "abc" } });
  view = clearThenInvalid.render();
  assert.equal(clearThenInvalid.value, 1_000_000);
  assert.equal(clearThenInvalid.changes.length, 0);
  assert.equal(view.combo.props.value, "1000000");

  // 3) Direct replacement with "0" reverts to confirmed value
  const zeroInput = mount(256_000);
  view = zeroInput.render();
  view.combo.props.onChange("0");
  view = zeroInput.render();
  assert.equal(view.combo.props.ariaInvalid, true);
  view.wrap.props.onBlurCapture({ target: { value: "0" } });
  view = zeroInput.render();
  assert.equal(zeroInput.value, 256_000);
  assert.equal(zeroInput.changes.length, 0);

  // 4) Valid shorthand "1.5M" commits once and clears draft so subsequent blur is a no-op
  const shorthand = mount(131_072);
  view = shorthand.render();
  view.combo.props.onChange("1.5M");
  view = shorthand.render();
  assert.equal(shorthand.changes.length, 0);
  view.combo.props.onCommit("1.5M");
  view = shorthand.render();
  assert.equal(shorthand.value, 1_500_000);
  assert.deepEqual(shorthand.changes, [1_500_000]);
  view.wrap.props.onBlurCapture({ target: { value: "1500000" } });
  assert.deepEqual(shorthand.changes, [1_500_000]);

  // 5) Explicit empty commit clears parent value to undefined
  const clearCommit = mount(1_000_000);
  view = clearCommit.render();
  view.combo.props.onChange("");
  view = clearCommit.render();
  view.wrap.props.onBlurCapture({ target: { value: "" } });
  view = clearCommit.render();
  assert.equal(clearCommit.value, undefined);
  assert.deepEqual(clearCommit.changes, [undefined]);
  assert.equal(view.combo.props.value, "");

  // 6) PaperCombobox preset selection fires onChange + onCommit synchronously -> parent updates only ONCE
  const presetPick = mount(1_000_000);
  view = presetPick.render();
  view.combo.props.onChange("512000");
  view.combo.props.onCommit("512000");
  view = presetPick.render();
  assert.equal(presetPick.value, 512_000);
  assert.deepEqual(presetPick.changes, [512_000]);
  // Re-picking the already confirmed preset produces zero redundant parent updates
  view.combo.props.onChange("512000");
  view.combo.props.onCommit("512000");
  assert.deepEqual(presetPick.changes, [512_000]);
});

test("editing model id or requestModel preserves contextLength & maxOutputTokens without phantom dirty state", async () => {
  const {
    buildGatewayPayload,
    canonicalModelRow,
    createDraftFromGateway,
    isGatewaySectionDirty,
    updateProtocolModelRowDraft,
  } = await loadUiTestBundle();

  const savedGateway = {
    id: "openai-demo",
    name: "OpenAI Demo",
    entryKind: "provider",
    protocol: "openai-chat",
    authMode: "api-key",
    upstreamUrl: "https://api.openai.com/v1",
    models: [
      { id: "gpt-5.4", requestModel: "gpt-5.4", contextLength: 1_000_000, maxOutputTokens: 32_768 },
      { id: "default-inherit", requestModel: "gpt-4o-mini" },
    ],
    endpoints: {
      "openai-chat": {
        enabled: true,
        upstreamUrl: "https://api.openai.com/v1",
        models: [
          { id: "gpt-5.4", requestModel: "gpt-5.4", contextLength: 1_000_000, maxOutputTokens: 32_768 },
          { id: "default-inherit", requestModel: "gpt-4o-mini" },
        ],
      },
      "anthropic-messages": {
        enabled: true,
        upstreamUrl: "https://api.anthropic.com",
        models: [
          { id: "claude-sonnet", requestModel: "claude-sonnet-4-6", contextLength: 200_000, maxOutputTokens: 16_384 },
        ],
      },
    },
    document: { specVersion: "1" },
  };

  const base = createDraftFromGateway(savedGateway);
  assert.equal(isGatewaySectionDirty("models", base, base), false);

  let draft = updateProtocolModelRowDraft(base, "openai-chat", 0, { id: "gpt-5.4-prod" });
  draft = updateProtocolModelRowDraft(draft, "openai-chat", 0, { requestModel: "gpt-5.4-2026" });
  assert.deepEqual(draft.models[0], {
    id: "gpt-5.4-prod",
    requestModel: "gpt-5.4-2026",
    contextLength: 1_000_000,
    maxOutputTokens: 32_768,
  });
  assert.deepEqual(draft.endpoints["openai-chat"].models[0], draft.models[0]);

  draft = updateProtocolModelRowDraft(draft, "anthropic-messages", 0, { id: "claude-main" });
  assert.deepEqual(draft.endpoints["anthropic-messages"].models[0], {
    id: "claude-main",
    requestModel: "claude-sonnet-4-6",
    contextLength: 200_000,
    maxOutputTokens: 16_384,
  });

  draft = updateProtocolModelRowDraft(draft, "openai-chat", 1, { contextLength: 256_000 });
  const payload = buildGatewayPayload(draft, savedGateway);
  assert.deepEqual(payload.document.models, [
    { id: "gpt-5.4-prod", requestModel: "gpt-5.4-2026", contextLength: 1_000_000, maxOutputTokens: 32_768 },
    { id: "default-inherit", requestModel: "gpt-4o-mini", contextLength: 256_000 },
  ]);

  const cleared = updateProtocolModelRowDraft(draft, "openai-chat", 1, { contextLength: undefined });
  const clearedPayload = buildGatewayPayload(cleared, savedGateway);
  assert.deepEqual(clearedPayload.document.models[1], {
    id: "default-inherit",
    requestModel: "gpt-4o-mini",
  });
  assert.equal("contextLength" in clearedPayload.document.models[1], false);

  let roundTrip = updateProtocolModelRowDraft(base, "openai-chat", 0, { contextLength: 512_000 });
  assert.equal(isGatewaySectionDirty("models", roundTrip, base), true);
  roundTrip = updateProtocolModelRowDraft(roundTrip, "openai-chat", 0, { contextLength: 1_000_000 });
  assert.equal(isGatewaySectionDirty("models", roundTrip, base), false);

  assert.deepEqual(
    canonicalModelRow({ id: "m", requestModel: "", contextLength: 0, maxOutputTokens: -1 }),
    { id: "m", requestModel: "" },
  );
});

test("model-row CSS rules and bilingual copy meet ui-polish-kit constraints without source-order dependence", async () => {
  const { GATE_MESSAGES } = await loadUiTestBundle();
  const keys = [
    "gate.models.colId",
    "gate.models.colReq",
    "gate.models.colCtx",
    "gate.models.colOut",
    "gate.models.reqPh",
    "gate.models.reqTitle",
    "gate.models.ctxPh",
    "gate.models.ctxAriaFor",
    "gate.models.ctxInvalidHint",
    "gate.models.ctxHint",
    "gate.models.maxOutPh",
    "gate.models.maxOutAriaFor",
  ];
  for (const key of keys) {
    const entry = GATE_MESSAGES[key];
    assert.ok(entry && entry["zh-CN"].trim(), `missing zh-CN for ${key}`);
    assert.ok(entry && entry.en.trim(), `missing en for ${key}`);
    assert.doesNotMatch(entry.en, /[\u4e00-\u9fff]/, `CJK leaked in en copy for ${key}`);
  }
  assert.ok(GATE_MESSAGES["gate.models.reqPh"].en.length <= 24, "English reqPh should stay compact on narrow rows");

  const cssPath = fileURLToPath(new URL("../ui/src/styles/gate-ux17.css", import.meta.url));
  const css = readFileSync(cssPath, "utf8");
  const modelRules = extractCssRulesByPrefix(css, [".gate-kv-list--models", ".gate-kv-row--model", ".gate-model-"]);
  assert.ok(modelRules.includes(".gate-model-head"), "expected model-row CSS rules in gate-ux17.css");
  assert.equal(/#[0-9a-f]{3,8}\b/i.test(modelRules), false, "model-row CSS must not hardcode hex colors");
  assert.equal(/transition\s*:\s*all\b/i.test(modelRules), false, "model-row CSS must not use transition: all");
});
