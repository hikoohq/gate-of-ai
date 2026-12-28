import type { GatewayProtocol } from "@hikoo-core/ai-law-contracts";
import type { ExportKeysViewMode } from "./export-keys-state.js";
import type { ProviderProtocolEndpoint } from "@hikoo-core/ai-scroll-spec";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { collectProviderCatalogModelsUi } from "@hikoo-core/ai-weaver-ui/react";
import type { ExportKeyProbeResult } from "../../src/contract.js";

function isZhLocale(): boolean {
  return i18n.get().toLowerCase().startsWith("zh");
}

export const EXPORT_KEY_PROBE_FINISHED_EVENT = "hikoo.gate-of-ai.exportKeys.probeFinished";

export type { ExportKeyProbeResult };

export interface ExportProbeUiState {
  status: "idle" | "listening" | "responding" | "completed" | "error";
  probeId: string | null;
  result: ExportKeyProbeResult | null;
}

export const INITIAL_EXPORT_PROBE_STATE: ExportProbeUiState = {
  status: "idle",
  probeId: null,
  result: null,
};

export function createExportProbeId(): string {
  return `probe-${crypto.randomUUID()}`;
}

export function beginExportProbeState(probeId: string): ExportProbeUiState {
  return { status: "listening", probeId, result: null };
}

export function applyExportProbeRpcResult(
  state: ExportProbeUiState,
  probeId: string,
  result: ExportKeyProbeResult,
): { next: ExportProbeUiState; finalized: boolean; responding: boolean } {
  if (state.probeId !== probeId || state.status === "completed") {
    return { next: state, finalized: false, responding: false };
  }
  if (result.phase === "responding" && !result.connected && !result.timedOut) {
    return {
      next: { status: "responding", probeId, result },
      finalized: false,
      responding: true,
    };
  }
  return {
    next: { status: "completed", probeId, result },
    finalized: true,
    responding: false,
  };
}

export function applyExportProbeFinishedEvent(
  state: ExportProbeUiState,
  payload: unknown,
): { next: ExportProbeUiState; finalized: boolean } {
  if (!payload || typeof payload !== "object") {
    return { next: state, finalized: false };
  }
  const event = payload as ExportKeyProbeResult;
  if (typeof event.probeId !== "string" || !event.probeId) {
    return { next: state, finalized: false };
  }
  if (state.probeId !== event.probeId || state.status === "idle" || state.status === "completed") {
    return { next: state, finalized: false };
  }
  return {
    next: { status: "completed", probeId: state.probeId, result: { ...event, phase: "completed" } },
    finalized: true,
  };
}

export function applyExportProbeRpcError(
  state: ExportProbeUiState,
  probeId: string,
): { next: ExportProbeUiState; errored: boolean } {
  if (state.probeId !== probeId || state.status === "completed") {
    return { next: state, errored: false };
  }
  return {
    next: { status: "error", probeId, result: null },
    errored: true,
  };
}

export type ExternalConfigClient = "workbuddy" | "workbuddy-ai" | "codebuddy";

export type ExternalConfigTier = "L2" | "L3" | "L1L4";

export type ExternalConfigL3Target = "qoder" | "trae-desktop";

export type ExternalConfigL3AdapterTargetId =
  | "qoder-cli"
  | "qoder-cn-cli"
  | "traework-desktop"
  | "traework-cn-desktop";

export interface ExternalConfigWizardStage {
  stage: string;
  status: "done" | "skipped" | "waiting-login" | "aborted" | "failed";
  detail?: string;
}

export interface ExternalConfigWizardResult {
  ok: boolean;
  saved: boolean;
  stage: string;
  stages: ExternalConfigWizardStage[];
  requiresLogin?: boolean;
  errorCode?: "LOGIN_REQUIRED" | "LOOPBACK_ABORT" | "UNSUPPORTED" | "DRIVER_UNAVAILABLE" | "FAILED";
  message?: string;
}

export interface SensitiveClipboardResult {
  ok: boolean;
  concealed: boolean;
  clearAfterMs: number;
}

export type ExternalConfigProtocol = "openai-chat" | "openai-responses";

export interface ExternalConfigPortConflict {
  port: number;
  otherClient: string;
  message?: string;
}

export interface ExternalConfigManagedEntry {
  id: string;
  name: string;
  protocol: ExternalConfigProtocol;
  url: string;
  keyId?: string;
  keySuffix?: string;
  maxInputTokens?: number;
}

