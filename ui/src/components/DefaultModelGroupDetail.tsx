import { useMemo, type RefObject } from "react";
import {
  Avatar,
  Button,
  ConfigSectionCard,
  DetailBar,
  Notice,
  PropList,
  QuotaMetricGrid,
  SaveBoundaryPill,
  StatusBadge,
  useUiLocale,
  type NoticeTone,
} from "@hikoo-core/ai-weaver-ui/react";
import type {
  GatewayDiagnosticEntry,
  GatewayRuntimeStatus,
} from "../../../src/contract.js";
import {
  PROTOCOL_SHORT,
  collectProviderCatalogModels,
  formatGatewayProtocolsShort,
  gatewayTone,
  getProviderEnabledProtocols,
  resolveGroupModelNativeProtocols,
  type GatewayListItem,
  type ProviderAdapterInfo,
} from "../gateway-draft.js";
import { gt } from "../i18n.js";
import { DiagnosticsUsageSection, TestResultBanner, type GatewayTestResultView } from "./DiagnosticsUsageSection.js";
import { GroupExportKeysSection } from "./GroupExportKeysSection.js";
import { ProviderHealthBanner } from "./ProviderHealthBanner.js";
import { resolveProviderQuotaView } from "../quota-adapter.js";

export interface DefaultModelGroupDetailProps {
  active: boolean;
  provider: GatewayListItem;
  allGateways: GatewayListItem[];
  adapters: ProviderAdapterInfo[];
  diagnostics: GatewayDiagnosticEntry[];
  proxyStatus: GatewayRuntimeStatus;
  actionNotice: { tone: NoticeTone; text: string } | null;
  testResult: GatewayTestResultView | null;
  testing: boolean;
  quotaRefreshing: boolean;
  inspectorRef?: RefObject<HTMLDivElement | null>;
  onBack?: () => void;
  onTest: () => void;
  onRefreshQuota: () => void | Promise<unknown>;
  onDeriveCustomGroup: (provider: GatewayListItem) => void;
  onEditProvider: (provider: GatewayListItem) => void;
  onOpenGlobalProxy: () => void;
  onOpenUsageTab: (gatewayId?: string) => void;
  onStatus: (text: string, isError?: boolean) => void;
  onHealthResetDone: () => void;
  onCooldownExpired: (gatewayId: string) => void;
  onHealthError: (message: string) => void;
}

