const FIELD_LIMIT = 256;
const USAGE_LIMIT = 32 * 1024;

// Project the fields needed for accounting without retaining output or tool schemas.
export function scanResponsesFrame() {
  type State = "start" | "key" | "colon" | "value" | "delimiter" | "done" | "invalid";
  type Capture = "key" | "type" | "usage";
  let state: State = "start";
  let inResponse = false;
  let field: unknown, type: unknown, usage: unknown;
  let capture: Capture | undefined;
  let fragment: string | undefined;
  let quoted = false, escaped = false, primitive = false, depth = 0;

  function finishToken() {
    let value: unknown;
    if (fragment !== undefined) {
      try { value = JSON.parse(fragment); } catch { /* The captured field is unusable. */ }
    }
    if (capture === "key") {
      field = value;
      state = "colon";
    } else {
      if (capture === "type") type = value;
      if (capture === "usage") usage = value;
      state = "delimiter";
    }
    capture = undefined;
    fragment = undefined;
  }

  function closeObject() {
    state = inResponse ? "delimiter" : "done";
    inResponse = false;
  }

  function feed(text: string) {
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (quoted || depth > 0) {
        if (fragment !== undefined) {
          const limit = capture === "usage" ? USAGE_LIMIT : FIELD_LIMIT;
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
        if (!whitespace && char !== "," && char !== "}") continue;
        primitive = false;
        finishToken();
      }
      if (whitespace) continue;

      switch (state) {
        case "start": state = char === "{" ? "key" : "invalid"; break;
        case "key":
          if (char === "}") closeObject();
          else if (char === '"') { capture = "key"; fragment = char; quoted = true; }
          else state = "invalid";
          break;
        case "colon": state = char === ":" ? "value" : "invalid"; break;
        case "value":
          if (!inResponse && field === "response") {
            usage = undefined;
            if (char === "{") { inResponse = true; state = "key"; break; }
          }
          if (!inResponse && field === "type") {
            type = undefined;
            if (char === '"') capture = "type";
          }
          if (inResponse && field === "usage") {
            usage = undefined;
            if (char === "{") capture = "usage";
          }
          if (capture) fragment = char;
          if (char === '"') quoted = true;
          else if (char === "{" || char === "[") depth = 1;
          else if (/^[0-9tfn-]$/.test(char)) primitive = true;
          else state = "invalid";
          break;
        case "delimiter":
          if (char === "}") closeObject();
          else state = char === "," ? "key" : "invalid";
          break;
        case "done": state = "invalid"; break;
      }
      if (state === "invalid") return;
    }
  }

  return { feed, result: () => state === "done" ? { type, usage } : undefined };
}