export interface ExternalConfigPreviewEntry {
  id: string;
  name: string;
  vendor: "openai";
  api?: "openai-responses";
  url: string;
  apiKey?: string;
  apiKeyPreview?: string;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  supportsToolCall?: boolean;
  supportsImages?: boolean;
}

export interface ExternalConfigPreviewResult {
  path: string;
  exists: boolean;
  url: string;
  portReady: boolean;
  portWarning?: string;
  format?: "array" | "object";
  restartRequired?: boolean;
  portConflict?: ExternalConfigPortConflict;
  action: "create" | "update" | "conflict";
  entry: ExternalConfigPreviewEntry;
  managedEntries: ExternalConfigManagedEntry[];
}

export interface ExternalConfigWriteResult {
  path: string;
  modelId: string;
  protocol: ExternalConfigProtocol;
  url: string;
  format?: "array" | "object";
  restartRequired?: boolean;
  portConflict?: ExternalConfigPortConflict;
  action: "created" | "updated";
  managedEntries: ExternalConfigManagedEntry[];
}

export interface ExternalConfigRemoveResult {
  path: string;
  modelId: string;
  removed: boolean;
  managedEntries: ExternalConfigManagedEntry[];
}

export interface ExternalConfigListResult {
  path: string;
  format?: "array" | "object";
  restartRequired?: boolean;
  portConflict?: ExternalConfigPortConflict;
  managedEntries: ExternalConfigManagedEntry[];
}

export interface ExternalConfigClientMeta {
  id: ExternalConfigClient;
  label: string;
  shortHint: string;
  protocols: readonly ExternalConfigProtocol[];
  hotReload: boolean;
  formatWrittenNote: (path: string, restartRequired?: boolean) => string;
}

export const EXTERNAL_CONFIG_CLIENTS: readonly ExternalConfigClientMeta[] = [
  {
    id: "workbuddy",
    label: "WorkBuddy",
    shortHint: "国内版 · ~/.workbuddy/models.json（局部编辑 + 0600 原子写）",
    protocols: ["openai-chat", "openai-responses"],
    hotReload: false,
    formatWrittenNote: (path, restartRequired) =>
      isZhLocale()
        ? restartRequired
          ? `配置已原子写入 ${path}（权限 0600）。检测到 WorkBuddy 正在运行，请先保存当前对话后再安全重启客户端以稳定加载新模型（Hikoo 绝不静默强杀客户端）。`
          : `配置已原子写入 ${path}（权限 0600），已保留文件内其他自定义条目；启动 WorkBuddy 即可选用该模型。`
        : restartRequired
          ? `Atomically written to ${path} (mode 0600). WorkBuddy is running—save your conversation and restart it safely to load the new model (Hikoo never force-kills clients).`
          : `Atomically written to ${path} (mode 0600) while preserving custom entries. Launch WorkBuddy to use this model.`,
  },
  {
    id: "workbuddy-ai",
    label: "WorkBuddy AI",
    shortHint: "国际版 · ~/.workbuddy-ai/models.json（局部编辑 + 0600 原子写）",
    protocols: ["openai-chat", "openai-responses"],
    hotReload: false,
    formatWrittenNote: (path, restartRequired) =>
      isZhLocale()
        ? restartRequired
          ? `配置已原子写入 ${path}（权限 0600）。检测到 WorkBuddy AI 正在运行，请先保存当前对话后再安全重启客户端以稳定加载新模型（Hikoo 绝不静默强杀客户端）。`
          : `配置已原子写入 ${path}（权限 0600），已保留文件内其他自定义条目；启动 WorkBuddy AI 即可选用该模型。`
        : restartRequired
          ? `Atomically written to ${path} (mode 0600). WorkBuddy AI is running—save your conversation and restart it safely to load the new model (Hikoo never force-kills clients).`
          : `Atomically written to ${path} (mode 0600) while preserving custom entries. Launch WorkBuddy AI to use this model.`,
  },
  {
    id: "codebuddy",
    label: "CodeBuddy",
    shortHint: "无头 / TUI 自用 · $CODEBUDDY_CONFIG_DIR/models.json（仅 OpenAI Chat）",
    protocols: ["openai-chat"],
    hotReload: false,
    formatWrittenNote: (path) =>
      isZhLocale()
        ? `配置已原子写入 ${path}（权限 0600），适用于 CodeBuddy 无头 / TUI 模式直连；ACP 模式仍需厂商账号登录。`
        : `Atomically written to ${path} (mode 0600) for CodeBuddy headless / TUI direct mode; ACP mode still uses vendor sign-in.`,
  },
];

