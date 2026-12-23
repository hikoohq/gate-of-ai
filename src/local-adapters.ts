import { randomUUID } from "node:crypto";
import { promises as dns } from "node:dns";
import { constants, type Dirent } from "node:fs";
import { access, chmod, lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { join } from "node:path";
import { domainToASCII } from "node:url";
import { alreadyExists, classifyQuotaState, failedPrecondition, invalidArgument, isVortexError, notFound } from "@hikoo-core/ai-law-contracts";
import { GATEWAY_PROTOCOL_ORDER, isPublicDownloadHost, rejectSecretFields, type ProviderGateway } from "@hikoo-core/ai-scroll-spec";
import { isPathWithin, parseWithSchema, renameWithRetry, SerialQueue, hikooIdSchema, z } from "@hikoo-core/ai-tide-core";
import { FORBIDDEN_PLAN_HEADERS, FORBIDDEN_TRANSPORT_HEADERS, HEADER_TOKEN, sanitizeAdapterPlan } from "./adapter-http.js";
import { anthropicBase, BaseProviderAdapter, stripSlash, type AdapterGateway, type AdapterHttpResponse, type AdapterRequestPlan } from "./provider-adapters/base.js";
import { parseAnthropicModels, parseOpenAiStyleModels } from "./provider-adapters/catalog-parse.js";
import { BUILTIN_BY_ID, BUILTIN_EGRESS_PRESETS } from "./provider-adapters/index.js";
import type { LocalAdapterDocument, LocalAdapterIssue, LocalAdapterQuotaQueryConfig, ProviderAdapterInfo } from "./contract.js";
import { quotaNumber } from "./quota-headers.js";
import type { QuotaValues } from "./quota-parsers.js";

const MAX_FILE_BYTES = 64 * 1024;
const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const EXTRA_SECRET_FIELDS = new Set(["managementkey", "management_key", "management-key", "authorization", "x-api-key"]);
const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const BUILTIN_EGRESS_IDS = new Set(BUILTIN_EGRESS_PRESETS.map(({ categoryId }) => categoryId));
const reservedId = (id: string) => BUILTIN_BY_ID.has(id) || BUILTIN_EGRESS_IDS.has(id);

const singleLine = (max: number) => z.string().max(max).refine(value => !CONTROL.test(value), "Expected a single line without control characters.");
const label = (max: number) => singleLine(max).transform(value => value.trim()).pipe(z.string().min(1));
const protocolSchema = z.enum(GATEWAY_PROTOCOL_ORDER);
const headerName = z.string().regex(HEADER_TOKEN);

function httpUrl(raw: string): URL | undefined {
  if (raw.includes("\\") || CONTROL.test(raw) || !/^https?:\/\//i.test(raw) || !URL.canParse(raw)) return;
  const url = new URL(raw);
  if (!url.username && !url.password) return url;
}

const upstreamUrl = z.string().transform((raw, ctx) => {
  const url = httpUrl(raw);
  if (url && !/[?#]/.test(raw)) return url.href.replace(/\/+$/, "");
  ctx.addIssue({ code: "custom", message: "Expected an HTTP(S) URL without credentials, query or fragment." });
  return z.NEVER;
});
const protocolUrl = upstreamUrl.optional();
const protocolUrls = z.strictObject({
  "openai-chat": protocolUrl, "openai-responses": protocolUrl, "anthropic-messages": protocolUrl,
});

function relativePath(path: string): boolean {
  return path.startsWith("/") && !path.startsWith("//") && !/[\\#]/.test(path) && !CONTROL.test(path)
    && !path.split("?", 1)[0].split("/").some(segment => segment.replace(/%2e/gi, ".") === "..");
}

const clashFakeIps = new BlockList();
clashFakeIps.addSubnet("198.18.0.0", 15, "ipv4");
const isFakeIp = (host: string) => isIP(host) === 4 && clashFakeIps.check(host, "ipv4");

function absoluteQuotaUrl(endpoint: string): URL | undefined {
  const url = httpUrl(endpoint);
  if (url?.protocol === "https:" && !endpoint.includes("#") && isPublicDownloadHost(url.hostname) && !isFakeIp(url.hostname)) return url;
}

// Extend the shared public-host guard for special-use IP ranges and IPv6 transition prefixes.
const specialQuotaAddresses = new BlockList();
for (const [address, prefix] of [["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["240.0.0.0", 4]] as const) {
  specialQuotaAddresses.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  specialQuotaAddresses.addSubnet(address, prefix, "ipv6");
}

async function resolvePublicQuotaLookup(url: string): Promise<LookupFunction> {
  const endpoint = absoluteQuotaUrl(url);
  if (!endpoint) throw invalidArgument("The quota endpoint must resolve only to public addresses.");
  const host = endpoint.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  let addresses;
  try { addresses = family ? [{ address: host, family }] : await dns.lookup(host, { all: true }); }
  catch { throw invalidArgument("The quota endpoint hostname could not be resolved."); }
  if (!addresses.length || addresses.some(({ address, family }) => !isPublicDownloadHost(address) || (
    family === 4 ? specialQuotaAddresses.check(address, "ipv4")
      : family !== 6 || !/^[23]/i.test(address) || specialQuotaAddresses.check(address, "ipv6")
  ))) {
    throw invalidArgument("The quota endpoint must resolve only to public addresses.");
  }
  const pinned = addresses[0];
  return (_host, options, callback) => options.all ? callback(null, [pinned]) : callback(null, pinned.address, pinned.family);
}

const quotaPath = z.string().regex(/^[A-Za-z0-9_$-]{1,64}(?:\.[A-Za-z0-9_$-]{1,64}){0,7}$/)
  .refine(value => !value.split(".").some(segment => UNSAFE_PATH_SEGMENTS.has(segment.toLowerCase())), "Unsafe quota path segment.");

function normalizeEgressDomain(raw: string): string | undefined {
  if (CONTROL.test(raw)) return;
  const domain = raw.trim().toLowerCase().replace(/\.$/, "");
  const ip = domain.replace(/^\[([^\]]+)\]$/, "$1");
  if (isIP(ip)) return ip;
  const wildcard = domain.startsWith("*.");
  const host = wildcard ? domain.slice(2) : domain;
  if (/[:/\\@?#\s]/.test(host)) return;
  const ascii = domainToASCII(host);
  if (!ascii || ascii.length > 253 || !ascii.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) return;
  if (!wildcard) return ascii;
  if (ascii.includes(".") && !isIP(ascii)) return "*." + ascii;
}

const egressDomain = z.string().transform((raw, ctx) => {
  const domain = normalizeEgressDomain(raw);
  if (domain) return domain;
  ctx.addIssue({ code: "custom", message: "Expected a host name, subdomain wildcard or IP address." });
  return z.NEVER;
});

const localAdapterSchema = z.strictObject({
  specVersion: z.literal("1"),
  id: hikooIdSchema,
  name: label(80),
  description: label(240).optional(),
  supportedProtocols: z.array(protocolSchema).min(1).max(GATEWAY_PROTOCOL_ORDER.length).transform(protocols => [...new Set(protocols)]),
  defaultUpstreamUrl: upstreamUrl.optional(),
  protocolUpstreamUrls: protocolUrls.optional(),
  regionalEndpoints: z.array(z.strictObject({
    id: hikooIdSchema, label: label(60), upstreamUrl, protocolUpstreamUrls: protocolUrls.optional(),
  })).max(12).refine(regions => new Set(regions.map(({ id }) => id)).size === regions.length, "Regional IDs must be unique.").optional(),
  defaultAuthMode: z.enum(["api-key", "none"]).optional(),
  defaultAuthHeader: headerName.max(64)
    .refine(value => !FORBIDDEN_TRANSPORT_HEADERS.has(value.toLowerCase()), "Forbidden authentication header.").optional(),
  defaultAuthPrefix: singleLine(64).optional(),
  sharedAuthHeader: z.boolean().optional(),
  defaultHeaders: z.record(headerName, singleLine(512)).optional(),
  models: z.strictObject({
    enabled: z.boolean(),
    path: z.string().max(256).refine(value => !value.includes("?") && relativePath(value), "Expected a relative model list path.").optional(),
    style: z.enum(["openai", "anthropic"]).optional(),
  }).optional(),
  quotaMode: z.enum(["balance-api", "rate-limit-headers", "manual-only"]).optional(),
  consoleUrl: z.string().max(512).refine(value => httpUrl(value)?.protocol === "https:", "Expected an HTTPS console URL without credentials.").optional(),
  quotaQuery: z.strictObject({
    endpoint: z.string().max(512).refine(value => relativePath(value) || absoluteQuotaUrl(value) !== undefined,
      "Expected a same-origin path or public HTTPS quota endpoint."),
    method: z.enum(["GET", "POST"]).default("GET"),
    remainingPath: quotaPath,
    limitPath: quotaPath.optional(),
    unit: z.enum(["usd", "cny", "credits", "requests", "tokens", "percent"]),
  }).optional(),
  egressDomains: z.array(egressDomain).max(64).transform(domains => [...new Set(domains)]).optional(),
}).superRefine((doc, ctx) => {
  const protocols = new Set<string>(doc.supportedProtocols);
  const usesUnsupportedProtocol = (urls: typeof doc.protocolUpstreamUrls) => Object.keys(urls ?? {}).some(protocol => !protocols.has(protocol));
  if (usesUnsupportedProtocol(doc.protocolUpstreamUrls)) {
    ctx.addIssue({ code: "custom", path: ["protocolUpstreamUrls"], message: "URLs must use supported protocols." });
  }
  doc.regionalEndpoints?.forEach((region, i) => {
    if (usesUnsupportedProtocol(region.protocolUpstreamUrls)) {
      ctx.addIssue({ code: "custom", path: ["regionalEndpoints", i, "protocolUpstreamUrls"], message: "URLs must use supported protocols." });
    }
  });
  const headers = Object.keys(doc.defaultHeaders ?? {}).map(name => name.toLowerCase());
  if (headers.length > 24 || new Set(headers).size !== headers.length || headers.some(
    name => FORBIDDEN_PLAN_HEADERS.has(name) || name === "cookie" || name === doc.defaultAuthHeader?.toLowerCase(),
  )) {
    ctx.addIssue({ code: "custom", path: ["defaultHeaders"], message: "Use at most 24 distinct, non-credential headers." });
  }
  if (doc.quotaQuery && doc.quotaMode !== "balance-api") {
    ctx.addIssue({ code: "custom", path: ["quotaQuery"], message: "Quota queries require balance-api mode." });
  }
});

function rejectUnsafeFields(raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  for (const [key, value] of Object.entries(raw)) {
    if (key === "__proto__") throw invalidArgument("Unsafe local adapter field.");
    if (EXTRA_SECRET_FIELDS.has(key.toLowerCase())) throw invalidArgument("Local provider adapters cannot contain credentials.");
    rejectUnsafeFields(value);
  }
}

function parseDocument(raw: unknown, id?: string): LocalAdapterDocument {
  rejectSecretFields(raw, "local provider adapter");
  rejectUnsafeFields(raw);
  const input = id !== undefined && raw && typeof raw === "object" && !Array.isArray(raw) && !Object.hasOwn(raw, "id")
    ? { ...raw, id } : raw;
  return parseWithSchema(localAdapterSchema, input, "Invalid local provider adapter");
}

function quotaAt(root: unknown, path: string): number | undefined {
  let value = root;
  for (const segment of path.split(".")) {
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, segment)) return;
    value = (value as Record<string, unknown>)[segment];
  }
  return quotaNumber(value);
}

function parseQuota(body: string, { remainingPath, limitPath, unit }: LocalAdapterQuotaQueryConfig): QuotaValues {
  let root: unknown;
  try { root = JSON.parse(body); }
  catch { return { state: "unknown", errorKind: "parse" }; }
  const remaining = quotaAt(root, remainingPath);
  if (remaining === undefined) return { state: "unknown", errorKind: "parse" };
  const limit = limitPath === undefined ? undefined : quotaAt(root, limitPath);
  const lowBalanceThreshold = unit === "usd" ? 1 : unit === "cny" ? 5 : unit === "percent" && limit === undefined ? 15 : undefined;
  return { state: classifyQuotaState({ remaining, limit, lowBalanceThreshold }), remaining: Math.max(0, remaining), unit,
    ...(limit !== undefined ? { limit } : {}) };
}

class LocalDeclarativeAdapter extends BaseProviderAdapter {
  constructor(readonly document: LocalAdapterDocument) {
    const { specVersion: _version, models, quotaQuery, egressDomains, ...metadata } = document;
    const enabledProtocols = metadata.supportedProtocols.filter(protocol => metadata.protocolUpstreamUrls?.[protocol] !== undefined);
    const info: ProviderAdapterInfo = {
      ...metadata,
      source: "local",
      ...(enabledProtocols.length > 1 ? { defaultEnabledProtocols: enabledProtocols } : {}),
      capabilities: { listModels: models?.enabled !== false, queryQuota: quotaQuery !== undefined, classifyError: true },
      ...(egressDomains?.length ? { egress: { categoryId: document.id, label: document.name, domains: [...egressDomains] } } : {}),
    };
    super(info);
    if (quotaQuery) {
      if (!relativePath(quotaQuery.endpoint)) this.resolveQuotaLookup = resolvePublicQuotaLookup;
      this.planQuotaQuery = async (gateway: ProviderGateway) => {
        const { endpoint, method } = quotaQuery;
        const origin = new URL(gateway.upstreamUrl).origin;
        const relative = relativePath(endpoint);
        const url = relative ? new URL(endpoint, origin) : absoluteQuotaUrl(endpoint);
        if (!url) throw invalidArgument("Invalid local adapter quota endpoint.");
        return sanitizeAdapterPlan(gateway, { url: url.href, method, includeAuth: url.origin === origin }, relative);
      };
      this.parseQuota = async (_gateway, { body }) => parseQuota(body, quotaQuery);
    }
  }

  private usesAnthropicModels(gateway: AdapterGateway): boolean {
    const style = this.document.models?.style;
    return style !== undefined ? style === "anthropic" : gateway.protocol === "anthropic-messages";
  }

  override async planListModels(gateway: ProviderGateway, cursor?: string): Promise<AdapterRequestPlan> {
    if (!this.info.capabilities.listModels) throw invalidArgument("This local adapter does not list upstream models.");
    const modelPath = this.document.models?.path ?? "/models";
    const anthropic = this.usesAnthropicModels(gateway);
    const base = stripSlash(gateway.upstreamUrl);
    const url = new URL((anthropic && modelPath === "/models" ? anthropicBase(base) : base) + modelPath);
    if (anthropic && cursor) url.searchParams.set("after_id", cursor);
    return sanitizeAdapterPlan(gateway, { url: url.href, method: "GET" }, true);
  }

  override async parseModels(gateway: AdapterGateway, { body }: AdapterHttpResponse) {
    return this.usesAnthropicModels(gateway) ? parseAnthropicModels(body) : parseOpenAiStyleModels(body);
  }
}

const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;

async function lstatIfPresent(path: string) {
  try { return await lstat(path); }
  catch (error) { if (errno(error) !== "ENOENT") throw error; }
}

async function readAdapterFile(path: string): Promise<string | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) return;
    // Bound the read even if the file grows after stat().
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length <= MAX_FILE_BYTES) return buffer.toString("utf8", 0, length);
  } finally {
    await file.close();
  }
}

export class LocalAdapterStore {
  private readonly dir: string;
  private readonly queue = new SerialQueue();
  private adapters = new Map<string, LocalDeclarativeAdapter>();
  private issues: LocalAdapterIssue[] = [];

  constructor(private readonly home: string) {
    this.dir = join(home, "provider-adapters");
  }

  get(id: string): LocalDeclarativeAdapter | undefined { return this.adapters.get(id); }

  list(): LocalDeclarativeAdapter[] {
    return [...this.adapters.keys()].sort().map(id => this.adapters.get(id)!);
  }

  listIssues(): LocalAdapterIssue[] { return [...this.issues]; }

  load(): Promise<void> { return this.reload(); }

  reload(): Promise<void> {
    return this.queue.run(async () => {
      const adapters = new Map<string, LocalDeclarativeAdapter>();
      const issues: LocalAdapterIssue[] = [];
      let entries: Dirent[] | undefined;
      try {
        if (await this.safeDirectory()) entries = await readdir(this.dir, { withFileTypes: true });
      } catch (error) {
        const unsafe = isVortexError(error) && error.code === "FAILED_PRECONDITION";
        issues.push({ id: "", file: "provider-adapters", path: this.dir, code: unsafe ? "UNSAFE_FILE" : "READ_FAILED",
          message: unsafe ? error.message : "Could not read the local adapter directory." });
      }
      if (entries) {
        for (const entry of entries) {
          const file = entry.name;
          if (file.startsWith(".") || !file.endsWith(".json")) continue;
          const id = hikooIdSchema.safeParse(file.slice(0, -5)).data ?? "";
          const path = join(this.dir, file);
          const issue = (code: LocalAdapterIssue["code"], message: string) => issues.push({ id, file, path, code, message });
          if (!entry.isFile()) {
            issue("UNSAFE_FILE", "Expected a regular adapter file without links.");
            continue;
          }
          if (!id) {
            issue("INVALID_SCHEMA", "Invalid local adapter file name.");
            continue;
          }
          let data: string | undefined;
          try { data = await readAdapterFile(this.path(id)); }
          catch (error) {
            if (errno(error) === "ELOOP" || errno(error) === "EMLINK") issue("UNSAFE_FILE", "Adapter file is a symbolic link.");
            else issue("READ_FAILED", "Could not read adapter file.");
            continue;
          }
          if (data === undefined) {
            issue("UNSAFE_FILE", "Expected a regular adapter file without links, up to 64 KiB.");
            continue;
          }
          let raw: unknown;
          try { raw = JSON.parse(data); }
          catch { issue("INVALID_JSON", "Invalid adapter JSON."); continue; }
          let document: LocalAdapterDocument;
          try { document = parseDocument(raw); }
          catch { issue("INVALID_SCHEMA", "Invalid local adapter document."); continue; }
          if (id !== document.id) {
            issue("ID_MISMATCH", "Adapter ID must match its file name.");
          } else if (reservedId(id)) {
            issue("BUILTIN_CONFLICT", "Adapter ID is reserved by a built-in adapter or egress preset.");
          } else {
            adapters.set(id, new LocalDeclarativeAdapter(document));
          }
        }
      }
      this.adapters = adapters;
      this.issues = issues;
    });
  }

  save(id: string, raw: unknown, create?: boolean): Promise<LocalDeclarativeAdapter> {
    return this.queue.run(async () => {
      const target = this.path(id);
      if (reservedId(id)) throw alreadyExists("Adapter ID is reserved by a built-in adapter or egress preset.");
      const hasDirectory = await this.safeDirectory();
      const exists = hasDirectory && await this.exists(target);
      if (create === true && exists) throw alreadyExists("Local adapter already exists.");
      if (create === false && !exists) throw notFound("Local adapter does not exist.");
      const document = parseDocument(raw, id);
      if (document.id !== id) throw invalidArgument("Adapter ID must match its file name.");
      const data = JSON.stringify(document, null, 2) + "\n";
      if (Buffer.byteLength(data) > MAX_FILE_BYTES) throw invalidArgument("Local adapter file cannot exceed 64 KiB.");
      const adapter = new LocalDeclarativeAdapter(document);
      if (!hasDirectory) await this.safeDirectory(true);
      const temp = join(this.dir, `.${randomUUID()}.tmp`);
      const file = await open(temp, "wx", 0o600);
      try {
        try {
          await file.writeFile(data);
          await file.chmod(0o600);
        } finally {
          await file.close();
        }
        await renameWithRetry(temp, target);
      } finally {
        await rm(temp, { force: true });
      }
      this.adapters.set(id, adapter);
      this.clearIssue(id);
      return adapter;
    });
  }

  delete(id: string): Promise<void> {
    return this.queue.run(async () => {
      const target = this.path(id);
      if (!await this.safeDirectory() || !await this.exists(target)) throw notFound("Local adapter does not exist.");
      await rm(target);
      this.adapters.delete(id);
      this.clearIssue(id);
    });
  }

  private path(id: string): string {
    if (!hikooIdSchema.safeParse(id).success) throw invalidArgument("Invalid local adapter ID.");
    const target = join(this.dir, `${id}.json`);
    if (!isPathWithin(this.dir, target)) throw invalidArgument("Invalid local adapter path.");
    return target;
  }

  private async safeDirectory(create = false): Promise<boolean> {
    const current = await lstatIfPresent(this.dir);
    if (!current && !create) return false;
    if (!current) await mkdir(this.dir, { recursive: true, mode: 0o700 });
    if (!(current ?? await lstat(this.dir)).isDirectory() || !isPathWithin(await realpath(this.home), await realpath(this.dir))) {
      throw failedPrecondition("The local adapter directory must be a real directory inside Hikoo home.");
    }
    if (!current) await chmod(this.dir, 0o700);
    await access(this.dir, constants.R_OK | constants.X_OK);
    return true;
  }

  private async exists(target: string): Promise<boolean> {
    const stat = await lstatIfPresent(target);
    if (stat && !stat.isFile()) throw failedPrecondition("The local adapter path must be a regular file.");
    return stat !== undefined;
  }

  private clearIssue(id: string): void { this.issues = this.issues.filter(issue => issue.id !== id); }
}
