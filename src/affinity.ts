import { Transform } from "node:stream";

const AFFINITY_MAX_ENTRIES = 500;
const PEEK_BYTE_LIMIT = 32 * 1024;

/**
 * Scans a possibly-truncated JSON object snippet and extracts the value of a top-level string
 * property (depth === 1), regardless of field order or whether the tail of the JSON was cut off.
 */
export function extractTopLevelJsonStringField(text: string, fieldName: string): string | undefined {
  const len = text.length;
  let i = 0;
  while (i < len && /\s/.test(text[i])) i++;
  if (i >= len || text[i] !== "{") return undefined;

  let depth = 0;
  let expectingKey = false;
  let pendingKey: string | null = null;
  let expectingValue = false;

  const readString = (): string | undefined => {
    if (text[i] !== '"') return undefined;
    i++;
    let out = "";
    while (i < len) {
      const ch = text[i++];
      if (ch === '"') return out;
      if (ch === "\\") {
        if (i >= len) return undefined;
        const esc = text[i++];
        if (esc === "u") {
          if (i + 4 > len) return undefined;
          const code = Number.parseInt(text.slice(i, i + 4), 16);
          if (!Number.isFinite(code)) return undefined;
          out += String.fromCharCode(code);
          i += 4;
        } else {
          out += esc === "n" ? "\n" : esc === "r" ? "\r" : esc === "t" ? "\t" : esc;
        }
      } else {
        out += ch;
      }
    }
    return undefined;
  };

  while (i < len) {
    const ch = text[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '"') {
      const str = readString();
      if (str === undefined) return undefined;
      if (depth === 1 && expectingKey) {
        pendingKey = str;
        expectingKey = false;
      } else if (depth === 1 && expectingValue) {
        if (pendingKey === fieldName) return str;
        pendingKey = null;
        expectingValue = false;
      }
      continue;
    }
    if (ch === "{") {
      depth++;
      if (depth === 1) expectingKey = true;
      else if (depth === 2 && expectingValue) { pendingKey = null; expectingValue = false; }
      i++;
      continue;
    }
    if (ch === "}") {
      depth--;
      if (depth <= 0) return undefined;
      i++;
      continue;
    }
    if (ch === "[") {
      depth++;
      if (depth === 2 && expectingValue) { pendingKey = null; expectingValue = false; }
      i++;
      continue;
    }
    if (ch === "]") {
      depth--;
      if (depth <= 0) return undefined;
      i++;
      continue;
    }
    if (depth === 1 && ch === ":" && pendingKey !== null) {
      expectingValue = true;
      i++;
      continue;
    }
    if (depth === 1 && ch === ",") {
      pendingKey = null;
      expectingValue = false;
      expectingKey = true;
      i++;
      continue;
    }
    if (depth === 1 && expectingValue) {
      // Non-string primitive value (number / boolean / null) for pendingKey
      pendingKey = null;
      expectingValue = false;
    }
    i++;
  }
  return undefined;
}

function extractSseResponseId(rawData: string): string | undefined {
  const trimmed = rawData.trim();
  if (!trimmed || trimmed === "[DONE]") return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown; id?: unknown; response?: { id?: unknown } };
    if (typeof parsed?.response?.id === "string" && parsed.response.id.trim()) {
      return parsed.response.id.trim();
    }
    if (parsed?.type === "response.created" && typeof parsed?.id === "string" && parsed.id.trim()) {
      return parsed.id.trim();
    }
    return undefined;
  } catch {
    // Handle truncated >32 KiB SSE event lines: locate nested "response": { ... "id": "..." }.
    const marker = /"response"\s*:\s*\{/.exec(trimmed);
    if (marker) {
      const nestedStart = marker.index + marker[0].length - 1;
      const nestedId = extractTopLevelJsonStringField(trimmed.slice(nestedStart), "id");
      if (nestedId?.trim()) return nestedId.trim();
    }
    if (extractTopLevelJsonStringField(trimmed, "type") === "response.created") {
      const topId = extractTopLevelJsonStringField(trimmed, "id");
      if (topId?.trim()) return topId.trim();
    }
    return undefined;
  }
}

export function createResponsesAffinityPeek(contentType: string, onResponseId: (id: string) => void): Transform {
  const isSse = contentType.includes("text/event-stream");
  const isJson = contentType.includes("application/json");
  let done = !isSse && !isJson;
  let captured = 0;
  let truncated = false;
  const chunks: Buffer[] = [];
  let lineBuf = "";

  const trySseLine = (line: string) => {
    if (!line.startsWith("data:")) return;
    const id = extractSseResponseId(line.slice(5));
    if (id) {
      done = true;
      onResponseId(id);
    }
  };

  const tryJson = (text: string, allowParse: boolean) => {
    if (allowParse) {
      try {
        const parsed = JSON.parse(text) as { id?: unknown };
        if (typeof parsed?.id === "string" && parsed.id.trim()) {
          onResponseId(parsed.id.trim());
          return;
        }
      } catch { /* fall through to bounded top-level scanner */ }
    }
    const id = extractTopLevelJsonStringField(text, "id");
    if (id?.trim()) onResponseId(id.trim());
  };

  return new Transform({
    transform(chunk, _enc, cb) {
      if (!done) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const rem = PEEK_BYTE_LIMIT - captured;
        if (rem > 0) {
          const slice = buf.byteLength > rem ? buf.subarray(0, rem) : buf;
          if (buf.byteLength > rem) truncated = true;
          captured += slice.byteLength;
          if (isSse) {
            lineBuf += slice.toString("utf8");
            const lines = lineBuf.split(/\r?\n/);
            lineBuf = lines.pop() ?? "";
            for (const line of lines) {
              trySseLine(line);
              if (done) break;
            }
            if (!done && captured >= PEEK_BYTE_LIMIT) {
              trySseLine(lineBuf);
              lineBuf = "";
              done = true;
            }
          } else {
            chunks.push(slice);
            if (captured >= PEEK_BYTE_LIMIT) {
              tryJson(Buffer.concat(chunks).toString("utf8"), false);
              chunks.length = 0;
              done = true;
            }
          }
        } else {
          done = true;
        }
      }
      cb(null, chunk);
    },
    flush(cb) {
      if (!done) {
        if (isSse && lineBuf) trySseLine(lineBuf);
        else if (isJson && chunks.length) tryJson(Buffer.concat(chunks).toString("utf8"), !truncated);
        chunks.length = 0;
        lineBuf = "";
        done = true;
      }
      cb();
    },
  });
}

const BRIDGED_RESPONSE_SENTINEL = "\0bridged";

export class ResponseAffinityStore {
  private readonly entries = new Map<string, string>();

  get(groupId: string, previousResponseId: string): string | undefined {
    const value = this.entries.get(`${groupId}\0${previousResponseId}`);
    return value === BRIDGED_RESPONSE_SENTINEL ? undefined : value;
  }

  isBridged(groupId: string, previousResponseId: string): boolean {
    return this.entries.get(`${groupId}\0${previousResponseId}`) === BRIDGED_RESPONSE_SENTINEL;
  }

  markBridged(groupId: string, responseId: string): void {
    this.set(groupId, responseId, BRIDGED_RESPONSE_SENTINEL);
  }

  set(groupId: string, responseId: string, targetGatewayId: string): void {
    const key = `${groupId}\0${responseId}`;
    if (!this.entries.has(key) && this.entries.size >= AFFINITY_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, targetGatewayId);
  }

  clearGroup(groupId: string): void {
    const prefix = `${groupId}\0`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }
}