export function getExternalConfigClientHint(client: ExternalConfigClient): string {
  if (isZhLocale()) return getExternalConfigClientMeta(client).shortHint;
  if (client === "workbuddy") return "CN edition · ~/.workbuddy/models.json (partial edit + 0600 atomic write)";
  if (client === "workbuddy-ai") return "Global edition · ~/.workbuddy-ai/models.json (partial edit + 0600 atomic write)";
  return "Headless / TUI · $CODEBUDDY_CONFIG_DIR/models.json (OpenAI Chat only)";
}

export interface ExternalConfigL3Spec {
  id: ExternalConfigL3Target;
  label: string;
  badge: string;
  regions: string;
  targetOptions: ReadonlyArray<{ value: ExternalConfigL3AdapterTargetId; label: string }>;
  precheck: string;
  safetyNote: string;
  recommendation?: string;
  steps: readonly string[];
}

export const EXTERNAL_CONFIG_L3_SPECS: readonly ExternalConfigL3Spec[] = [
  {
    id: "qoder",
    label: "Qoder / Qoder CN",
    badge: "L3 · 实验向导",
    regions: "国内版（Qoder CN）与国际版（Qoder）",
    targetOptions: [
      { value: "qoder-cn-cli", label: "Qoder CN（国内版）" },
      { value: "qoder-cli", label: "Qoder（国际版）" },
    ],
    precheck: "先确认 Qoder CLI 已登录有效账号，且终端可交互进入 /model 配置页。",
    safetyNote: "回环安全中止保证：受控实验向导仅在确认目标 Base URL 为本机 127.0.0.1 回环后才允许通过受控通道填入 Key，且跨帧输出自动遮蔽密文。",
    steps: [
      "登录态预检与启动托管会话",
      "发送 /model 打开自定义模型管理",
      "选中新增或编辑自定义模型入口",
      "写入并校验 http://127.0.0.1:<port>/v1 回环地址",
      "仅在回环校验通过后通过受控后端通道填入导出 Key",
      "保存并读回确认模型条目落盘",
      "发起一次真实对话并触发 15s 连通探针验真",
    ],
  },
  {
    id: "trae-desktop",
    label: "TRAE / TRAE CN 桌面",
    badge: "L3 · 实验向导",
    regions: "国内版（TRAE CN）与国际版（TRAE）桌面端",
    targetOptions: [
      { value: "traework-cn-desktop", label: "TRAE CN（国内版桌面）" },
      { value: "traework-desktop", label: "TRAE（国际版桌面）" },
    ],
    precheck: "先确认桌面端已登录且已授予 macOS 辅助功能权限；操作期间请勿遮挡设置窗口。",
    safetyNote: "回环安全中止保证：桌面实验向导先筛除弹窗与面板并校验 Base URL 为本机 127.0.0.1 回环后才允许填入 Key。",
    recommendation: "如使用国内版且偏重命令行或自动化场景，推荐优先使用 L1 直配引擎 traecli（免桌面交互、即时生效）。",
    steps: [
      "检查桌面应用登录态与辅助功能权限",
      "唤起主窗口并打开模型设置（Cmd+,）",
      "定位自定义 OpenAI 兼容模型表单",
      "填入并核对 http://127.0.0.1:<port>/v1 回环地址",
      "填入目标模型 ID 与受控通道传递的导出 Key",
      "保存配置并检查桌面模型列表已出现目标项",
      "在桌面端发送首条测试消息并由 15s 连通探针验真",
    ],
  },
];

export const EXTERNAL_CONFIG_L1_ENGINES: readonly string[] = [
  "Claude Code",
  "Codex CLI",
  "OpenCode",
  "Kimi CLI",
  "Qwen Code",
  "MiniMax Code",
  "Grok CLI",
  "DeepSeek CLI (dsh)",
  "TRAE CN CLI (traecli)",
  "智谱 ZCode",
];

export const EXTERNAL_CONFIG_L4_BOUNDARIES: ReadonlyArray<{ engine: string; reason: string }> = [
  { engine: "Antigravity CLI", reason: "仅支持官方账号授权，暂未开放自定义 OpenAI/Anthropic 网关 Key 入口。" },
  { engine: "Antigravity Desktop", reason: "桌面端仅支持原生官方账号，暂不适用本地 HTTP 回环网关自动配置。" },
  { engine: "TRAE 国际版 CLI", reason: "官方命令行接入形态尚未完成实证，当前保守标记为未验证，避免误写配置。" },
];

