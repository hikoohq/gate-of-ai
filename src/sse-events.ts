import { StringDecoder } from "node:string_decoder";

// Stream data fragments so a usage observer can project large events without retaining a whole line.
export function createSseEvents(append: (text: string) => void, dispatch: (event: string) => void) {
  const decoder = new StringDecoder("utf8");
  let first = true, afterCR = false, skipSpace = false, hasData = false;
  let event = "", prefix = "";
  let field: "data" | "event" | "ignore" | undefined;

  function flush() {
    if (hasData) dispatch(event);
    hasData = false;
    event = "";
  }

  function segment(text: string, endLine: boolean) {
    if (!field) {
      const colon = text.indexOf(":");
      prefix += colon < 0 ? text : text.slice(0, colon);
      if (colon < 0 && !endLine && prefix.length <= 5) return;
      if (!prefix && colon < 0) flush();
      field = prefix === "data" || prefix === "event" ? prefix : "ignore";
      if (field === "data") {
        if (hasData) append("\n");
        hasData = true;
      } else if (field === "event") event = "";
      prefix = "";
      text = colon < 0 ? "" : text.slice(colon + 1);
      skipSpace = true;
    }
    if (skipSpace && text) {
      if (text.startsWith(" ")) text = text.slice(1);
      skipSpace = false;
    }
    if (field === "data" && text) append(text);
    if (field === "event") event = (event + text).slice(0, 256);
    if (endLine) field = undefined;
  }

  function feed(text: string) {
    if (!text) return;
    if (first) { first = false; text = text.replace(/^\uFEFF/, ""); }
    if (afterCR && text.startsWith("\n")) text = text.slice(1);
    afterCR = text.endsWith("\r");
    let start = 0;
    for (const match of text.matchAll(/\r\n|\r|\n/g)) {
      segment(text.slice(start, match.index), true);
      start = match.index + match[0].length;
    }
    if (start < text.length) segment(text.slice(start), false);
  }

  return {
    write(chunk: Buffer) { feed(decoder.write(chunk)); },
    end() {
      feed(decoder.end());
      if (field || prefix) segment("", true);
      flush();
    },
  };
}
