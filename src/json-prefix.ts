type Member = { start: number; value?: unknown };

function isSpace(char: string): boolean {
  return char === " " || char === "\t" || char === "\r" || char === "\n";
}

function skipSpace(text: string, start: number): number {
  while (isSpace(text[start])) start++;
  return start;
}

function stringEnd(text: string, start: number): number | undefined {
  for (let index = start + 1; index < text.length; index++) {
    if (text[index] === '"') return index + 1;
    if (text[index] === "\\") index++;
  }
}

function valueEnd(text: string, start: number): number | undefined {
  const closers: string[] = [];
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      const end = stringEnd(text, index);
      if (end === undefined || !closers.length) return end;
      index = end - 1;
    } else if (char === "{" || char === "[") {
      closers.push(char === "{" ? "}" : "]");
    } else if (char === "}" || char === "]") {
      if (!closers.length) return index;
      if (closers.pop() !== char) throw new SyntaxError("Unexpected JSON delimiter.");
      if (!closers.length) return index + 1;
    } else if (!closers.length && (char === "," || isSpace(char))) {
      return index;
    }
  }
}

// Read direct members only. A partial value keeps its offset so its object prefix can be read separately.
export function readJsonObjectPrefix(text: string, start = 0): { members: Map<string, Member>; complete: boolean } | undefined {
  let index = skipSpace(text, start);
  if (text[index++] !== "{") return;
  const members = new Map<string, Member>();
  try {
    while ((index = skipSpace(text, index)) < text.length) {
      if (text[index] === "}") return { members, complete: true };
      if (text[index] !== '"') return;
      const keyEnd = stringEnd(text, index);
      if (keyEnd === undefined) break;
      const colon = skipSpace(text, keyEnd);
      if (colon >= text.length) break;
      if (text[colon] !== ":") return;
      const key = JSON.parse(text.slice(index, keyEnd)) as string;
      const valueStart = skipSpace(text, colon + 1);
      const end = valueEnd(text, valueStart);
      if (end === undefined) {
        members.set(key, { start: valueStart });
        break;
      }
      const value: unknown = JSON.parse(text.slice(valueStart, end));
      members.set(key, { start: valueStart, value });
      index = skipSpace(text, end);
      if (index >= text.length) break;
      if (text[index] === "}") return { members, complete: true };
      if (text[index++] !== ",") return;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return;
  }
  return { members, complete: false };
}