export function getExternalConfigL1Engines(): readonly string[] {
  if (isZhLocale()) return EXTERNAL_CONFIG_L1_ENGINES;
  return EXTERNAL_CONFIG_L1_ENGINES.map((e) => (e === "智谱 ZCode" ? "Zhipu ZCode" : e));
}

export function getExternalConfigL4Boundaries(): ReadonlyArray<{ engine: string; reason: string }> {
  if (isZhLocale()) return EXTERNAL_CONFIG_L4_BOUNDARIES;
  return [
    {
      engine: "Antigravity CLI",
      reason: "Supports official account OAuth only; custom OpenAI/Anthropic gateway key configuration is not exposed.",
    },
    {
      engine: "Antigravity Desktop",
      reason: "Desktop app supports native official accounts only and does not support automated local loopback gateway setup.",
    },
    {
      engine: "TRAE Global CLI",
      reason: "Official CLI integration has not been verified yet; conservatively marked unverified to avoid unsafe writes.",
    },
  ];
}

export function getExternalConfigL3Specs(loopbackEndpoint?: string): readonly ExternalConfigL3Spec[] {
  const endpoint = loopbackEndpoint?.trim() || "http://127.0.0.1:<port>/v1";
  if (isZhLocale()) {
    return EXTERNAL_CONFIG_L3_SPECS.map((spec) => ({
      ...spec,
      steps: spec.steps.map((step) => step.replace("http://127.0.0.1:<port>/v1", endpoint)),
    }));
  }
  return [
    {
      id: "qoder",
      label: "Qoder / Qoder CN",
      badge: "L3 · Experimental Wizard",
      regions: "CN (Qoder CN) & Global (Qoder)",
      targetOptions: [
        { value: "qoder-cn-cli", label: "Qoder CN (China)" },
        { value: "qoder-cli", label: "Qoder (Global)" },
      ],
      precheck: "Ensure Qoder CLI is signed into an active account and can open the interactive /model view.",
      safetyNote: "Loopback safety guarantee: the wizard verifies Base URL points to 127.0.0.1 before delivering the export key via controlled backend channel with redacted output.",
      steps: [
        "Verify sign-in state and launch managed session",
        "Send /model to open custom model management",
        "Select Add or Edit custom model entry",
        `Enter and verify loopback endpoint ${endpoint}`,
        "Deliver export key via controlled backend channel only after loopback passes",
        "Save and read back the persisted model entry",
        "Send one test message and verify via the 15s loopback probe",
      ],
    },
    {
      id: "trae-desktop",
      label: "TRAE / TRAE CN Desktop",
      badge: "L3 · Experimental Wizard",
      regions: "CN (TRAE CN) & Global (TRAE) Desktop",
      targetOptions: [
        { value: "traework-cn-desktop", label: "TRAE CN (China Desktop)" },
        { value: "traework-desktop", label: "TRAE (Global Desktop)" },
      ],
      precheck: "Ensure the desktop app is signed in and macOS Accessibility permission is granted; keep the Settings window unobstructed.",
      safetyNote: "Loopback safety guarantee: the desktop wizard dismisses overlays and verifies Base URL targets 127.0.0.1 before entering the export key.",
      recommendation: "For China edition CLI or automation workflows, prefer L1 auto-configured traecli (no desktop automation needed, instant).",
      steps: [
        "Verify desktop sign-in and Accessibility permission",
        "Focus the main window and open Model Settings (Cmd+,)",
        "Locate the custom OpenAI-compatible model form",
        `Enter and verify loopback endpoint ${endpoint}`,
        "Enter the target Model ID and controlled export key",
        "Save settings and confirm the model appears in the desktop list",
        "Send a test message in the desktop app and verify with the 15s probe",
      ],
    },
  ];
}

export function isExternalConfigTargetSaved(
  managedEntries: readonly ExternalConfigManagedEntry[],
  target: {
    modelId: string;
    protocol: ExternalConfigProtocol;
    url?: string;
    keyId?: string;
    keySuffix?: string;
    maxInputTokens?: number;
  },
): boolean {
  const trimmedModel = target.modelId.trim();
  if (!trimmedModel) return false;
  return managedEntries.some(
    (entry) =>
      entry.id === trimmedModel &&
      entry.protocol === target.protocol &&
      (!target.url || entry.url === target.url) &&
      (!target.keyId || entry.keyId === target.keyId) &&
      (!target.keySuffix || entry.keySuffix === target.keySuffix) &&
      (target.maxInputTokens === undefined || entry.maxInputTokens === target.maxInputTokens),
  );
}

