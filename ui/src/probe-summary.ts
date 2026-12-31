import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import type { GatewayTestResult } from "../../src/contract.js";
import { gt } from "./i18n.js";

const PROTO_SHORT: Readonly<Record<string, string>> = {
  "openai-chat": "Chat",
  "openai-responses": "Responses",
  "anthropic-messages": "Messages",
  gemini: "Gemini",
};

export type GatewayTestResultView = GatewayTestResult & {
  testedIngressProtocol?: GatewayProtocol;
};

const RAW_CODE_RE = /\b(?:GATEWAY_|UPSTREAM_|PROXY_|ERR_)[A-Z0-9_]+\b|upstreamUrl|Upstream returned HTTP|Unable to complete the upstream/i;

export function formatProbeFailureSummary(input: {
  errorCode?: string;
  httpStatus?: number;
  error?: string;
  authRejected?: boolean;
}): { badge: string; message: string } {
  const { errorCode, httpStatus, error, authRejected } = input;
  const zh = gt("gate.diag.fail") === "失败";
  const raw = error?.trim() ?? "";
  const hasCleanZh = zh && /[\u4e00-\u9fff]/.test(raw) && !RAW_CODE_RE.test(raw);

  const isAuthFailure =
    httpStatus === 401 ||
    httpStatus === 403 ||
    authRejected === true ||
    errorCode === "GATEWAY_AUTH_ERROR" ||
    errorCode === "GATEWAY_AUTH_FAILED" ||
    errorCode === "UPSTREAM_AUTH_ERROR";

  if (isAuthFailure) {
    if (authRejected === false) {
      return {
        badge: httpStatus
          ? (zh ? `需要鉴权 (${httpStatus})` : `Auth Required (${httpStatus})`)
          : (zh ? "需要鉴权" : "Auth Required"),
        message: hasCleanZh
          ? raw
          : zh
            ? "测试未通过，供应商要求鉴权。请核对网关的鉴权配置。"
            : "Test failed: the provider requires authentication. Check the gateway authentication settings.",
      };
    }
    return {
      badge: zh
        ? "密钥被拒"
        : httpStatus === 401 || httpStatus === 403
          ? `Auth (${httpStatus})`
          : "Auth Rejected",
      message: hasCleanZh
        ? raw
        : zh
          ? "测试未通过，供应商拒绝了当前密钥。请检查 API Key 是否填错、过期或缺少该模型权限，修改后再测。"
          : "Test failed: the provider rejected the current API key. Check whether it is wrong, expired, or lacks model permissions.",
    };
  }
  if (httpStatus === 404) {
    return {
      badge: zh ? "地址或模型有误" : "Not Found (404)",
      message: hasCleanZh
        ? raw
        : zh
          ? "测试未通过，找不到对应的接口或模型。请核对「接口地址」与「测试模型」名称是否与供应商文档一致。"
          : "Test failed: endpoint or model not found. Verify the endpoint URL and test model name.",
    };
  }
  if (httpStatus === 429 || errorCode === "GATEWAY_RATE_LIMITED" || errorCode === "GATEWAY_QUOTA_EXHAUSTED") {
    return {
      badge: zh ? "限流或额度不足" : "Limited / Quota",
      message: hasCleanZh
        ? raw
        : zh
          ? "测试未通过，供应商当前正在限流或余额不足。请稍后再试，或到供应商后台确认账户余额。"
          : "Test failed: provider is rate-limiting or out of balance. Wait and retry, or check your provider console.",
    };
  }
  if (httpStatus !== undefined && httpStatus >= 500 && httpStatus <= 599) {
    return {
      badge: zh ? `服务端异常 (${httpStatus})` : `Server (${httpStatus})`,
      message: hasCleanZh
        ? raw
        : zh
          ? `测试未通过，供应商服务端暂时异常（HTTP ${httpStatus}）。请稍后再试。`
          : `Test failed: provider server error (HTTP ${httpStatus}). Please try again shortly.`,
    };
  }
  if (errorCode === "GATEWAY_UPSTREAM_TIMEOUT") {
    return {
      badge: zh ? "连接超时" : "Timed Out",
      message: hasCleanZh
        ? raw
        : zh
          ? "测试超时，供应商长时间没有响应。请检查网络或「网络出口」代理设置后再试。"
          : "Connection test timed out. Check your network or egress proxy settings and try again.",
    };
  }
  if (errorCode === "GATEWAY_INVALID_RESPONSE") {
    return {
      badge: zh ? "非 API 响应" : "Invalid API",
      message: hasCleanZh
        ? raw
        : zh
          ? "接口地址返回的不是模型 API 内容（可能是普通网页）。请检查「接口地址」是否填写正确，通常需要包含 /v1 等接口路径。"
          : "The endpoint did not return a valid model API response. Check the endpoint URL (usually includes /v1).",
    };
  }
  if (errorCode === "PROXY_AUTH_FAILED") {
    return {
      badge: zh ? "代理认证失败" : "Proxy Auth",
      message: hasCleanZh
        ? raw
        : zh
          ? "无法连接到供应商服务器，代理认证失败。请前往「网关 → 网络代理」核对代理凭据后再试。"
          : "Proxy authentication failed. Check proxy credentials in Gateway → Network Proxy.",
    };
  }
  if (errorCode === "GATEWAY_UPSTREAM_UNAVAILABLE") {
    return {
      badge: zh ? "无法连接" : "Unreachable",
      message: hasCleanZh
        ? raw
        : zh
          ? "无法连接到供应商服务器。请检查接口地址拼写、网络连接或「网络出口」代理设置后再试。"
          : "Unable to connect to the provider server. Check the URL, network, or egress proxy settings.",
    };
  }
  return {
    badge: httpStatus ? `${gt("gate.diag.fail")} HTTP ${httpStatus}` : gt("gate.diag.fail"),
    message: hasCleanZh ? raw : gt("gate.diag.singleFailFallback"),
  };
}

