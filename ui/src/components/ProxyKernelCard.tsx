import { useId, useState } from "react";
import { AnimatedCollapse, Button, Field, Notice, StatusBadge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { errorText } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import type { ProxyKernelSource, ProxyKernelStatus } from "../network-types.js";

export interface ProxyKernelCardProps {
  variant: "bar" | "guide";
  status: ProxyKernelStatus | null;
  hasEncryptedNodes?: boolean;
  promptInstall?: boolean;
  busy?: boolean;
  onInstallDownload: () => Promise<void>;
  onBindLocalPath: (binaryPath: string) => Promise<void>;
  onUninstall?: () => Promise<void>;
}

function sourceLabel(source: ProxyKernelSource): string {
  if (source === "managed") return gt("gate.kernel.source.managed");
  if (source === "custom") return gt("gate.kernel.source.custom");
  return gt("gate.kernel.source.system");
}

export function ProxyKernelCard({
  variant,
  status,
  hasEncryptedNodes = false,
  promptInstall = false,
  busy = false,
  onInstallDownload,
  onBindLocalPath,
  onUninstall,
}: ProxyKernelCardProps) {
  useUiLocale();
  const idPrefix = useId();
  const [pathOpen, setPathOpen] = useState(false);
  const [localPath, setLocalPath] = useState(status?.customBinaryPath ?? "");
  const [localError, setLocalError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<"download" | "local" | "uninstall" | null>(null);

  const effectiveState = busy || actionBusy === "download" ? "installing" : (status?.state ?? "missing");
  const isWorking = effectiveState === "installing" || actionBusy !== null || busy;
  const needsAttention = variant === "guide" || hasEncryptedNodes || promptInstall;
  const versionText = status?.version || status?.pinnedVersion?.replace(/^v/, "") || "—";

  const handleDownload = async () => {
    if (isWorking) return;
    setLocalError(null);
    setActionBusy("download");
    try {
      await onInstallDownload();
      setPathOpen(false);
    } catch (err) {
      setLocalError(errorText(err));
    } finally {
      setActionBusy(null);
    }
  };

  const handleBindLocal = async () => {
    if (isWorking) return;
    const trimmed = localPath.trim();
    if (!trimmed) {
      setLocalError(gt("gate.kernel.localPathEmpty"));
      return;
    }
    setLocalError(null);
    setActionBusy("local");
    try {
      await onBindLocalPath(trimmed);
      setPathOpen(false);
    } catch (err) {
      setLocalError(errorText(err));
    } finally {
      setActionBusy(null);
    }
  };

  const handleUninstall = async () => {
    if (isWorking || !onUninstall) return;
    setLocalError(null);
    setActionBusy("uninstall");
    try {
      await onUninstall();
      setLocalPath("");
      setPathOpen(false);
    } catch (err) {
      setLocalError(errorText(err));
    } finally {
      setActionBusy(null);
    }
  };

  let badgeTone: "idle" | "working" | "waiting" | "ok" | "error" = "idle";
  let badgeText = gt("gate.kernel.state.missingQuiet");
  let subtitleText = gt("gate.kernel.desc.missingQuiet");

  if (effectiveState === "installing") {
    badgeTone = "working";
    badgeText = gt("gate.kernel.state.installing");
    subtitleText = gt("gate.kernel.licenseMeta");
  } else if (effectiveState === "running") {
    badgeTone = "ok";
    badgeText = gt("gate.kernel.state.running", {
      version: versionText,
      count: status?.activeNodeIds.length ?? 0,
    });
    subtitleText = gt("gate.kernel.desc.running", {
      source: sourceLabel(status?.source ?? "managed"),
    });
  } else if (effectiveState === "stopped") {
    badgeTone = "ok";
    badgeText = gt("gate.kernel.state.stopped", { version: versionText });
    subtitleText = gt("gate.kernel.desc.stopped", {
      source: sourceLabel(status?.source ?? "managed"),
    });
  } else if (effectiveState === "error") {
    badgeTone = "error";
    badgeText = gt("gate.kernel.state.error");
    subtitleText = status?.lastError || gt("gate.kernel.desc.missingNeed");
  } else if (needsAttention) {
    badgeTone = "waiting";
    badgeText = gt("gate.kernel.state.missingNeed");
    subtitleText = variant === "guide" ? gt("gate.kernel.desc.guide") : gt("gate.kernel.desc.missingNeed");
  }

  const cardToneClass =
    effectiveState === "error"
      ? " is-error"
      : effectiveState === "missing" && needsAttention
        ? " is-attention"
        : effectiveState === "running" || effectiveState === "stopped"
          ? " is-ready"
          : " is-quiet";

  const showPrimaryInstall =
    effectiveState === "installing" ||
    effectiveState === "error" ||
    (effectiveState === "missing" && needsAttention);

  return (
    <div
      className={`gate-kernel-card${variant === "guide" ? " gate-kernel-card--guide" : ""}${cardToneClass}`}
      data-kernel-state={effectiveState}
    >
      <div className="gate-kernel-row">
        <div className="gate-kernel-main">
          <div className="gate-kernel-head">
            <strong className="gate-kernel-title">{gt("gate.kernel.title")}</strong>
            <StatusBadge tone={badgeTone}>{badgeText}</StatusBadge>
          </div>
          <p className="gate-kernel-desc">{subtitleText}</p>
          {(effectiveState === "stopped" || effectiveState === "running") && status?.binaryPath && (
            <span className="gate-kernel-path sp-mono" title={status.binaryPath}>
              {status.binaryPath}
            </span>
          )}
          {(effectiveState === "missing" && needsAttention) && (
            <span className="gate-kernel-license sp-mono">{gt("gate.kernel.licenseMeta")}</span>
          )}
        </div>

        <div className="gate-kernel-actions">
          {showPrimaryInstall && (
            <Button
              size="small"
              variant="primary"
              data-action="kernel-install-download"
              busy={actionBusy === "download" || effectiveState === "installing"}
              disabled={isWorking}
              onClick={() => void handleDownload()}
            >
              {effectiveState === "error"
                ? gt("gate.kernel.btn.retryInstall")
                : gt("gate.kernel.btn.installOneClick")}
            </Button>
          )}

          {effectiveState === "missing" && !needsAttention && (
            <Button
              size="small"
              variant="quiet"
              data-action="kernel-install-download"
              busy={actionBusy === "download"}
              disabled={isWorking}
              onClick={() => void handleDownload()}
            >
              {gt("gate.kernel.btn.installShort")}
            </Button>
          )}

          <Button
            size="small"
            variant="quiet"
            data-action="kernel-toggle-local-path"
            disabled={isWorking}
            aria-expanded={pathOpen}
            onClick={() => {
              setLocalError(null);
              if (!pathOpen && !localPath && status?.customBinaryPath) {
                setLocalPath(status.customBinaryPath);
              }
              setPathOpen((v) => !v);
            }}
          >
            {effectiveState === "stopped" || effectiveState === "running"
              ? gt("gate.kernel.btn.changePath")
              : gt("gate.kernel.btn.localPath")}
          </Button>

          {variant === "bar" &&
            onUninstall &&
            (effectiveState === "stopped" || effectiveState === "running") &&
            (status?.source === "managed" || status?.source === "custom") && (
              <Button
                size="small"
                variant="quiet"
                data-action="kernel-uninstall"
                busy={actionBusy === "uninstall"}
                disabled={isWorking}
                onClick={() => void handleUninstall()}
              >
                {gt("gate.kernel.btn.uninstall")}
              </Button>
            )}
        </div>
      </div>

      <AnimatedCollapse open={pathOpen}>
        <div className="gate-kernel-local-form">
          <div className="gate-kernel-local-row">
            <Field label={gt("gate.kernel.localPathLabel")} htmlFor={`${idPrefix}-local-path`}>
              <input
                id={`${idPrefix}-local-path`}
                className="sp-input sp-input--mono"
                value={localPath}
                disabled={isWorking}
                placeholder={gt("gate.kernel.localPathPh")}
                onChange={(e) => {
                  setLocalPath(e.target.value);
                  setLocalError(null);
                }}
              />
            </Field>
            <Button
              size="small"
              variant="primary"
              data-action="kernel-bind-local"
              busy={actionBusy === "local"}
              disabled={isWorking || !localPath.trim()}
              onClick={() => void handleBindLocal()}
            >
              {gt("gate.kernel.btn.bindPath")}
            </Button>
          </div>
        </div>
      </AnimatedCollapse>

      {localError && <Notice tone="error" text={localError} />}
    </div>
  );
}