export function buildExternalConfigL3ScopeKey(scope: {
  targetId: ExternalConfigL3AdapterTargetId;
  keyId: string;
  keySuffix?: string;
  modelId: string;
  protocol: GatewayProtocol;
  loopbackEndpoint: string;
}): string {
  return [
    scope.targetId,
    scope.keyId,
    scope.keySuffix ?? "",
    scope.modelId.trim(),
    scope.protocol,
    scope.loopbackEndpoint.trim(),
  ].join("|");
}

export function formatClientDisplayName(clientId: string): string {
  const zh = isZhLocale();
  if (clientId === "workbuddy") return zh ? "WorkBuddy（国内版）" : "WorkBuddy (CN)";
  if (clientId === "workbuddy-ai") return zh ? "WorkBuddy AI（国际版）" : "WorkBuddy AI (Global)";
  if (clientId === "codebuddy") return "CodeBuddy";
  return clientId;
}

export function formatPortConflictNotice(conflict: ExternalConfigPortConflict): { title: string; text: string } {
  const otherLabel = formatClientDisplayName(conflict.otherClient);
  if (isZhLocale()) {
    return {
      title: `检测到 ${otherLabel} 正在运行（端口 ${conflict.port} 风险）`,
      text: `WorkBuddy 国内版与国际版共享本地回调端口 127.0.0.1:${conflict.port}。请先安全退出 ${otherLabel} 后再启动当前客户端，避免端口冲突导致模型列表未刷新。`,
    };
  }
  return {
    title: `${otherLabel} is running (port ${conflict.port} conflict risk)`,
    text: `WorkBuddy CN and Global editions share callback port 127.0.0.1:${conflict.port}. Quit ${otherLabel} safely before starting this client so its model list refreshes cleanly.`,
  };
}

export function formatLoopbackEndpointForProtocol(baseUrl: string, groupProtocol: GatewayProtocol): string {
  const normalized = baseUrl.replace(/\/+$/, "");
  if (groupProtocol === "anthropic-messages") return normalized;
  return `${normalized}/v1`;
}

export interface ProbeStatusPresentation {
  tone: "ok" | "working" | "waiting" | "error" | "idle";
  badgeText: string;
  detailText: string;
}

