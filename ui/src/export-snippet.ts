export type SnippetKind = "claude" | "codex" | "openai";

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildExportSnippet(kind: SnippetKind, baseUrl: string, apiKey: string, model: string): string {
  const key = apiKey || "<YOUR_EXPORT_API_KEY>";
  const m = model.trim() || "<MODEL_ID>";
  if (kind === "claude") {
    return [
      `export ANTHROPIC_BASE_URL=${shellQuote(baseUrl)}`,
      `export ANTHROPIC_AUTH_TOKEN=${shellQuote(key)}`,
      `export ANTHROPIC_MODEL=${shellQuote(m)}`,
      "claude",
    ].join("\n");
  }
  if (kind === "codex") {
    return [
      `export OPENAI_BASE_URL=${shellQuote(`${baseUrl}/v1`)}`,
      `export OPENAI_API_KEY=${shellQuote(key)}`,
      `codex -m ${shellQuote(m)}`,
    ].join("\n");
  }
  const body = JSON.stringify({ model: m, messages: [{ role: "user", content: "Hello" }] });
  return `curl ${shellQuote(`${baseUrl}/v1/chat/completions`)} \\\n  -H ${shellQuote(`Authorization: Bearer ${key}`)} \\\n  -H 'Content-Type: application/json' \\\n  -d ${shellQuote(body)}`;
}
