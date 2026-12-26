import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction, Socket } from "node:net";
import type { Readable } from "node:stream";
import { constants as zlibConstants, createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { openProxyConnection, ProxyAuthenticationError, ProxyConnectError, stripIpv6Brackets, type ResolvedProxyConfig } from "@hikoo-core/ai-tide-core/net";

export const CONNECT_TIMEOUT_MS = 14_800;
export const ERROR_SNIPPET_BYTE_LIMIT = 32 * 1024;

export interface UpstreamHttpResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  body: Readable;
  decompressed: boolean;
  destroy(): void;
}

export class UpstreamDispatchError extends Error {
  constructor(
    message: string,
    readonly stage: "connect" | "response",
    readonly timedOut: boolean,
    readonly abortedByClient: boolean,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "UpstreamDispatchError";
  }

  get code(): "PROXY_AUTH_FAILED" | undefined {
    return this.cause instanceof ProxyAuthenticationError ? "PROXY_AUTH_FAILED" : undefined;
  }
}

export interface DispatchUpstreamOptions {
  url: string;
  headers: Headers;
  body?: string;
  method?: "GET" | "POST";
  timeoutMs: number;
  connectTimeoutMs?: number;
  clientSignal?: AbortSignal;
  proxy?: ResolvedProxyConfig;
  lookup?: LookupFunction;
}