export function formatProbeResultPresentation(
  result: ExportKeyProbeResult,
  options?: { configSaved?: boolean },
): ProbeStatusPresentation {
  const zh = isZhLocale();
  if (result.phase === "responding" && !result.connected && !result.timedOut) {
    const parts = [
      result.path || (result.protocol === "openai-responses" ? "/v1/responses" : result.protocol === "anthropic-messages" ? "/v1/messages" : undefined),
      result.model,
    ].filter(Boolean);
    const suffix = parts.length > 0 ? (zh ? `（${parts.join(" · ")}）` : ` (${parts.join(" · ")})`) : "";
    return {
      tone: "working",
      badgeText: zh ? `已收到请求 · 响应中${suffix}` : `Request Received · Responding${suffix}`,
      detailText: zh
        ? `已检测到匹配当前导出 Key 与目标模型的真实回环请求${suffix}，正在等待上游响应完成；长回答不会触发 15 秒首请求超时。`
        : `Observed a matching loopback request${suffix} and stopped the 15s first-request timer. Waiting for the response to finish.`,
    };
  }
  if (result.connected) {
    const parts = [
      result.path || (result.protocol === "openai-responses" ? "/v1/responses" : "/v1/chat/completions"),
      result.model,
      result.status !== undefined ? `HTTP ${result.status}` : undefined,
    ].filter(Boolean);
    return {
      tone: "ok",
      badgeText: zh ? `已连通（${parts.join(" · ")}）` : `Connected (${parts.join(" · ")})`,
      detailText: zh
        ? `已通过本机回环实测收到该导出 Key 针对目标模型的真实请求（${parts.join(" · ")}），链路验证通过。`
        : `Observed a real loopback request matching this export key and model (${parts.join(" · ")}). Connectivity verified.`,
    };
  }
  if (result.timedOut) {
    const saved = options?.configSaved === true;
    return {
      tone: "waiting",
      badgeText: zh ? "15s 内未检测到请求" : "No request detected in 15s",
      detailText: zh
        ? saved
          ? "配置已保存，但 15 秒监听窗口内尚未收到外部工具针对当前模型发往网关的真实请求。请在外部工具中选中刚写入的模型并发送一句测试消息后点击重试探针。"
          : "15 秒监听窗口内尚未收到外部工具针对当前模型发往网关的真实请求。请先在外部工具中完成配置并选中该模型发送一句测试消息后重试探针。"
        : saved
          ? "Configuration is saved, but no matching loopback request arrived within 15 seconds. Select the saved model in your external tool, send a test message, and retry the probe."
          : "No matching loopback request arrived within 15 seconds. Complete setup in your external tool, select the target model, send a test message, and retry.",
    };
  }
  const interruptedAfter2xx = result.status !== undefined && result.status >= 200 && result.status < 300;
  if (interruptedAfter2xx) {
    return {
      tone: "error",
      badgeText: zh ? "响应中断 · 校验未成功" : "Response Interrupted · Incomplete",
      detailText:
        result.message ||
        (zh
          ? `已收到匹配请求（HTTP ${result.status}），但响应在完成前中断或密钥失效，本次连通校验未成功，请重试探针。`
          : `Received a matching request (HTTP ${result.status}), but the response was interrupted or invalidated before completion. Connectivity verification did not succeed; please retry.`),
    };
  }
  switch (result.errorKind) {
    case "auth":
      return {
        tone: "error",
        badgeText: zh ? "鉴权不匹配" : "Auth Mismatch",
        detailText:
          result.message ||
          (zh
            ? "已收到回环请求，但导出 Key 鉴权未通过；请确认外部工具中填写的是当前启用中的导出 Key。"
            : "Received a loopback request, but export key authentication failed. Verify the external tool uses an enabled export key."),
      };
    case "path":
      return {
        tone: "error",
        badgeText: zh ? "请求路径不匹配" : "Path Mismatch",
        detailText:
          result.message ||
          (zh
            ? "已收到回环请求，但路径与当前模型组协议不一致（例如多了重复的 /v1 或 Anthropic 客户端误带 /v1）。"
            : "Received a loopback request on an unexpected path (e.g., duplicate /v1 or trailing /v1 on an Anthropic client)."),
      };
    case "model":
      return {
        tone: "error",
        badgeText: zh ? "模型 ID 未命中" : "Model ID Not Found",
        detailText:
          result.message ||
          (zh
            ? "已收到回环请求，但外部工具发送的模型 ID 未在当前模型组暴露；请核对目标模型 ID。"
            : "Received a loopback request, but the model ID sent by the external tool is not exposed by this group."),
      };
    case "rate_limited":
      return {
        tone: "waiting",
        badgeText: zh ? "链路已通 · 上游限流 (429)" : "Connected · Upstream Rate Limited (429)",
        detailText:
          result.message ||
          (zh
            ? "导出 Key 已成功命中网关，但上游当前返回 429 限流；稍后或切至备用路线即可恢复。"
            : "Export key reached Gateway, but the upstream provider returned HTTP 429. Wait briefly or rely on backup routes."),
      };
    case "upstream":
      return {
        tone: "waiting",
        badgeText: zh
          ? result.status ? `链路已通 · 上游返回 ${result.status}` : "链路已通 · 上游异常"
          : result.status ? `Connected · Upstream HTTP ${result.status}` : "Connected · Upstream Error",
        detailText:
          result.message ||
          (zh
            ? "导出 Key 已成功到达网关，但上游模型通道返回错误；请在供应商页检查上游连通性。"
            : "Export key reached Gateway, but the upstream provider returned an error. Check upstream health in Providers."),
      };
    default:
      return {
        tone: "error",
        badgeText: zh ? "连通校验异常" : "Probe Verification Failed",
        detailText:
          result.message ||
          (zh
            ? "探针监听期间收到异常响应，但外部配置仍已保存；请核对协议与模型 ID 后重试。"
            : "Unexpected response observed during probing. Verify protocol and model ID, then retry."),
      };
  }
}

export function getExternalConfigClientMeta(client: ExternalConfigClient): ExternalConfigClientMeta {
  return EXTERNAL_CONFIG_CLIENTS.find((c) => c.id === client) ?? EXTERNAL_CONFIG_CLIENTS[0];
}

export function defaultProtocolForClientAndGroup(
  client: ExternalConfigClient,
  groupProtocol?: GatewayProtocol,
): ExternalConfigProtocol {
  const meta = getExternalConfigClientMeta(client);
  if (
    (groupProtocol === "openai-chat" || groupProtocol === "openai-responses") &&
    meta.protocols.includes(groupProtocol)
  ) {
    return groupProtocol;
  }
  return meta.protocols[0];
}

