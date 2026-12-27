import { object, string, type JsonObject } from "./protocol-content.js";

interface ToolContext {
  thoughtSignature?: string;
  reasoningContent?: string;
}

export type ReadToolContext = (id: string) => ToolContext | undefined;
export type CaptureToolContext = (id: string, context: ToolContext) => void;

export function thoughtSignature(call: JsonObject) {
  return string(object(object(call.extra_content)?.google)?.thought_signature);
}

// Owned by one gateway instance. Private upstream fields never enter the public transcript.
export class ToolHistory {
  private readonly entries = new Map<string, ToolContext | undefined>();

  forAttempt(scope: string, session: string | string[] | undefined, provider: string, destination: string, model?: string) {
    const prefix = JSON.stringify([scope, session, provider, destination, model]) + "\0";
    const pending: [string, ToolContext][] = [];
    const read: ReadToolContext = id => this.entries.get(prefix + id);
    const capture: CaptureToolContext = (id, context) => { pending.push([id, context]); };
    // An error or disconnect can follow a tool delta. Publish only after successful relay.
    const commit = () => {
      for (const [id, context] of pending) {
        const key = prefix + id;
        // Reused IDs cannot identify a round. Keep ambiguity subject to the same FIFO bound.
        this.entries.set(key, this.entries.has(key) ? undefined : context);
        if (this.entries.size > 500) this.entries.delete(this.entries.keys().next().value!);
      }
    };
    return { read, capture, commit };
  }
}