function formatCompactTokens(tokens?: number): string | null {
  if (!tokens || tokens <= 0) return null;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

export function DefaultModelGroupDetail({
  active,
  provider,
  allGateways,
  adapters,
  diagnostics,
  proxyStatus,
  actionNotice,
  testResult,
  testing,
  quotaRefreshing,
  inspectorRef,
  onBack,
  onTest,
  onRefreshQuota,
  onDeriveCustomGroup,
  onEditProvider,
  onOpenGlobalProxy,
  onOpenUsageTab,
  onStatus,
  onHealthResetDone,
  onCooldownExpired,
  onHealthError,
}: DefaultModelGroupDetailProps) {
  const locale = useUiLocale();
  const nativeProtocols = useMemo(() => getProviderEnabledProtocols(provider), [provider]);
  const providerQuotaView = useMemo(
    () => resolveProviderQuotaView(provider, adapters, { locale }),
    [adapters, locale, provider],
  );
  const models = useMemo(() => collectProviderCatalogModels(provider), [provider]);
  const availableModelIds = useMemo(() => models.map((m) => m.id), [models]);
  const defaultExportModel = provider.defaultModel || availableModelIds[0];
  const defaultModelNativeProtocols = useMemo(
    () => resolveGroupModelNativeProtocols(provider, allGateways, defaultExportModel),
    [allGateways, defaultExportModel, provider],
  );
  const avatarStatus = gatewayTone(provider, allGateways);
  const protoSummary = nativeProtocols.length > 0 ? formatGatewayProtocolsShort(nativeProtocols) : gt("gate.group.anyProtoShort");
  const subtitleText = `${provider.id} · ${gt("gate.defaultGroup.subtitleTag")} · ${protoSummary}`;

  const propItems = [
    {
      label: gt("gate.detail.prop.type"),
      value: <StatusBadge tone="ok">{gt("gate.defaultGroup.typeVal")}</StatusBadge>,
    },
    {
      label: gt("gate.group.propIngress"),
      value: gt("gate.group.anyProtoDesc"),
    },
    {
      label: gt("gate.group.propUpstreamProtos"),
      value: (
        <span className="gate-proto-badges-row">
          {nativeProtocols.map((p) => (
            <StatusBadge key={p} tone="ok">
              {PROTOCOL_SHORT[p] ?? p}
              {p === provider.protocol ? ` · ${gt("gate.proto.primaryTag")}` : ""}
            </StatusBadge>
          ))}
        </span>
      ),
    },
    {
      label: gt("gate.detail.prop.credIso"),
      value:
        provider.authMode === "none" ? (
          <StatusBadge tone="ok">{gt("gate.detail.prop.noKeyLocal")}</StatusBadge>
        ) : provider.authMode === "subscription" ? (
          provider.subscriptionAuthorized ? (
            <StatusBadge tone="ok">{gt("gate.detail.prop.subAuthed")}</StatusBadge>
          ) : (
            <StatusBadge tone="waiting">{gt("gate.detail.prop.subPending")}</StatusBadge>
          )
        ) : provider.apiKeyConfigured ? (
          <StatusBadge tone="ok">{gt("gate.detail.prop.vaultSaved")}</StatusBadge>
        ) : (
          <StatusBadge tone="waiting">{gt("gate.detail.prop.keyPending")}</StatusBadge>
        ),
    },
  ];

  return (
    <div ref={inspectorRef} className="sp-inspector" id="default-model-group-detail" data-default-model-group="">
      <DetailBar
        leading={<Avatar name={provider.name || provider.id} size="m" tone="gold" status={avatarStatus} />}
        title={provider.name || provider.id}
        subtitle={subtitleText}
        onBack={onBack}
        meta={<SaveBoundaryPill state="locked" label={gt("gate.defaultGroup.readonlyPill")} />}
        actions={
          <>
            <Button
              size="small"
              variant="quiet"
              data-action="edit-underlying-provider"
              onClick={() => onEditProvider(provider)}
            >
              {gt("gate.defaultGroup.editProviderBtn")}
            </Button>
            <Button size="small" data-action="test" busy={testing} onClick={onTest}>
              <svg className="icon" aria-hidden="true"><use href="#i-zap" /></svg>
              <span>{gt("gate.detail.btn.testConn")}</span>
            </Button>
            <Button
              size="small"
              variant="primary"
              data-action="derive-custom-group"
              onClick={() => onDeriveCustomGroup(provider)}
            >
              <svg className="icon" aria-hidden="true"><use href="#i-plus" /></svg>
              <span>{gt("gate.defaultGroup.deriveBtn")}</span>
            </Button>
          </>
        }
      />

      <PropList items={propItems} />

      <div className="gate-detail-quota-slot" data-gate-quota-grid="default-group">
        <QuotaMetricGrid
          snapshot={providerQuotaView.snapshot}
          title={gt("gate.quota.gridTitle")}
          sourceLabel={providerQuotaView.sourceLabel}
          showSourceBadge={Boolean(providerQuotaView.sourceLabel)}
          canRefresh={providerQuotaView.canRefresh}
          refreshing={quotaRefreshing}
          refreshDisabledReason={gt("gate.quota.tipProvider")}
          refreshLabel={gt("gate.quota.queryBtn")}
          onRefresh={onRefreshQuota}
          variant="overview"
          showHonestEmpty
        />
      </div>

      {(actionNotice || testResult) && (
        <div className="gate-inspector-notices">
          {actionNotice && <Notice tone={actionNotice.tone} text={actionNotice.text} />}
          {testResult && <TestResultBanner testResult={testResult} />}
        </div>
      )}

      <div className="gate-config-stack">
        <ProviderHealthBanner
          gatewayId={provider.id}
          providerName={provider.name}
          health={provider.health}
          quota={provider.quota}
          onResetDone={onHealthResetDone}
          onCooldownExpired={onCooldownExpired}
          onError={onHealthError}
        />

        <ConfigSectionCard
          title={gt("gate.defaultGroup.modelsCardTitle")}
          subtitle={gt("gate.defaultGroup.modelsCardSub")}
          count={models.length}
          badge={<SaveBoundaryPill state="locked" label={gt("gate.detail.pill.readonly")} />}
        >
          {models.length === 0 ? (
            <p className="sp-field-hint" style={{ margin: 0 }}>
              {gt("gate.defaultGroup.modelsPassthroughEmpty")}
            </p>
          ) : (
            <div className="gate-default-models-grid">
              {models.map((m) => {
                const ctxText = formatCompactTokens(m.contextLength);
                const maxOutText = formatCompactTokens(m.maxOutputTokens);
                return (
                  <div key={m.id} className="gate-default-model-row">
                    <div className="gate-default-model-id">
                      <code className="sp-mono" title={m.id}>{m.id}</code>
                      {m.isDefault && <StatusBadge tone="ok" plain>{gt("gate.external.defaultTag")}</StatusBadge>}
                    </div>
                    <div className="gate-default-model-meta">
                      {ctxText && <StatusBadge tone="idle" plain>{gt("gate.defaultGroup.ctxLabel", { n: ctxText })}</StatusBadge>}
                      {maxOutText && <StatusBadge tone="idle" plain>{gt("gate.defaultGroup.maxOutLabel", { n: maxOutText })}</StatusBadge>}
                      {m.protocols.map((p) => (
                        <StatusBadge key={p} tone="idle" plain>{PROTOCOL_SHORT[p] ?? p}</StatusBadge>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </ConfigSectionCard>

        <GroupExportKeysSection
          groupId={provider.id}
          groupName={provider.name}
          routeNativeProtocols={defaultModelNativeProtocols}
          defaultModel={defaultExportModel}
          availableModels={availableModelIds}
          active={active}
          proxyStatus={proxyStatus}
          onJumpPortConfig={onOpenGlobalProxy}
          onStatus={onStatus}
        />

        <DiagnosticsUsageSection
          selectedId={provider.id}
          diagnostics={diagnostics}
          onOpenUsageTab={onOpenUsageTab}
        />
      </div>
    </div>
  );
}