export function collectGroupModelIds(
  group: {
    entryKind?: string;
    protocol?: GatewayProtocol;
    defaultModel?: string;
    models?: ReadonlyArray<{ id: string }>;
    endpoints?: Partial<Record<GatewayProtocol, ProviderProtocolEndpoint>>;
    virtualModels?: ReadonlyArray<{
      id: string;
      exposed?: boolean;
      routes?: ReadonlyArray<{ gatewayId: string; model?: string; enabled?: boolean }>;
    }>;
    routes?: ReadonlyArray<{ gatewayId: string; model?: string; enabled?: boolean }>;
  },
  allGateways: ReadonlyArray<{
    id: string;
    entryKind?: string;
    protocol?: GatewayProtocol;
    defaultModel?: string;
    models?: ReadonlyArray<{ id: string }>;
    endpoints?: Partial<Record<GatewayProtocol, ProviderProtocolEndpoint>>;
  }> = [],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw?: string) => {
    const id = raw?.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };

  const pushProviderModels = (target: {
    entryKind?: string;
    protocol?: GatewayProtocol;
    defaultModel?: string;
    models?: ReadonlyArray<{ id: string }>;
    endpoints?: Partial<Record<GatewayProtocol, ProviderProtocolEndpoint>>;
  }): number => {
    const models = collectProviderCatalogModelsUi(target);
    for (const m of models) push(m.id);
    return models.length;
  };

  // Provider default single-route model group projection
  if (group.entryKind && group.entryKind !== "group") {
    pushProviderModels(group);
    return out;
  }

  const byId = new Map(allGateways.map((g) => [g.id, g]));
  const isProviderTarget = (gatewayId: string): boolean => {
    const target = byId.get(gatewayId);
    return Boolean(target && target.entryKind !== "group" && target.entryKind !== "external");
  };

  if (group.virtualModels?.length) {
    for (const vm of group.virtualModels) {
      if (vm.exposed === false) continue;
      const hasRoutableProvider = (vm.routes ?? []).some(
        (route) => route.enabled !== false && isProviderTarget(route.gatewayId),
      );
      if (!hasRoutableProvider) continue;
      push(vm.id);
    }
    return out;
  }

  let hasDefaultProvider = false;
  for (const route of group.routes ?? []) {
    if (route.enabled === false) continue;
    const target = byId.get(route.gatewayId);
    if (!target || target.entryKind === "group" || target.entryKind === "external") continue;
    if (route.model) {
      hasDefaultProvider = true;
      push(route.model);
    } else {
      const count = pushProviderModels(target);
      if (count === 0) hasDefaultProvider = true;
    }
  }
  if (hasDefaultProvider) push(group.defaultModel);
  return out;
}

export function resolveExportDefaultModel(
  defaultModel: string | undefined,
  availableModels: readonly string[],
): string | undefined {
  const trimmed = defaultModel?.trim();
  if (trimmed && availableModels.includes(trimmed)) return trimmed;
  return availableModels[0];
}

export interface ExternalConfigGuardInput {
  client: ExternalConfigClient;
  groupProtocol?: GatewayProtocol;
  protocol: ExternalConfigProtocol;
  modelId: string;
  keyId: string;
  keysViewMode?: ExportKeysViewMode;
  preview: ExternalConfigPreviewResult | null;
  previewLoading: boolean;
  previewError: string;
}

export interface ExternalConfigGuardResult {
  canWrite: boolean;
  blockerTone: "warn" | "error" | null;
  blockerTitle?: string;
  blockerText?: string;
  needsPortJump?: boolean;
}