function incomingToHeaders(raw: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

function maybeDecompress(res: IncomingMessage): { body: Readable; decompressed: boolean } {
  const status = res.statusCode ?? 0;
  if (status === 204 || status === 304 || res.headers["content-length"] === "0") {
    return { body: res, decompressed: false };
  }
  const encoding = (res.headers["content-encoding"] ?? "").toLowerCase().trim();
  if (!encoding || encoding === "identity") return { body: res, decompressed: false };
  let decoder: Readable;
  if (encoding === "gzip" || encoding === "x-gzip") {
    decoder = res.pipe(createGunzip({ flush: zlibConstants.Z_SYNC_FLUSH }));
  } else if (encoding === "deflate") {
    decoder = res.pipe(createInflate({ flush: zlibConstants.Z_SYNC_FLUSH }));
  } else if (encoding === "br") {
    decoder = res.pipe(createBrotliDecompress({ flush: zlibConstants.BROTLI_OPERATION_FLUSH }));
  } else {
    return { body: res, decompressed: false };
  }
  res.on("error", (err) => decoder.destroy(err));
  decoder.on("close", () => {
    if (!res.destroyed) res.destroy();
  });
  return { body: decoder, decompressed: true };
}

/**
 * Waits for TCP/TLS/proxy connect before sending the request body so pre-body connect failures
 * (safe for failover) are physically separated from post-body failures (never retried on POST).
 */
export async function dispatchUpstreamRequest(options: DispatchUpstreamOptions): Promise<UpstreamHttpResponse> {
  const {
    url: rawUrl,
    headers,
    body,
    method = body === undefined ? "GET" : "POST",
    timeoutMs,
    connectTimeoutMs = CONNECT_TIMEOUT_MS,
    clientSignal,
    proxy,
    lookup,
  } = options;

  if (clientSignal?.aborted) {
    throw new UpstreamDispatchError("Client disconnected.", "connect", false, true);
  }

  const parsed = new URL(rawUrl);
  const isHttps = parsed.protocol === "https:";
  const headerRecord: Record<string, string> = {};
  for (const [name, value] of headers.entries()) headerRecord[name] = value;
  const payload = body === undefined ? undefined : Buffer.from(body, "utf8");
  if (payload !== undefined) headerRecord["content-length"] = String(payload.byteLength);

  const startedAt = Date.now();
  let tunnelSocket: Socket | undefined;
  let useAbsoluteUrl = false;
  if (proxy?.url) {
    try {
      const handshakeTimeout = Math.min(Math.max(1, connectTimeoutMs), Math.max(1, timeoutMs));
      const tunnel = await openProxyConnection(parsed, proxy, handshakeTimeout, clientSignal);
      tunnelSocket = tunnel.socket;
      if (clientSignal?.aborted) {
        tunnelSocket.destroy();
        throw new ProxyConnectError("Client disconnected.", false, true);
      }
      useAbsoluteUrl = tunnel.useAbsoluteUrl;
      if (tunnel.proxyAuthHeader) headerRecord["proxy-authorization"] = tunnel.proxyAuthHeader;
      headerRecord.host = parsed.host;
    } catch (error) {
      if (error instanceof ProxyConnectError) {
        throw new UpstreamDispatchError(error.message, "connect", error.timedOut, error.abortedByClient, error.cause);
      }
      throw new UpstreamDispatchError(
        error instanceof Error ? error.message : "Proxy connection failed.",
        "connect",
        false,
        false,
        error,
      );
    }
  }

  const remainingTimeoutMs = Math.max(1, timeoutMs - (Date.now() - startedAt));

  return new Promise<UpstreamHttpResponse>((resolve, reject) => {
    let settled = false;
    let bodySent = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let totalTimer: ReturnType<typeof setTimeout> | undefined;
    let responseStream: Readable | undefined;
    let rawResponse: IncomingMessage | undefined;

    const connectedSocket = tunnelSocket;
    const req = connectedSocket
      ? httpRequest({
          host: stripIpv6Brackets(parsed.hostname),
          port: parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80),
          path: useAbsoluteUrl ? parsed.href : parsed.pathname + parsed.search,
          method,
          headers: headerRecord,
          // Without an Agent, Node uses this already connected proxy socket.
          createConnection: () => connectedSocket,
        })
      : (isHttps ? httpsRequest : httpRequest)(parsed, {
          method,
          headers: headerRecord,
          agent: false,
          lookup,
        });

    const clearTimers = () => {
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = undefined; }
      if (totalTimer) { clearTimeout(totalTimer); totalTimer = undefined; }
    };
    const cleanupSignal = () => clientSignal?.removeEventListener("abort", onClientAbort);

    const fail = (message: string, timedOut: boolean, abortedByClient: boolean, cause?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimers();
      cleanupSignal();
      if (tunnelSocket && !tunnelSocket.destroyed) tunnelSocket.destroy();
      req.destroy();
      reject(new UpstreamDispatchError(message, bodySent ? "response" : "connect", timedOut, abortedByClient, cause));
    };

    const abortActive = (reason?: Error) => {
      clearTimers();
      cleanupSignal();
      if (responseStream && !responseStream.destroyed) responseStream.destroy(reason);
      if (rawResponse && !rawResponse.destroyed) rawResponse.destroy(reason);
      if (tunnelSocket && !tunnelSocket.destroyed) tunnelSocket.destroy(reason);
      if (!req.destroyed) req.destroy(reason);
    };

    const onClientAbort = () => {
      if (!settled) fail("Client disconnected.", false, true);
      else abortActive();
    };
    clientSignal?.addEventListener("abort", onClientAbort, { once: true });

    totalTimer = setTimeout(() => fail("Upstream request timed out.", true, false), remainingTimeoutMs);

    const sendBody = () => {
      if (settled || req.destroyed) return;
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = undefined; }
      bodySent = true;
      if (payload !== undefined) req.write(payload);
      req.end();
    };

    req.once("socket", (socket) => {
      if (settled || req.destroyed) return;
      if (tunnelSocket || (!isHttps && !socket.connecting)) {
        sendBody();
        return;
      }
      connectTimer = setTimeout(() => {
        fail("Upstream connection handshake timed out.", true, false);
      }, Math.min(Math.max(1, connectTimeoutMs), remainingTimeoutMs));
      socket.once(isHttps ? "secureConnect" : "connect", sendBody);
    });

    req.once("error", (error) => {
      if (!settled) fail(error.message || "Upstream connection failed.", false, false, error);
      else if (responseStream && !responseStream.destroyed) responseStream.destroy(error);
    });

    req.once("response", (res) => {
      clearTimers();
      if (settled) {
        res.destroy();
        return;
      }
      const status = res.statusCode ?? 0;
      if (useAbsoluteUrl && status === 407) {
        const error = new ProxyAuthenticationError();
        fail(error.message, false, false, error);
        res.destroy();
        return;
      }
      settled = true;
      rawResponse = res;
      const { body: decoded, decompressed } = maybeDecompress(res);
      responseStream = decoded;

      res.setTimeout(timeoutMs, () => abortActive(new UpstreamDispatchError(
        "Upstream response stream timed out.", "response", true, false,
      )));
      const finish = () => { res.setTimeout(0); cleanupSignal(); };
      decoded.once("end", finish);
      decoded.once("close", finish);
      decoded.once("error", finish);

      resolve({
        status,
        ok: status >= 200 && status < 300,
        headers: incomingToHeaders(res.headers),
        body: decoded,
        decompressed,
        destroy: () => abortActive(),
      });
    });
  });
}