export function isNoAuthProbe(r: { ok: boolean; verificationMode?: string }): boolean {
  return r.ok && r.verificationMode === "auth-not-required";
}

export function isUnverifiedProbe(r: { ok: boolean; authVerified?: boolean; verificationMode?: string }): boolean {
  if (!r.ok || r.verificationMode === "auth-not-required") return false;
  return r.authVerified === false || r.verificationMode === "models-public";
}

export function isAuthRejectedReachable(r: {
  ok: boolean;
  authRejected?: boolean;
  errorCode?: string;
}): boolean {
  if (r.ok) return false;
  if (r.authRejected === true) return true;
  if (r.authRejected === false) return false;
  return (
    r.errorCode === "GATEWAY_AUTH_ERROR" ||
    r.errorCode === "GATEWAY_AUTH_FAILED" ||
    r.errorCode === "UPSTREAM_AUTH_ERROR"
  );
}

export function formatTestResultSummary(
  testResult: GatewayTestResultView,
  locale: string,
): { tone: "ok" | "warn" | "error"; title: string; text: string } {
  const latencyText = `${Math.round(testResult.latencyMs)}ms`;
  const closeParen = locale.toLowerCase().startsWith("zh") ? "）" : ")";
  if (testResult.groupResults) {
    const ingressLabel = testResult.testedIngressProtocol
      ? gt("gate.diag.ingressTag", {
          proto: PROTO_SHORT[testResult.testedIngressProtocol] ?? testResult.testedIngressProtocol,
        })
      : null;
    const hasUnverified = testResult.groupResults.some((r) => r.enabled && isUnverifiedProbe(r));
    if (testResult.ok && (hasUnverified || isUnverifiedProbe(testResult))) {
      return {
        tone: "warn",
        title: `${gt("gate.diag.groupUnverifiedPrefix")}${latencyText}${closeParen}${ingressLabel ? ` · ${ingressLabel}` : ""}`,
        text: testResult.error ?? gt("gate.diag.groupUnverifiedDone"),
      };
    }
    const prefix = testResult.ok ? gt("gate.diag.groupPassPrefix") : gt("gate.diag.groupFailPrefix");
    return {
      tone: testResult.ok ? "ok" : "error",
      title: `${prefix}${latencyText}${closeParen}${ingressLabel ? ` · ${ingressLabel}` : ""}`,
      text: testResult.error ?? gt("gate.diag.groupTestDone"),
    };
  }
  const protoResults = testResult.protocolResults;
  if (protoResults && protoResults.length > 1) {
    const okCount = protoResults.filter((r) => r.ok).length;
    const unverifiedCount = protoResults.filter((r) => isUnverifiedProbe(r)).length;
    if (testResult.ok && unverifiedCount > 0) {
      return {
        tone: "warn",
        title: `${gt("gate.diag.protoUnverifiedTitle", { ok: okCount, total: protoResults.length, unverified: unverifiedCount })}${latencyText}${closeParen}`,
        text: testResult.error ?? gt("gate.diag.protoUnverifiedDone"),
      };
    }
    const prefix = testResult.ok
      ? gt("gate.diag.protoPassTitle", { ok: okCount, total: protoResults.length })
      : gt("gate.diag.protoFailTitle", { ok: okCount, total: protoResults.length });
    return {
      tone: testResult.ok ? "ok" : "error",
      title: `${prefix}${latencyText}${closeParen}`,
      text: testResult.error ?? gt("gate.diag.protoTestDone"),
    };
  }
  const summaryParts = [
    testResult.testedUrl ? gt("gate.diag.testTarget", { url: testResult.testedUrl }) : "",
    testResult.modelUsed
      ? gt("gate.diag.testModel", { model: testResult.modelUsed })
      : testResult.testedUrl.endsWith("/models")
        ? gt("gate.diag.testModelsList")
        : "",
    testResult.httpStatus !== undefined ? `HTTP ${testResult.httpStatus}` : "",
  ].filter(Boolean);
  const latencyPart = `${gt("gate.diag.latencyPrefix")}${latencyText}`;
  const meta = summaryParts.length > 0 ? `${summaryParts.join(" · ")} · ${latencyPart}` : latencyPart;
  if (testResult.ok) {
    if (isNoAuthProbe(testResult)) {
      return {
        tone: "ok",
        title: gt("gate.diag.singleNoAuthPassTitle"),
        text: meta,
      };
    }
    if (isUnverifiedProbe(testResult)) {
      return {
        tone: "warn",
        title: gt("gate.diag.singleUnverifiedTitle"),
        text: `${gt("gate.diag.singleUnverifiedDesc")} (${meta})`,
      };
    }
    return {
      tone: "ok",
      title: testResult.authVerified === true ? gt("gate.diag.singleVerifiedTitle") : gt("gate.diag.singlePassTitle"),
      text: meta,
    };
  }
  return {
    tone: "error",
    title: isAuthRejectedReachable(testResult) ? gt("gate.diag.singleAuthFailedTitle") : gt("gate.diag.singleFailTitle"),
    text: `${formatProbeFailureSummary(testResult).message} (${meta})`,
  };
}
