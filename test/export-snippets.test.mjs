import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { buildExportSnippet, shellQuote } from "../ui/src/export-snippet.ts";

const adversarialModels = [
  'Review "Blue"',
  "Team's $HOME $(echo pwn) `uname` \"v2\" \\ path",
  "gpt-5.4 standard",
];

function evalShellData(script) {
  return execFileSync("/bin/sh", ["-eu", "-c", script], { encoding: "utf8" });
}

// Windows has no /bin/sh to evaluate the generated POSIX shell scripts.
test("buildExportSnippet serializes JSON safely and shell-quotes all CLI arguments for adversarial model names", {
  skip: process.platform === "win32",
}, () => {
  const baseUrl = "http://127.0.0.1:18321";
  const apiKey = "sk-hikoo-g-0123456789abcdef01234567-secret";

  for (const model of adversarialModels) {
    const openai = buildExportSnippet("openai", baseUrl, apiKey, model);
    const parsedArgs = evalShellData(`curl() { for a in "$@"; do printf '%s\\0' "$a"; done; }\n${openai}`).split("\0");
    const dIdx = parsedArgs.indexOf("-d");
    assert.ok(dIdx > 0, "expected -d flag");
    const body = JSON.parse(parsedArgs[dIdx + 1]);
    assert.equal(body.model, model);
    assert.deepEqual(body.messages, [{ role: "user", content: "Hello" }]);
    assert.equal(parsedArgs[0], `${baseUrl}/v1/chat/completions`);

    const claude = buildExportSnippet("claude", baseUrl, apiKey, model);
    const claudeOut = evalShellData(`claude() { printf '%s\\0%s\\0%s' "$ANTHROPIC_BASE_URL" "$ANTHROPIC_AUTH_TOKEN" "$ANTHROPIC_MODEL"; }\n${claude}`).split("\0");
    assert.deepEqual(claudeOut, [baseUrl, apiKey, model]);

    const codex = buildExportSnippet("codex", baseUrl, apiKey, model);
    const codexOut = evalShellData(`codex() { printf '%s\\0%s\\0%s\\0%s' "$OPENAI_BASE_URL" "$OPENAI_API_KEY" "$1" "$2"; }\n${codex}`).split("\0");
    assert.deepEqual(codexOut, [`${baseUrl}/v1`, apiKey, "-m", model]);
  }
});

test("shellQuote escapes an embedded single quote", () => {
  assert.equal(shellQuote("a'b"), `'a'\\''b'`);
});
