const FIELD_LIMIT = 256;
const USAGE_LIMIT = 32 * 1024;
const scalarFields = new Set(["type", "index", "finish_reason", "stop_reason", "status_code", "error"]);
const tokenFields = new Set(["text", "thinking", "partial_json", "content", "reasoning", "reasoning_content", "id", "name"]);

// Project accounting fields from oversized SSE events. Only descend into known containers.
// Unknown subtrees (including model output and tool schemas) cost a depth counter.
export function scanUsageFrame(choiceBudget: number) {
  type State = "start" | "key" | "colon" | "value" | "delimiter" | "done" | "invalid";
  type Row = Record<string, unknown>;
  type Frame = { name: string; row: Row; items?: Row[] };
  const root: Row = {};
  const stack: Frame[] = [];
  let frame: Frame = { name: "root", row: root };
  let state: State = "start";
  let field = "", fragment: string | undefined;
  let stringValue = false;
  let quoted = false, escaped = false, primitive = false, depth = 0;

  function finishToken() {
    let value: unknown;
    if (fragment !== undefined) {
      try { value = JSON.parse(fragment); } catch { /* The captured field is unusable. */ }
    }
    // Large strings only need a non-empty marker to detect a token or explicit error.
    if (stringValue && fragment === undefined && field !== "type") value = "…";
    stringValue = false;
    if (state === "key") {
      field = typeof value === "string" ? value : "";
      state = "colon";
    } else {
      if (field) frame.row[field] = value;
      state = "delimiter";
    }
    fragment = undefined;
  }

  function closeContainer() {
    if (!stack.length) { state = "done"; return; }
    frame = stack.pop()!;
    state = "delimiter";
  }

  function startValue(char: string) {
    const { name, row, items } = frame;
    if (items && char === "]") { closeContainer(); return; }
    if (items) field = "";
    if (char === "[" && name === "root" && field === "choices") {
      stack.push(frame);
      const choices: Row[] = [];
      row.choices = choices;
      frame = { name: field, row: {}, items: choices };
      return;
    }
    if (char === "{" && (items ||
        (name === "root" && ["response", "message", "base_resp", "delta", "content_block"].includes(field)) ||
        (name === "choices" && field === "delta"))) {
      const child: Row = {};
      if (items) {
        // Keep one extra row so an unexpectedly larger result cannot silently look complete.
        if (items.length <= choiceBudget) items.push(child);
      } else row[field] = child;
      stack.push(frame);
      frame = { name: items ? name : field, row: child };
      state = "key";
      return;
    }
    const usage = field === "usage" && (name === "root" || name === "response" || name === "message");
    const token = char === '"' && ((name === "delta" || name === "content_block") && tokenFields.has(field)
      || name === "root" && field === "delta");
    if (!usage && !token && !scalarFields.has(field)) field = "";
    if (field === "error" && (char === "{" || char === "[")) {
      row.error = true;
      field = "";
    }
    stringValue = char === '"';
    if (field) fragment = char;
    if (char === '"') quoted = true;
    else if (char === "{" || char === "[") depth = 1;
    else if (/^[0-9tfn-]$/.test(char)) primitive = true;
    else state = "invalid";
  }

  function feed(text: string) {
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (quoted || depth > 0) {
        if (fragment !== undefined) {
          const limit = state === "value" && field === "usage" ? USAGE_LIMIT : FIELD_LIMIT;
          fragment = fragment.length < limit ? fragment + char : undefined;
        }
        if (quoted) {
          if (escaped) escaped = false;
          else if (char === "\\") escaped = true;
          else if (char === '"') {
            quoted = false;
            if (depth === 0) finishToken();
          }
        } else if (char === '"') quoted = true;
        else if (char === "{" || char === "[") depth++;
        else if ((char === "}" || char === "]") && --depth === 0) finishToken();
        continue;
      }

      const whitespace = char === " " || char === "\t" || char === "\r" || char === "\n";
      if (primitive) {
        if (!whitespace && char !== "," && char !== "}" && char !== "]") {
          if (fragment !== undefined) fragment = fragment.length < FIELD_LIMIT ? fragment + char : undefined;
          continue;
        }
        primitive = false;
        finishToken();
      }
      if (whitespace) continue;

      switch (state) {
        case "start": state = char === "{" ? "key" : "invalid"; break;
        case "key":
          if (char === "}") closeContainer();
          else if (char === '"') { fragment = char; quoted = true; }
          else state = "invalid";
          break;
        case "colon": state = char === ":" ? "value" : "invalid"; break;
        case "value": startValue(char); break;
        case "delimiter":
          if (char === (frame.items ? "]" : "}")) closeContainer();
          else state = char === "," ? (frame.items ? "value" : "key") : "invalid";
          break;
        case "done": state = "invalid"; break;
      }
      if (state === "invalid") return;
    }
  }

  return { feed, result: () => state === "done" ? root : undefined };
}