export function resolveExternalConfigGuard(input: ExternalConfigGuardInput): ExternalConfigGuardResult {
  const meta = getExternalConfigClientMeta(input.client);
  const zh = isZhLocale();

  if (!meta.protocols.includes(input.protocol)) {
    return {
      canWrite: false,
      blockerTone: "warn",
      blockerTitle: zh ? `${meta.label} 不支持该协议` : `${meta.label} does not support this protocol`,
      blockerText: zh
        ? `${meta.label} 外部配置仅支持 OpenAI Chat（/v1/chat/completions）。`
        : `${meta.label} external config only supports OpenAI Chat (/v1/chat/completions).`,
    };
  }

  if (!input.keyId.trim()) {
    if (input.keysViewMode === "loading") {
      return {
        canWrite: false,
        blockerTone: "warn",
        blockerTitle: zh ? "正在读取导出 Key 列表" : "Loading export keys",
        blockerText: zh
          ? "请等待当前模型组的导出 Key 列表读取完成后再继续配置。"
          : "Wait for this model group's export keys to finish loading before continuing.",
      };
    }
    if (input.keysViewMode === "load-error") {
      return {
        canWrite: false,
        blockerTone: "error",
        blockerTitle: zh ? "导出 Key 列表读取失败" : "Failed to load export keys",
        blockerText: zh
          ? "请先点击刷新重新读取导出 Key 列表，读取成功后再选择或创建 Key。"
          : "Refresh and reload the export keys list first before selecting or creating a key.",
      };
    }
    return {
      canWrite: false,
      blockerTone: "warn",
      blockerTitle: zh ? "请先选择启用中的导出 Key" : "Select an active export key first",
      blockerText: zh
        ? "请先在上方选择一个已启用的持久化导出 Key，或直接点击一键生成默认接入 Key。"
        : "Choose an enabled persistent export key above, or click Create Default Key.",
    };
  }

  if (!input.modelId.trim()) {
    return {
      canWrite: false,
      blockerTone: "warn",
      blockerTitle: zh ? "请输入目标模型 ID" : "Enter a target Model ID",
      blockerText: zh
        ? "外部工具会把模型 ID 原样发给网关，请填写当前模型组已暴露的真实模型 ID。"
        : "The external tool sends the Model ID verbatim to Gateway. Enter an exposed Model ID from this group.",
    };
  }

  if (input.previewError) {
    return {
      canWrite: false,
      blockerTone: "error",
      blockerTitle: zh ? "预览校验未通过" : "Preview check failed",
      blockerText: input.previewError,
    };
  }

  if (input.previewLoading || !input.preview) {
    return { canWrite: false, blockerTone: null };
  }

  if (!input.preview.portReady) {
    return {
      canWrite: false,
      blockerTone: "warn",
      blockerTitle: zh ? "本地网关端口未就绪" : "Local gateway port is not ready",
      blockerText:
        (zh && input.preview.portWarning) ||
        (zh
          ? "网关当前未在稳定固定端口监听（或发生了端口冲突回落），为防外部工具误把导出 Key 发给其他本地进程，已暂停写入。"
          : "Gateway is not listening on a stable fixed port (or fell back due to a port conflict). Writing is paused to prevent sending export keys to another local process."),
      needsPortJump: true,
    };
  }

  if (input.preview.action === "conflict") {
    return {
      canWrite: false,
      blockerTone: "error",
      blockerTitle: zh ? "检测到同名用户自定义条目" : "Existing user-defined entry conflict",
      blockerText: zh
        ? `目标文件中已存在非 Hikoo 管理的「${input.modelId.trim()}」配置；为保护你已有的自定义条目，拒绝覆盖。请更换模型 ID 或先在目标工具中改名。`
        : `A non-Hikoo entry named "${input.modelId.trim()}" already exists in the target file. Writing is blocked to protect your custom entry—pick another Model ID or rename it first.`,
    };
  }

  return { canWrite: true, blockerTone: null };
}

const FULL_EXPORT_TOKEN_RE = /sk-hikoo-g-[a-f0-9]{24}-[a-f0-9]{64}/gi;

export function redactExportTokenText(value: string): string {
  return value.replace(FULL_EXPORT_TOKEN_RE, (match) => `sk-hikoo-g-…${match.slice(-12)}`);
}

export function formatExternalConfigPreviewJson(
  entry: ExternalConfigPreviewEntry,
  maskedKeyHint?: string,
): string {
  const rawKey = entry.apiKeyPreview ?? entry.apiKey ?? "";
  const placeholder = isZhLocale() ? "<所选导出 Key>" : "<selected-export-key>";
  const keyPreview =
    maskedKeyHint && (!rawKey || rawKey === "••••••••") ? maskedKeyHint : rawKey || placeholder;
  const safeObj: Record<string, unknown> = {
    id: entry.id,
    name: entry.name,
    vendor: entry.vendor,
    ...(entry.api ? { api: entry.api } : {}),
    url: entry.url,
    apiKey: redactExportTokenText(keyPreview),
    ...(entry.maxInputTokens !== undefined ? { maxInputTokens: entry.maxInputTokens } : {}),
    ...(entry.maxOutputTokens !== undefined ? { maxOutputTokens: entry.maxOutputTokens } : {}),
    ...(entry.supportsToolCall !== undefined ? { supportsToolCall: entry.supportsToolCall } : {}),
    ...(entry.supportsImages !== undefined ? { supportsImages: entry.supportsImages } : {}),
  };
  return JSON.stringify(safeObj, null, 2);
}
