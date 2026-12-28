import { useEffect, useId, useRef, useState } from "react";
import type { GatewayAuthStatus } from "@hikoo-core/ai-law-contracts";
import type { GatewayAuthMode, GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import {
  AdvancedSection,
  Button,
  ConfigSectionCard,
  Field,
  HelpTip,
  Notice,
  ResourceIdField,
  Select,
  StatusBadge,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  type AdvancedSummaryItem,
} from "@hikoo-core/ai-weaver-ui/react";
import type { RevealApiKeyResult, RevealManagementKeyResult } from "../gateway-cards.js";
import {
  GATEWAY_PROTOCOL_ORDER,
  PROTOCOL_OPTIONS,
  PROTOCOL_SHORT,
  applyRegionToDraft,
  classifyProviderAuthProfile,
  errorText,
  extractDashscopeHkWorkspaceIdFromDraft,
  formatProviderRegionLabel,
  hasCustomAuthHeaderConfig,
  isDashscopeHkMaasUrl,
  isOpenRouterOfficialUrl,
  isValidDashscopeWorkspaceId,
  matchAdapterRegion,
  needsDashscopeHkWorkspaceId,
  resolveAdapterConsoleUrl,
  resolveAdapterEndpointUrl,
  resolveProtocolSwitchDraft,
  type GatewayDraft,
  type GatewayListItem,
  type ProviderAdapterInfo,
  type SubscriptionTargetInfo,
} from "../gateway-draft.js";
import { gt } from "../i18n.js";
import { isSafeHttpsUrl } from "../quota-presentation.js";
import type { SubscriptionBusyAction } from "../useGatewaySubscription.js";
import { AdapterSelector } from "./AdapterSelector.js";
import { SubscriptionAuthPanel } from "./SubscriptionAuthPanel.js";

export type DraftUpdater = (
  updater: (prev: GatewayDraft) => GatewayDraft,
  options?: {
    invalidateTest?: boolean;
    touchAuth?: boolean;
    bumpApiKeySeq?: boolean;
    bumpProxyCredSeq?: boolean;
    subLink?: "enter" | "leave";
  },
) => void;

export interface GatewayConnectionAuthFormProps {
  active: boolean;
  secretResetTick: number;
  creating: boolean;
  dirty: boolean;
  basicDirty?: boolean;
  authDirty?: boolean;
  selected?: GatewayListItem;
  draft: GatewayDraft;
  adapters: ProviderAdapterInfo[];
  existingGatewayIds?: ReadonlySet<string> | readonly string[];
  idFieldId?: string;
  showIdEmptyError?: boolean;
  idResetKey?: string | number;
  timeoutError?: string;
  showHkWorkspaceError?: boolean;
  apiKeyClearedByDestChange?: boolean;
  subscriptionTargets: readonly SubscriptionTargetInfo[];
  subscriptionStatus: GatewayAuthStatus | null;
  subscriptionLoading: boolean;
  subscriptionBusy: SubscriptionBusyAction;
  onSubscriptionStart: () => void;
  onSubscriptionCancel: () => void;
  onSubscriptionLogout: () => void;
  onDraftChange: DraftUpdater;
  onAdapterChange: (adapterId: string) => void;
  onSwitchSourceMode?: (mode: "api" | "subscription") => void;
  onSelectSubscriptionPreset?: (targetId: string) => void;
  onCreateLocalAdapter?: () => void;
  onManageLocalAdapters?: () => void;
  onEditLocalAdapter?: (adapterId: string) => void;
}

export function GatewayConnectionAuthForm({
  active,
  secretResetTick,
  creating,
  dirty,
  basicDirty,
  authDirty,
  selected,
  draft,
  adapters,
  existingGatewayIds,
  idFieldId,
  showIdEmptyError = false,
  idResetKey,
  timeoutError,
  showHkWorkspaceError = false,
  apiKeyClearedByDestChange = false,
  subscriptionTargets,
  subscriptionStatus,
  subscriptionLoading,
  subscriptionBusy,
  onSubscriptionStart,
  onSubscriptionCancel,
  onSubscriptionLogout,
  onDraftChange,
  onAdapterChange,
  onSwitchSourceMode,
  onSelectSubscriptionPreset,
  onCreateLocalAdapter,
  onManageLocalAdapters,
  onEditLocalAdapter,
}: GatewayConnectionAuthFormProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const resolvedIdFieldId = idFieldId ?? `${idPrefix}-id`;

  // In-memory plaintext API Key: NEVER cleared on window blur; cleared on explicit hide,
  // switching gateway/tab, saving, checking clearApiKey, switching authMode, or unmount.
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [revealingKey, setRevealingKey] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const [revealedMgmtKey, setRevealedMgmtKey] = useState<string | null>(null);
  const [revealingMgmtKey, setRevealingMgmtKey] = useState(false);
  const [copiedMgmtKey, setCopiedMgmtKey] = useState(false);
  const [advHeadersOpen, setAdvHeadersOpen] = useState(() => hasCustomAuthHeaderConfig(draft));
  const [hkWorkspaceInput, setHkWorkspaceInput] = useState(() => extractDashscopeHkWorkspaceIdFromDraft(draft) ?? "");
  const hkWorkspaceInputRef = useRef<HTMLInputElement | null>(null);

  const revealEpochRef = useRef(0);
  const mgmtRevealEpochRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const selectedIdRef = useRef(selected?.id ?? "");
  selectedIdRef.current = selected?.id ?? "";

  const clearRevealedKey = () => { revealEpochRef.current += 1; setRevealedKey(null); setRevealingKey(false); setCopiedKey(false); };
  const clearRevealedMgmtKey = () => { mgmtRevealEpochRef.current += 1; setRevealedMgmtKey(null); setRevealingMgmtKey(false); setCopiedMgmtKey(false); };

  useEffect(() => () => { revealEpochRef.current += 1; mgmtRevealEpochRef.current += 1; }, []);

  useEffect(() => {
    clearRevealedKey();
    setAdvHeadersOpen(hasCustomAuthHeaderConfig(draft));
  }, [selected?.id, creating, selected?.apiKeyConfigured]);

  useEffect(() => {
    if (hasCustomAuthHeaderConfig(draft)) {
      setAdvHeadersOpen(true);
    }
  }, [draft.authHeader, draft.authPrefix, draft.authPrefixNone]);

  useEffect(() => {
    clearRevealedMgmtKey();
  }, [selected?.id, creating, selected?.managementKeyConfigured]);

  useEffect(() => {
    if (!active) {
      clearRevealedKey();
      clearRevealedMgmtKey();
    }
  }, [active]);

  useEffect(() => {
    if (secretResetTick) {
      clearRevealedKey();
      clearRevealedMgmtKey();
    }
  }, [secretResetTick]);

  useEffect(() => {
    if (draft.clearApiKey || draft.authMode !== "api-key") clearRevealedKey();
  }, [draft.clearApiKey, draft.authMode]);

  const enabledExtraUrls = GATEWAY_PROTOCOL_ORDER.filter(
    (p) => p !== draft.protocol && draft.endpoints[p]?.enabled,
  ).map((p) => draft.endpoints[p].upstreamUrl);

  useEffect(() => {
    if (draft.clearManagementKey || !isOpenRouterOfficialUrl(draft.adapter, draft.authMode, draft.upstreamUrl, enabledExtraUrls)) {
      clearRevealedMgmtKey();
    }
  }, [draft.adapter, draft.authMode, draft.clearManagementKey, draft.endpoints, draft.protocol, draft.upstreamUrl]);

  const handleToggleRevealApiKey = async () => {
    if (!bridge || !selected || creating || revealingKey || !activeRef.current) return;
    if (revealedKey !== null) {
      clearRevealedKey();
      return;
    }
    const epoch = revealEpochRef.current;
    const reqId = selected.id;
    setRevealingKey(true);
    try {
      const res = await bridge.invoke<RevealApiKeyResult>("gateways.secret.reveal", {
        id: reqId,
        kind: "apiKey",
      });
      if (epoch !== revealEpochRef.current || !activeRef.current || selectedIdRef.current !== reqId) return;
      if (!res.configured || res.value === null) {
        toast.push({ tone: "warn", text: gt("gate.conn.revealEmpty") });
        return;
      }
      setRevealedKey(res.value);
    } catch (err) {
      if (epoch !== revealEpochRef.current || !activeRef.current || selectedIdRef.current !== reqId) return;
      toast.push({ tone: "error", text: errorText(err) });
    } finally {
      if (epoch === revealEpochRef.current) setRevealingKey(false);
    }
  };

  const handleCopyApiKey = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(true);
      window.setTimeout(() => setCopiedKey(false), 1800);
    } catch {
      toast.push({ tone: "error", text: gt("gate.common.clipboardFailed") });
    }
  };

  const handleToggleRevealMgmtKey = async () => {
    if (!bridge || !selected || creating || revealingMgmtKey || !activeRef.current) return;
    if (revealedMgmtKey !== null) {
      clearRevealedMgmtKey();
      return;
    }
    const epoch = mgmtRevealEpochRef.current;
    const reqId = selected.id;
    setRevealingMgmtKey(true);
    try {
      const res = await bridge.invoke<RevealManagementKeyResult>("gateways.secret.reveal", {
        id: reqId,
        kind: "managementKey",
      });
      if (epoch !== mgmtRevealEpochRef.current || !activeRef.current || selectedIdRef.current !== reqId) return;
      if (!res.configured || res.value === null) {
        toast.push({ tone: "warn", text: gt("gate.conn.mgmtKey.revealEmpty") });
        return;
      }
      setRevealedMgmtKey(res.value);
    } catch (err) {
      if (epoch !== mgmtRevealEpochRef.current || !activeRef.current || selectedIdRef.current !== reqId) return;
      toast.push({ tone: "error", text: errorText(err) });
    } finally {
      if (epoch === mgmtRevealEpochRef.current) setRevealingMgmtKey(false);
    }
  };

  const handleCopyMgmtKey = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedMgmtKey(true);
      window.setTimeout(() => setCopiedMgmtKey(false), 1800);
    } catch {
      toast.push({ tone: "error", text: gt("gate.common.clipboardFailed") });
    }
  };

  const showOpenRouterMgmtKey = isOpenRouterOfficialUrl(
    draft.adapter,
    draft.authMode,
    draft.upstreamUrl,
    enabledExtraUrls,
  );

  const draftHkWorkspaceId = extractDashscopeHkWorkspaceIdFromDraft(draft);
  const hkRegionPending = draft.pendingRegionId === "hk";

  useEffect(() => {
    setHkWorkspaceInput(draftHkWorkspaceId ?? "");
  }, [selected?.id, creating, draft.adapter]);

  useEffect(() => {
    if (draftHkWorkspaceId) {
      setHkWorkspaceInput(draftHkWorkspaceId);
    }
  }, [draftHkWorkspaceId]);

  const isSubscription = draft.authMode === "subscription";
  const selectedSubTarget = subscriptionTargets.find((item) => item.targetId === draft.subscriptionTarget);
  const selectedAdapter = !isSubscription && draft.adapter
    ? adapters.find((item) => item.id === draft.adapter)
    : undefined;
  const activeRegion = matchAdapterRegion(selectedAdapter, draft.upstreamUrl);
  const showDashscopeHkWorkspace =
    !isSubscription &&
    selectedAdapter?.id === "dashscope" &&
    (hkRegionPending || Boolean(draftHkWorkspaceId) || isDashscopeHkMaasUrl(draft.upstreamUrl));
  const trimmedHkWorkspace = hkWorkspaceInput.trim();
  const hkWorkspaceValid = isValidDashscopeWorkspaceId(trimmedHkWorkspace);
  const hkWorkspaceHasError =
    Boolean(trimmedHkWorkspace && !hkWorkspaceValid) || Boolean(hkRegionPending && showHkWorkspaceError);
  const applyDashscopeHkWorkspace = (workspaceId: string) => {
    if (!selectedAdapter || !isValidDashscopeWorkspaceId(workspaceId)) return;
    onDraftChange(
      (prev) => applyRegionToDraft(prev, selectedAdapter, "hk", { workspaceId }),
      { invalidateTest: true },
    );
  };
  const protocolOptions =
    isSubscription && selectedSubTarget
      ? PROTOCOL_OPTIONS.filter(
          (opt) => selectedSubTarget.protocols.includes(opt.value) || opt.value === draft.protocol,
        )
      : selectedAdapter && selectedAdapter.supportedProtocols.length > 0 && selectedAdapter.id !== "generic-openai"
        ? PROTOCOL_OPTIONS.filter(
            (opt) => selectedAdapter.supportedProtocols.includes(opt.value) || opt.value === draft.protocol,
          )
        : PROTOCOL_OPTIONS;
  const adapterQuotaLabel =
    selectedAdapter?.quotaMode === "balance-api"
      ? gt("gate.adapter.quota.balanceApi")
      : selectedAdapter?.quotaMode === "rate-limit-headers"
        ? gt("gate.adapter.quota.rateHeaders")
        : selectedAdapter?.quotaMode === "manual-only"
          ? gt("gate.adapter.quota.manualOnly")
          : null;
  const resolvedConsoleUrl = resolveAdapterConsoleUrl(selectedAdapter, draft.upstreamUrl);
  const safeAdapterConsoleUrl = isSafeHttpsUrl(resolvedConsoleUrl) ? resolvedConsoleUrl! : null;

  const willPreserveSubscription =
    !creating &&
    selected?.authMode === "subscription" &&
    Boolean(selected.subscriptionAuthorized) &&
    !isSubscription;

  const willPreserveApiKeyOnSub =
    !creating && Boolean(selected?.apiKeyConfigured) && isSubscription;

  const handleSwitchToSubscription = () => {
    onSwitchSourceMode?.("subscription");
  };

  const handleSwitchToApiSource = () => {
    onSwitchSourceMode?.("api");
  };

  const authProfile = classifyProviderAuthProfile(draft, selectedAdapter);
  const hasCustomHeaders = hasCustomAuthHeaderConfig(draft);

  const defaultHeader = draft.protocol === "anthropic-messages" ? "x-api-key" : "Authorization";
  const defaultPrefix = defaultHeader === "Authorization" ? "Bearer " : "";
  const isBasicDirty = basicDirty ?? dirty;
  const isAuthDirty = authDirty ?? dirty;

  const customAuthHeadersFields = (
    <div className="sp-form-row">
      <Field label={gt("gate.conn.authHeader.label")} htmlFor="gate-auth-header" fieldId="gate-auth-header">
        <input
          id="gate-auth-header"
          className="sp-input sp-input--mono"
          name="authHeader"
          value={draft.authHeader}
          placeholder={gt("gate.conn.authHeader.ph", { header: defaultHeader })}
          onChange={(event) => onDraftChange((prev) => ({ ...prev, authHeader: event.target.value }), { invalidateTest: true, touchAuth: true })}
        />
      </Field>
      <div className="sp-field">
        <label className="sp-field-label" htmlFor={`${idPrefix}-authpfx`}>
          {gt("gate.conn.authPrefix.label")}
        </label>
        <input
          id={`${idPrefix}-authpfx`}
          className="sp-input sp-input--mono"
          name="authPrefix"
          value={draft.authPrefixNone ? "" : draft.authPrefix}
          disabled={draft.authPrefixNone}
          placeholder={
            draft.authPrefixNone
              ? gt("gate.conn.authPrefix.phNone")
              : defaultPrefix
                ? gt("gate.conn.authPrefix.phDefault", { prefix: defaultPrefix })
                : gt("gate.conn.authPrefix.phEmpty")
          }
          onChange={(event) =>
            onDraftChange((prev) => ({ ...prev, authPrefix: event.target.value }), {
              invalidateTest: true,
              touchAuth: true,
            })
          }
        />
        <label className="sp-check" style={{ marginTop: 6 }}>
          <input
            type="checkbox"
            name="authPrefixNone"
            checked={draft.authPrefixNone}
            onChange={(event) =>
              onDraftChange((prev) => ({ ...prev, authPrefixNone: event.target.checked }), {
                invalidateTest: true,
                touchAuth: true,
              })
            }
          />
          <span>{gt("gate.conn.authPrefix.noneCheck")}</span>
        </label>
      </div>
    </div>
  );

  const renderApiKeySection = (collapseCustomHeaders: boolean) => (
    <>
      <div className="sp-form-row">
        <Field label={gt("gate.conn.apiKey.label")} htmlFor={`${idPrefix}-apikey`}>
          <input
            id={`${idPrefix}-apikey`}
            className="sp-input sp-input--mono"
            type="password"
            autoComplete="off"
            name="apiKey"
            value={draft.apiKey}
            placeholder={
              selected?.apiKeyConfigured
                ? gt("gate.conn.apiKey.phSaved")
                : gt("gate.conn.apiKey.phEmpty")
            }
            onChange={(event) => {
              const nextKey = event.target.value;
              onDraftChange(
                (prev) => ({
                  ...prev,
                  apiKey: nextKey,
                  clearApiKey: nextKey ? false : prev.clearApiKey,
                }),
                { invalidateTest: true, bumpApiKeySeq: true },
              );
            }}
          />
        </Field>
        <div className="sp-field">
          <span className="sp-field-label">{gt("gate.conn.vaultState")}</span>
          <div className="sp-meta" style={{ paddingTop: 6 }}>
            {selected?.apiKeyConfigured ? (
              <StatusBadge tone="ok">{gt("gate.detail.prop.vaultSaved")}</StatusBadge>
            ) : (
              <StatusBadge tone="waiting">{gt("gate.conn.vaultEmpty")}</StatusBadge>
            )}
          </div>
          {selected?.apiKeyConfigured && (
            <label className="sp-check" style={{ marginTop: 6 }}>
              <input
                type="checkbox"
                name="clearApiKey"
                checked={draft.clearApiKey}
                onChange={(event) => {
                  const checked = event.target.checked;
                  onDraftChange(
                    (prev) => ({
                      ...prev,
                      clearApiKey: checked,
                      apiKey: checked ? "" : prev.apiKey,
                    }),
                    { invalidateTest: true, bumpApiKeySeq: true },
                  );
                }}
              />
              <span>{gt("gate.conn.clearApiKey")}</span>
            </label>
          )}
        </div>
      </div>

      {apiKeyClearedByDestChange && !draft.apiKey && (
        <Notice tone="warn" text={gt("gate.conn.apiKeyClearedNotice")} />
      )}

      {!creating && selected?.apiKeyConfigured && !draft.clearApiKey && (
        <div className="gate-secret-box" data-secret-scope="provider-apikey">
          <div className="gate-secret-head">
            <span className="gate-secret-title">{gt("gate.conn.revealTitle")}</span>
            <div className="gate-secret-actions">
              {revealedKey !== null && (
                <Button
                  size="small"
                  type="button"
                  data-action="copy-apikey"
                  onClick={() => void handleCopyApiKey(revealedKey)}
                >
                  {copiedKey ? gt("gate.common.copied") : gt("gate.common.copy")}
                </Button>
              )}
              <Button
                size="small"
                type="button"
                busy={revealingKey}
                data-action="reveal-apikey"
                onClick={() => void handleToggleRevealApiKey()}
              >
                {revealedKey !== null ? gt("gate.common.hide") : gt("gate.common.reveal")}
              </Button>
            </div>
          </div>
          <div className="gate-secret-value sp-mono">
            {revealedKey !== null ? revealedKey : "••••••••••••••••"}
          </div>
        </div>
      )}

      {showOpenRouterMgmtKey && (
        <AdvancedSection
          title={gt("gate.conn.mgmtKey.label")}
          summaryItems={
            draft.clearManagementKey
              ? [{ key: "mgmt", label: gt("gate.adv.sum.mgmtClear"), tone: "warn" }]
              : draft.managementKey.trim()
                ? [{ key: "mgmt", label: gt("gate.adv.sum.mgmtPending") }]
                : selected?.managementKeyConfigured
                  ? [{ key: "mgmt", label: gt("gate.adv.sum.mgmtSaved") }]
                  : []
          }
        >
          <div className="sp-form-row">
            <Field
              label={gt("gate.conn.mgmtKey.fieldShort")}
              helpTip={<HelpTip fieldLabel={gt("gate.conn.mgmtKey.label")} content={gt("gate.conn.mgmtKey.hint")} />}
              htmlFor={`${idPrefix}-mgmtkey`}
            >
              <input
                id={`${idPrefix}-mgmtkey`}
                className="sp-input sp-input--mono"
                type="password"
                autoComplete="off"
                name="managementKey"
                value={draft.managementKey}
                placeholder={
                  selected?.managementKeyConfigured
                    ? gt("gate.conn.mgmtKey.phSaved")
                    : gt("gate.conn.mgmtKey.phEmpty")
                }
                onChange={(event) => {
                  const nextVal = event.target.value;
                  onDraftChange((prev) => ({
                    ...prev,
                    managementKey: nextVal,
                    clearManagementKey: nextVal ? false : prev.clearManagementKey,
                  }));
                }}
              />
            </Field>
            <div className="sp-field">
              <span className="sp-field-label">{gt("gate.conn.vaultState")}</span>
              <div className="sp-meta" style={{ paddingTop: 6 }}>
                {selected?.managementKeyConfigured ? (
                  <StatusBadge tone="ok">{gt("gate.detail.prop.vaultSaved")}</StatusBadge>
                ) : (
                  <StatusBadge tone="idle">{gt("gate.common.notSet")}</StatusBadge>
                )}
              </div>
              {selected?.managementKeyConfigured && (
                <label className="sp-check" style={{ marginTop: 6 }}>
                  <input
                    type="checkbox"
                    name="clearManagementKey"
                    checked={draft.clearManagementKey}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      onDraftChange((prev) => ({
                        ...prev,
                        clearManagementKey: checked,
                        managementKey: checked ? "" : prev.managementKey,
                      }));
                    }}
                  />
                  <span>{gt("gate.conn.mgmtKey.clear")}</span>
                </label>
              )}
            </div>
          </div>

          {!creating && selected?.managementKeyConfigured && !draft.clearManagementKey && (
            <div className="gate-secret-box" data-secret-scope="provider-management-key">
              <div className="gate-secret-head">
                <span className="gate-secret-title">{gt("gate.conn.mgmtKey.revealTitle")}</span>
                <div className="gate-secret-actions">
                  {revealedMgmtKey !== null && (
                    <Button
                      size="small"
                      type="button"
                      data-action="copy-management-key"
                      onClick={() => void handleCopyMgmtKey(revealedMgmtKey)}
                    >
                      {copiedMgmtKey ? gt("gate.common.copied") : gt("gate.common.copy")}
                    </Button>
                  )}
                  <Button
                    size="small"
                    type="button"
                    busy={revealingMgmtKey}
                    data-action="reveal-management-key"
                    onClick={() => void handleToggleRevealMgmtKey()}
                  >
                    {revealedMgmtKey !== null ? gt("gate.common.hide") : gt("gate.common.reveal")}
                  </Button>
                </div>
              </div>
              <div className="gate-secret-value sp-mono">
                {revealedMgmtKey !== null ? revealedMgmtKey : "••••••••••••••••"}
              </div>
            </div>
          )}
        </AdvancedSection>
      )}

      {collapseCustomHeaders ? (
        <div data-auth-advanced-headers="collapsible">
          <AdvancedSection
            title={gt("gate.conn.advHeader.toggle")}
            open={advHeadersOpen}
            onOpenChange={setAdvHeadersOpen}
            summaryItems={
              hasCustomHeaders ? [{ key: "customHeader", label: gt("gate.conn.advHeader.configured") }] : []
            }
          >
            <div className="gate-auth-adv-body">
              <p className="sp-field-hint" style={{ margin: 0 }}>
                {gt("gate.conn.advHeader.hint", { header: defaultHeader })}
              </p>
              {customAuthHeadersFields}
            </div>
          </AdvancedSection>
        </div>
      ) : (
        customAuthHeadersFields
      )}
    </>
  );

  const basicAdvSummary: AdvancedSummaryItem[] = [];
  if (draft.timeoutMs.trim() && draft.timeoutMs.trim() !== "120000") {
    const ms = Number(draft.timeoutMs.trim());
    const val = Number.isInteger(ms) && ms > 0 && ms % 1000 === 0 ? `${ms / 1000}s` : `${draft.timeoutMs.trim()}ms`;
    basicAdvSummary.push({ key: "timeout", label: gt("gate.adv.sum.timeout", { val }) });
  }
  if (draft.description.trim()) {
    basicAdvSummary.push({ key: "desc", label: gt("gate.adv.sum.desc") });
  }

  return (
    <>
      <ConfigSectionCard
        title={gt("gate.conn.card1.title")}
        tone={creating ? "highlight" : "default"}
        dirty={isBasicDirty}
      >
        <div className="sp-form">
          {!creating && (subscriptionTargets.length > 0 || isSubscription) && (
            <div className="gate-edit-source-strip" data-edit-source-mode={isSubscription ? "subscription" : "api"}>
              <div className="gate-edit-source-info">
                <span>{gt("gate.source.editLabel")}</span>
                <strong>{isSubscription ? gt("gate.source.editSub") : gt("gate.source.editApi")}</strong>
              </div>
              {isSubscription ? (
                <Button
                  size="small"
                  variant="quiet"
                  type="button"
                  data-action="switch-source-api"
                  onClick={handleSwitchToApiSource}
                >
                  {gt("gate.source.switchToApi")}
                </Button>
              ) : (
                <Button
                  size="small"
                  variant="quiet"
                  type="button"
                  data-action="switch-source-subscription"
                  onClick={handleSwitchToSubscription}
                >
                  {gt("gate.source.switchToSub")}
                </Button>
              )}
            </div>
          )}

          <div className="sp-form-row">
            <Field label={gt("gate.conn.name.label")} htmlFor={`${idPrefix}-name`}>
              <input
                id={`${idPrefix}-name`}
                className="sp-input"
                name="name"
                value={draft.name}
                placeholder={gt("gate.conn.name.placeholder")}
                onChange={(event) => onDraftChange((prev) => ({ ...prev, name: event.target.value }))}
              />
            </Field>
            <ResourceIdField
              id={resolvedIdFieldId}
              name="id"
              label={gt("gate.conn.id.label")}
              value={draft.id}
              onChange={(nextId) => onDraftChange((prev) => ({ ...prev, id: nextId }))}
              sourceName={creating ? draft.name : undefined}
              fallbackPrefix="provider"
              existingIds={creating ? existingGatewayIds : undefined}
              required={creating}
              readOnly={!creating}
              showEmptyError={showIdEmptyError}
              hint=""
              placeholder={gt("gate.conn.id.placeholder")}
              resetKey={idResetKey ?? (creating ? "create" : (selected?.id ?? ""))}
              reserveMessageSlot={creating ? 2 : false}
            />
          </div>

          <div className="sp-form-row gate-conn-form-row">
            {isSubscription ? (
              <>
                <Field
                  label={gt("gate.conn.adapter.label")}
                  helpTip={<HelpTip fieldLabel={gt("gate.conn.adapter.label")} content={gt("gate.conn.adapter.subHint")} />}
                >
                  <input
                    className="sp-input"
                    readOnly
                    value={
                      selectedSubTarget
                        ? gt("gate.conn.adapter.subManaged", { name: selectedSubTarget.displayName })
                        : draft.subscriptionTarget
                          ? gt("gate.conn.adapter.subManaged", { name: draft.subscriptionTarget })
                          : gt("gate.conn.adapter.subPending")
                    }
                  />
                </Field>
                <Field label={gt("gate.conn.proto.label")} htmlFor={`${idPrefix}-protocol`} required>
                  <Select
                    id={`${idPrefix}-protocol`}
                    ariaLabel={gt("gate.conn.proto.aria")}
                    options={protocolOptions}
                    value={draft.protocol}
                    onChange={(value) =>
                      onDraftChange(
                        (prev) => resolveProtocolSwitchDraft(prev, value as GatewayProtocol, selectedAdapter),
                        { invalidateTest: true },
                      )
                    }
                  />
                </Field>
              </>
            ) : (
              <Field
                label={gt("gate.conn.adapter.label")}
                helpTip={<HelpTip fieldLabel={gt("gate.conn.adapter.label")} content={gt("gate.conn.adapter.apiHint")} />}
              >
                <AdapterSelector
                  adapters={adapters}
                  value={draft.adapter}
                  onChange={onAdapterChange}
                  onCreateLocalAdapter={onCreateLocalAdapter}
                  onManageLocalAdapters={onManageLocalAdapters}
                />
              </Field>
            )}
          </div>

          {selectedAdapter && !isSubscription && (
            <div className="gate-adapter-cap-strip" data-adapter-cap={selectedAdapter.id}>
              {selectedAdapter.source === "local" && (
                <>
                  <span className="gate-adapter-source-pill">{gt("gate.adapter.localTag")}</span>
                  {onEditLocalAdapter && (
                    <button
                      type="button"
                      className="gate-adapter-cap-link"
                      data-action="edit-selected-local-adapter"
                      onClick={() => onEditLocalAdapter(selectedAdapter.id)}
                    >
                      {gt("gate.adapter.editLocal")}
                    </button>
                  )}
                  <span className="gate-adapter-cap-sep" aria-hidden="true">·</span>
                </>
              )}
              <span className="gate-adapter-cap-item">
                {selectedAdapter.supportedProtocols.map((p) => PROTOCOL_SHORT[p] ?? p).join(" / ")}
              </span>
              <span className="gate-adapter-cap-sep" aria-hidden="true">·</span>
              <span className="gate-adapter-cap-item">
                {selectedAdapter.capabilities.listModels
                  ? gt("gate.adapter.cap.modelsAuto")
                  : gt("gate.adapter.cap.modelsManual")}
              </span>
              {adapterQuotaLabel && (
                <>
                  <span className="gate-adapter-cap-sep" aria-hidden="true">·</span>
                  <span className={`gate-adapter-cap-item${selectedAdapter.quotaMode === "balance-api" ? " is-accent" : ""}`}>
                    {adapterQuotaLabel}
                  </span>
                </>
              )}
              {safeAdapterConsoleUrl && (
                <>
                  <span className="gate-adapter-cap-sep" aria-hidden="true">·</span>
                  {bridge?.openExternal ? (
                    <button
                      type="button"
                      className="gate-adapter-cap-link"
                      onClick={() => void bridge.openExternal?.(safeAdapterConsoleUrl)}
                    >
                      {gt("gate.adapter.cap.console")}
                    </button>
                  ) : (
                    <a
                      className="gate-adapter-cap-link"
                      href={safeAdapterConsoleUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {gt("gate.adapter.cap.console")}
                    </a>
                  )}
                </>
              )}
            </div>
          )}

          {selectedAdapter?.regionalEndpoints && selectedAdapter.regionalEndpoints.length > 1 && !isSubscription && (
            <>
              <div className="gate-region-row" role="group" aria-label={gt("gate.adapter.cap.regionLabel")}>
                <span className="gate-region-label">{gt("gate.adapter.cap.regionLabel")}</span>
                <div className="gate-region-pills">
                  {selectedAdapter.regionalEndpoints.map((region) => {
                    const isHkNeedsWs = needsDashscopeHkWorkspaceId(selectedAdapter, region.id);
                    const isActive = isHkNeedsWs ? (hkRegionPending || activeRegion?.id === region.id) : (!hkRegionPending && activeRegion?.id === region.id);
                    const regionLabel = formatProviderRegionLabel(selectedAdapter, region);
                    const targetUrl = resolveAdapterEndpointUrl(
                      selectedAdapter,
                      draft.protocol,
                      region.id,
                      isHkNeedsWs ? (trimmedHkWorkspace || draftHkWorkspaceId) : undefined,
                    );
                    const pillTitle = targetUrl ? `${regionLabel} · ${targetUrl}` : regionLabel;
                    return (
                      <button
                        key={region.id}
                        type="button"
                        className={`gate-region-pill${isActive ? " is-active" : ""}`}
                        data-region-id={region.id}
                        aria-pressed={isActive}
                        title={pillTitle}
                        onClick={() => {
                          if (isHkNeedsWs) {
                            const readyWs = isValidDashscopeWorkspaceId(trimmedHkWorkspace)
                              ? trimmedHkWorkspace
                              : draftHkWorkspaceId;
                            if (readyWs) {
                              applyDashscopeHkWorkspace(readyWs);
                            } else {
                              onDraftChange(
                                (prev) => applyRegionToDraft(prev, selectedAdapter, "hk"),
                                { invalidateTest: true },
                              );
                              queueMicrotask(() => hkWorkspaceInputRef.current?.focus());
                            }
                            return;
                          }
                          onDraftChange(
                            (prev) => applyRegionToDraft(prev, selectedAdapter, region.id),
                            { invalidateTest: true },
                          );
                        }}
                      >
                        {regionLabel}
                      </button>
                    );
                  })}
                </div>
              </div>

              {showDashscopeHkWorkspace && (
                <div className="gate-region-workspace" data-region-workspace="dashscope-hk">
                  <div className="gate-region-workspace-row">
                    <label className="gate-region-label" htmlFor="gate-dashscope-hk-workspace">
                      {gt("gate.region.dashscopeHk.label")}
                    </label>
                    <input
                      ref={hkWorkspaceInputRef}
                      id="gate-dashscope-hk-workspace"
                      name="dashscopeHkWorkspaceId"
                      className="sp-input sp-input--mono gate-region-workspace-input"
                      value={hkWorkspaceInput}
                      placeholder={gt("gate.region.dashscopeHk.placeholder")}
                      aria-invalid={hkWorkspaceHasError ? "true" : undefined}
                      onChange={(event) => setHkWorkspaceInput(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && hkWorkspaceValid) {
                          event.preventDefault();
                          applyDashscopeHkWorkspace(trimmedHkWorkspace);
                        }
                      }}
                    />
                    <Button
                      size="small"
                      variant="primary"
                      type="button"
                      data-action="apply-dashscope-hk-workspace"
                      disabled={!hkWorkspaceValid}
                      onClick={() => applyDashscopeHkWorkspace(trimmedHkWorkspace)}
                    >
                      {gt("gate.region.dashscopeHk.apply")}
                    </Button>
                  </div>
                  <p className={`gate-region-workspace-note${hkWorkspaceHasError ? " is-error" : ""}`}>
                    {trimmedHkWorkspace && !hkWorkspaceValid
                      ? gt("gate.region.dashscopeHk.invalid")
                      : hkWorkspaceValid
                        ? gt("gate.region.dashscopeHk.preview", {
                            host: `${trimmedHkWorkspace.toLowerCase()}.cn-hongkong.maas.aliyuncs.com`,
                          })
                        : gt("gate.region.dashscopeHk.hint")}
                  </p>
                </div>
              )}
            </>
          )}

          {isSubscription && (
            <Field
              label={gt("gate.conn.url.label")}
              helpTip={<HelpTip fieldLabel={gt("gate.conn.url.label")} content={gt("gate.conn.url.subHint")} />}
              htmlFor={`${idPrefix}-url`}
              required
            >
              <input
                id={`${idPrefix}-url`}
                className="sp-input sp-input--mono"
                name="upstreamUrl"
                value={draft.upstreamUrl}
                readOnly
                placeholder={gt("gate.conn.url.placeholder")}
              />
            </Field>
          )}

          <AdvancedSection
            title={gt("gate.adv.providerBasic")}
            summaryItems={basicAdvSummary}
            hasError={Boolean(timeoutError)}
          >
            <div className="sp-form-row">
              <Field
                label={gt("gate.conn.timeout.label")}
                helpTip={<HelpTip fieldLabel={gt("gate.conn.timeout.label")} content={gt("gate.tip.group.timeout")} />}
                htmlFor="gate-provider-timeout"
                fieldId="gate-provider-timeout"
                error={timeoutError}
                reserveMessageSlot
              >
                <input
                  id="gate-provider-timeout"
                  className="sp-input sp-input--mono"
                  type="number"
                  min={5000}
                  max={600000}
                  step={1000}
                  name="timeoutMs"
                  value={draft.timeoutMs}
                  aria-invalid={timeoutError ? "true" : undefined}
                  onChange={(event) => onDraftChange((prev) => ({ ...prev, timeoutMs: event.target.value }))}
                />
              </Field>
              <Field label={gt("gate.conn.desc.labelShort")} htmlFor={`${idPrefix}-desc`}>
                <input
                  id={`${idPrefix}-desc`}
                  className="sp-input"
                  name="description"
                  value={draft.description}
                  placeholder={gt("gate.conn.desc.placeholder")}
                  onChange={(event) => onDraftChange((prev) => ({ ...prev, description: event.target.value }))}
                />
              </Field>
            </div>
          </AdvancedSection>
        </div>
      </ConfigSectionCard>

      <ConfigSectionCard
        title={gt("gate.conn.card2.title")}
        dirty={isAuthDirty}
      >
        <div className="sp-form" data-auth-profile={authProfile}>
          {willPreserveSubscription && <Notice tone="info" text={gt("gate.conn.warnRevokeSub")} />}
          {willPreserveApiKeyOnSub && <Notice tone="info" text={gt("gate.conn.infoClearApiKey")} />}

          {authProfile === "subscription" ? (
            <SubscriptionAuthPanel
              idPrefix={idPrefix}
              creating={creating}
              dirty={dirty}
              selected={selected}
              subscriptionTarget={draft.subscriptionTarget}
              subscriptionTargets={subscriptionTargets}
              authStatus={subscriptionStatus}
              loading={subscriptionLoading}
              busyAction={subscriptionBusy}
              onSelectTarget={(targetId) => onSelectSubscriptionPreset?.(targetId)}
              onStart={onSubscriptionStart}
              onCancel={onSubscriptionCancel}
              onLogout={onSubscriptionLogout}
            />
          ) : authProfile === "official-cloud" ? (
            draft.authMode === "none" ? (
              <div className="gate-auth-legacy-fallback" data-auth-legacy-nokey="true">
                <Notice tone="warn" text={gt("gate.conn.legacyNoKeyWarn")} />
                <Button
                  size="small"
                  type="button"
                  data-action="legacy-switch-apikey"
                  onClick={() =>
                    onDraftChange((prev) => ({ ...prev, authMode: "api-key" as GatewayAuthMode }), {
                      invalidateTest: true,
                      touchAuth: true,
                    })
                  }
                >
                  {gt("gate.conn.legacySwitchApiKey")}
                </Button>
              </div>
            ) : (
              renderApiKeySection(true)
            )
          ) : authProfile === "local-no-key" ? (
            <div className="gate-local-auth-box" data-auth-local-optin="true">
              <label className="gate-local-auth-toggle">
                <input
                  type="checkbox"
                  name="enableLocalApiKey"
                  checked={draft.authMode === "api-key"}
                  onChange={(event) => {
                    const enabled = event.target.checked;
                    onDraftChange(
                      (prev) => ({
                        ...prev,
                        authMode: (enabled ? "api-key" : "none") as GatewayAuthMode,
                        ...(enabled ? {} : { apiKey: "", clearApiKey: false }),
                      }),
                      {
                        invalidateTest: true,
                        touchAuth: true,
                        bumpApiKeySeq: !enabled,
                      },
                    );
                  }}
                />
                <span className="gate-local-auth-copy">
                  <strong>{gt("gate.conn.localKey.toggleTitle")}</strong>
                </span>
              </label>

              {draft.authMode === "api-key" ? (
                renderApiKeySection(true)
              ) : (
                <Notice tone="info" text={gt("gate.conn.infoNoKey")} />
              )}
            </div>
          ) : (
            <>
              <div className="gate-mode-switch" role="radiogroup" aria-label={gt("gate.conn.authMode.aria")}>
                <label className="gate-mode-option">
                  <input
                    type="radio"
                    name="authMode"
                    value="api-key"
                    checked={draft.authMode === "api-key"}
                    onChange={() =>
                      onDraftChange((prev) => ({ ...prev, authMode: "api-key" as GatewayAuthMode }), {
                        invalidateTest: true,
                        touchAuth: true,
                        subLink: "leave",
                      })
                    }
                  />
                  <span>
                    <strong>{gt("gate.conn.authMode.apiKey.title")}</strong>
                  </span>
                </label>
                <label className="gate-mode-option">
                  <input
                    type="radio"
                    name="authMode"
                    value="none"
                    checked={draft.authMode === "none"}
                    onChange={() =>
                      onDraftChange(
                        (prev) => ({
                          ...prev,
                          authMode: "none" as GatewayAuthMode,
                          apiKey: "",
                          clearApiKey: false,
                        }),
                        {
                          invalidateTest: true,
                          touchAuth: true,
                          bumpApiKeySeq: true,
                          subLink: "leave",
                        },
                      )
                    }
                  />
                  <span>
                    <strong>{gt("gate.conn.authMode.none.title")}</strong>
                  </span>
                </label>
              </div>

              {draft.authMode === "none" ? (
                <Notice tone="info" text={gt("gate.conn.infoNoKey")} />
              ) : (
                renderApiKeySection(false)
              )}
            </>
          )}
        </div>
      </ConfigSectionCard>
    </>
  );
}
