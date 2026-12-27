import { useEffect, useId, useRef, useState } from "react";
import { Button, Field, StatusBadge, usePaperToast, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { errorText } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import type { RevealNodeSecretResult } from "../network-types.js";

interface ProxyCredentialsDraft {
  proxyUsername: string;
  proxyPassword: string;
  clearProxyAuth: boolean;
}

export interface ProxyCredentialsFieldsProps {
  scope: "global" | "provider" | "node";
  mode?: "credentials" | "uuid" | "password";
  configured: boolean;
  disabled?: boolean;
  active?: boolean;
  revealKey?: string;
  resetTick?: number;
  collapsible?: boolean;
  onReveal?: () => Promise<RevealNodeSecretResult>;
  value: ProxyCredentialsDraft;
  onChange: (changes: Partial<ProxyCredentialsDraft>) => void;
}

export function ProxyCredentialsFields({
  scope,
  mode = "credentials",
  configured,
  disabled,
  active = true,
  revealKey = "",
  resetTick = 0,
  collapsible = true,
  onReveal,
  value,
  onChange,
}: ProxyCredentialsFieldsProps) {
  useUiLocale();
  const toast = usePaperToast();
  const id = useId();
  const singleSecret = mode !== "credentials";
  const { proxyUsername, proxyPassword, clearProxyAuth } = value;
  const hasPendingNewSecret = !clearProxyAuth && Boolean(singleSecret ? proxyPassword : (proxyUsername || proxyPassword));
  const hasDraftInput = Boolean(proxyUsername || proxyPassword || clearProxyAuth);
  const [open, setOpen] = useState(!collapsible || configured || hasDraftInput);

  // Plaintext proxy credentials: cleared on hide, switching item/tab, saving, clearProxyAuth, or unmount.
  const [revealed, setRevealed] = useState<{ username: string; password: string; uuid: string } | null>(null);
  const [busyReveal, setBusyReveal] = useState(false);
  const [copiedField, setCopiedField] = useState<"user" | "pass" | null>(null);

  const epochRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const keyRef = useRef(revealKey);
  keyRef.current = revealKey;

  const clearRevealed = () => {
    epochRef.current += 1;
    setRevealed(null);
    setBusyReveal(false);
    setCopiedField(null);
  };

  useEffect(() => () => {
    epochRef.current += 1;
  }, []);

  useEffect(() => {
    clearRevealed();
  }, [revealKey, configured]);

  useEffect(() => {
    if (!active) clearRevealed();
  }, [active]);

  useEffect(() => {
    if (resetTick) clearRevealed();
  }, [resetTick]);

  useEffect(() => {
    if (clearProxyAuth) clearRevealed();
  }, [clearProxyAuth]);

  useEffect(() => {
    if (hasDraftInput) setOpen(true);
  }, [hasDraftInput]);

  const handleToggleReveal = async () => {
    if (!onReveal || busyReveal || !activeRef.current) return;
    if (revealed !== null) {
      clearRevealed();
      return;
    }
    const epoch = epochRef.current;
    const reqKey = revealKey;
    setBusyReveal(true);
    try {
      const res = await onReveal();
      if (epoch !== epochRef.current || !activeRef.current || keyRef.current !== reqKey) return;
      if (!res.configured) {
        toast.push({ tone: "error", text: gt("gate.cred.revealEmpty") });
        return;
      }
      setRevealed({
        username: res.username ?? "",
        password: res.password ?? "",
        uuid: res.uuid ?? "",
      });
    } catch (err) {
      if (epoch !== epochRef.current || !activeRef.current || keyRef.current !== reqKey) return;
      toast.push({ tone: "error", text: errorText(err) });
    } finally {
      if (epoch === epochRef.current) setBusyReveal(false);
    }
  };

  const handleCopy = async (field: "user" | "pass", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      window.setTimeout(() => setCopiedField((cur) => (cur === field ? null : cur)), 1800);
    } catch {
      toast.push({ tone: "error", text: gt("gate.common.clipboardFailed") });
    }
  };

  const scopeLabel = scope === "node" ? gt("gate.cred.scopeNode") : gt("gate.cred.scopeDefault");
  const revealedSingleValue = revealed ? (mode === "uuid" ? revealed.uuid : revealed.password) : "";

  const body = (
    <div className="gate-cred-body">
      {singleSecret ? (
        <Field
          label={
            mode === "uuid"
              ? gt("gate.proxyTab.encryptedSecret.uuidLabel")
              : gt("gate.proxyTab.encryptedSecret.passLabel")
          }
          htmlFor={id + "-secret"}
        >
          <input
            id={id + "-secret"}
            className="sp-input sp-input--mono"
            type="password"
            autoComplete="off"
            name="proxyPassword"
            value={proxyPassword}
            disabled={disabled || clearProxyAuth}
            placeholder={
              mode === "uuid"
                ? configured
                  ? gt("gate.proxyTab.encryptedSecret.uuidPhSaved")
                  : gt("gate.proxyTab.encryptedSecret.uuidPhEmpty")
                : configured
                  ? gt("gate.proxyTab.encryptedSecret.passPhSaved")
                  : gt("gate.proxyTab.encryptedSecret.passPhEmpty")
            }
            onChange={(event) => onChange({ proxyPassword: event.target.value })}
          />
        </Field>
      ) : (
        <div className="sp-form-row">
          <Field label={gt("gate.cred.userLabel")} htmlFor={id + "-user"}>
            <input
              id={id + "-user"}
              className="sp-input sp-input--mono"
              autoComplete="off"
              name="proxyUsername"
              value={proxyUsername}
              disabled={disabled || clearProxyAuth}
              placeholder={configured ? gt("gate.cred.userPhSaved") : gt("gate.cred.phNone")}
              onChange={(event) => onChange({ proxyUsername: event.target.value })}
            />
          </Field>
          <Field label={gt("gate.cred.passLabel")} htmlFor={id + "-pass"}>
            <input
              id={id + "-pass"}
              className="sp-input sp-input--mono"
              type="password"
              autoComplete="off"
              name="proxyPassword"
              value={proxyPassword}
              disabled={disabled || clearProxyAuth}
              placeholder={configured ? gt("gate.cred.passPhSaved") : gt("gate.cred.phNone")}
              onChange={(event) => onChange({ proxyPassword: event.target.value })}
            />
          </Field>
        </div>
      )}

      <div className="gate-proxy-auth-row">
        <StatusBadge tone={configured ? "ok" : hasPendingNewSecret ? "working" : "idle"}>
          {singleSecret
            ? configured
              ? gt("gate.proxyTab.encryptedSecret.savedBadge")
              : hasPendingNewSecret
                ? gt("gate.cred.pendingBadge")
                : gt("gate.proxyTab.encryptedSecret.emptyBadge")
            : configured
              ? gt("gate.cred.savedBadge", { scope: scopeLabel })
              : hasPendingNewSecret
                ? gt("gate.cred.pendingBadge")
                : gt("gate.cred.emptyBadge", { scope: scopeLabel })}
        </StatusBadge>
        {configured && (
          <label className="sp-check">
            <input
              type="checkbox"
              name="clearProxyAuth"
              checked={clearProxyAuth}
              disabled={disabled}
              onChange={(event) => {
                const checked = event.target.checked;
                onChange(checked ? { clearProxyAuth: true, proxyUsername: "", proxyPassword: "" } : { clearProxyAuth: false });
              }}
            />
            <span>{singleSecret ? gt("gate.proxyTab.encryptedSecret.clearCheck") : gt("gate.cred.clearCheck")}</span>
          </label>
        )}
      </div>

      {configured && onReveal && !clearProxyAuth && (
        <div className="gate-secret-box" data-secret-scope={`${scope}-proxy`}>
          <div className="gate-secret-head">
            <span className="gate-secret-title">
              {singleSecret ? gt("gate.proxyTab.encryptedSecret.revealTitle") : gt("gate.cred.revealTitle")}
            </span>
            <div className="gate-secret-actions">
              {!singleSecret && revealed !== null && revealed.username && (
                <Button size="small" type="button" onClick={() => void handleCopy("user", revealed.username)}>
                  {copiedField === "user" ? gt("gate.cred.copiedUser") : gt("gate.cred.copyUser")}
                </Button>
              )}
              {!singleSecret && revealed !== null && revealed.password && (
                <Button size="small" type="button" onClick={() => void handleCopy("pass", revealed.password)}>
                  {copiedField === "pass" ? gt("gate.cred.copiedPass") : gt("gate.cred.copyPass")}
                </Button>
              )}
              {singleSecret && revealed !== null && revealedSingleValue && (
                <Button size="small" type="button" onClick={() => void handleCopy("pass", revealedSingleValue)}>
                  {copiedField === "pass"
                    ? gt("gate.common.copied")
                    : gt("gate.proxyTab.encryptedSecret.copySecret")}
                </Button>
              )}
              <Button
                size="small"
                type="button"
                busy={busyReveal}
                disabled={disabled}
                data-action={`reveal-${scope}-proxy`}
                onClick={() => void handleToggleReveal()}
              >
                {revealed !== null ? gt("gate.common.hide") : gt("gate.common.reveal")}
              </Button>
            </div>
          </div>
          {revealed !== null ? (
            singleSecret ? (
              <div className="gate-secret-grid">
                <div className="gate-secret-kv">
                  <span className="gate-secret-k">
                    {mode === "uuid"
                      ? gt("gate.proxyTab.encryptedSecret.kUuid")
                      : gt("gate.proxyTab.encryptedSecret.kPass")}
                  </span>
                  <code className="gate-secret-value sp-mono">
                    {revealedSingleValue || gt("gate.common.notSet")}
                  </code>
                </div>
              </div>
            ) : (
              <div className="gate-secret-grid">
                <div className="gate-secret-kv">
                  <span className="gate-secret-k">{gt("gate.cred.kUser")}</span>
                  <code className="gate-secret-value sp-mono">{revealed.username || gt("gate.common.notSet")}</code>
                </div>
                <div className="gate-secret-kv">
                  <span className="gate-secret-k">{gt("gate.cred.kPass")}</span>
                  <code className="gate-secret-value sp-mono">{revealed.password || gt("gate.common.notSet")}</code>
                </div>
              </div>
            )
          ) : (
            <div className="gate-secret-value sp-mono">
              ••••••••••••••••
            </div>
          )}
        </div>
      )}
    </div>
  );

  if (!collapsible) return body;

  return (
    <div className="gate-cred-fold">
      <button
        type="button"
        className="gate-cred-fold-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{`${open ? "▾" : "▸"} ${singleSecret ? gt("gate.proxyTab.encryptedSecret.foldTitle") : gt("gate.cred.foldTitle")}`}</span>
        <StatusBadge tone={configured ? "ok" : hasPendingNewSecret ? "working" : "idle"}>
          {configured
            ? gt("gate.cred.foldSaved")
            : hasPendingNewSecret
              ? gt("gate.cred.foldPending")
              : gt("gate.cred.foldEmpty")}
        </StatusBadge>
      </button>
      {open && body}
    </div>
  );
}
