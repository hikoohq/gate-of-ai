import { StringDecoder } from "node:string_decoder";
import type { UpstreamHttpResponse } from "./transport.js";

const MAX_EVENT_LENGTH = 64 * 1024 * 1024;

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parseEvent(data: string, name?: string) {
  try {
    const body = asObject(JSON.parse(data));
    return body && { type: body.type ?? name, response: asObject(body.response) };
  } catch { return undefined; }
}

async function* subscriptionEvents(upstream: UpstreamHttpResponse) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let data = "";
  let name: string | undefined;
  const readLine = (raw: string) => {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("data:")) data += line.slice(5).replace(/^ /, "") + "\n";
    else if (line.startsWith("event:")) name = line.slice(6).trim();
    else if (!line) {
      const event = data && parseEvent(data, name);
      data = "";
      name = undefined;
      return event || undefined;
    }
  };

  try {
    for await (const chunk of upstream.body) {
      const lines = (pending + decoder.write(chunk)).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const event = readLine(line);
        if (event) yield event;
        if (data.length > MAX_EVENT_LENGTH) return;
      }
      if (pending.length + data.length > MAX_EVENT_LENGTH) return;
    }
    const last = readLine(pending + decoder.end()) ?? readLine("");
    if (last) yield last;
  } finally {
    upstream.destroy();
  }
}

const failed = (type: unknown) => type === "response.failed" || type === "error";
const eventStream = (upstream: UpstreamHttpResponse) => upstream.headers.get("content-type")?.toLowerCase().includes("text/event-stream");

export async function collectSubscriptionResponse(upstream: UpstreamHttpResponse) {
  if (!eventStream(upstream)) {
    upstream.destroy();
    return;
  }
  for await (const event of subscriptionEvents(upstream)) {
    if (failed(event.type)) return;
    if (event.type === "response.completed" || event.type === "response.incomplete") return event.response;
  }
}

export async function probeSubscriptionResponse(upstream: UpstreamHttpResponse): Promise<boolean> {
  if (upstream.status !== 200 || !eventStream(upstream)) {
    upstream.destroy();
    return false;
  }
  for await (const event of subscriptionEvents(upstream)) return !failed(event.type);
  return false;
}