export function blockRedirect(response: UpstreamHttpResponse): string | undefined {
  if (response.status < 300 || response.status >= 400) return;
  response.destroy();
  return `Upstream returned HTTP ${response.status}. Use the final upstream URL.`;
}

export function readBoundedBody(
  response: UpstreamHttpResponse,
  limit: number,
): Promise<{ buffer: Buffer; text: string; bytes: number; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  return new Promise((resolve, reject) => {
    const stream = response.body;
    const finish = () => {
      const buffer = Buffer.concat(chunks);
      resolve({ buffer, text: buffer.toString("utf8"), bytes: total, truncated });
    };
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    const onData = (raw: Buffer | string) => {
      const chunk = typeof raw === "string" ? Buffer.from(raw) : raw;
      if (total + chunk.byteLength >= limit) {
        chunks.push(chunk.subarray(0, limit - total));
        total = limit;
        truncated = true;
        cleanup();
        response.destroy();
        finish();
        return;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    };
    const onEnd = () => { cleanup(); finish(); };
    const onError = (err: Error) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); finish(); };
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
    stream.once("close", onClose);
  });
}

export interface ErrorPrefixRead {
  prefix: Buffer;
  text: string;
  truncated: boolean;
  rest?: Readable;
  interrupted?: boolean;
}

export function readErrorPrefix(
  response: UpstreamHttpResponse,
  limit = ERROR_SNIPPET_BYTE_LIMIT,
): Promise<ErrorPrefixRead> {
  const stream = response.body;
  const chunks: Buffer[] = [];
  let total = 0;
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: ErrorPrefixRead) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    const onData = (raw: Buffer | string) => {
      const chunk = typeof raw === "string" ? Buffer.from(raw) : raw;
      chunks.push(chunk);
      total += chunk.byteLength;
      if (total >= limit) {
        stream.pause();
        const prefix = Buffer.concat(chunks);
        done({ prefix, text: prefix.subarray(0, limit).toString("utf8"), truncated: true, rest: stream });
      }
    };
    const onEnd = () => {
      const prefix = Buffer.concat(chunks);
      done({ prefix, text: prefix.toString("utf8"), truncated: false });
    };
    const onClose = () => {
      const prefix = Buffer.concat(chunks);
      if (stream.readableEnded) {
        done({ prefix, text: prefix.toString("utf8"), truncated: false });
      } else {
        done({ prefix, text: prefix.toString("utf8"), truncated: false, interrupted: true });
      }
    };
    const onError = () => {
      const prefix = Buffer.concat(chunks);
      done({ prefix, text: prefix.toString("utf8"), truncated: false, interrupted: true });
    };
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
    stream.once("close", onClose);
  });
}
