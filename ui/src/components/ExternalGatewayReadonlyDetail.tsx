import { useEffect, useRef, useState, type RefObject } from "react";
import {
  Avatar,
  Button,
  ConfigSectionCard,
  DetailBar,
  DualTagStrip,
  Notice,
  PropList,
  QuotaMetricGrid,
  StatusBadge,
  useHostSurface,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  PROTOCOL_SHORT,
  formatGatewayOptionLabel,
  gatewayEndpointUrl,
  gatewaySecretRef,
  readGatewayUserTags,
  shortUpstreamHost,
  type GatewayListItem,
} from "../gateway-draft.js";
import { gt } from "../i18n.js";
import { resolveProviderQuotaView } from "../quota-adapter.js";

export interface ExternalGatewayReadonlyDetailProps {
  gateway: GatewayListItem;
  inspectorRef?: RefObject<HTMLDivElement | null>;
  onBack?: () => void;
  onStatus?: (text: string, isError?: boolean) => void;
}

export function ExternalGatewayReadonlyDetail({
  gateway,
  inspectorRef,
  onBack,
  onStatus,
}: ExternalGatewayReadonlyDetailProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const surface = useHostSurface();
  const toast = usePaperToast();
  const extQuotaView = resolveProviderQuotaView(gateway, [], { locale });

  const [copiedEndpoint, setCopiedEndpoint] = useState(false);
  const [navigating, setNavigating] = useState(false);
  const [navFallbackHint, setNavFallbackHint] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setCopiedEndpoint(false);
    setNavFallbackHint(false);
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [gateway.id]);

  const endpoint = gatewayEndpointUrl(gateway);
  const secretRef = gatewaySecretRef(gateway);
  const protoShort = gateway.protocol ? (PROTOCOL_SHORT[gateway.protocol] ?? gateway.protocol) : "";
  const declaredModels = Array.isArray(gateway.models) ? gateway.models : [];
  const tags = readGatewayUserTags(gateway);
  const openTags = Array.isArray(gateway.tags) ? gateway.tags : [];
  const mergedTags = [...new Set([...openTags, ...tags])];

  const handleCopyEndpoint = async () => {
    if (!endpoint) return;
    try {
      await navigator.clipboard.writeText(endpoint);
      setCopiedEndpoint(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedEndpoint(false);
      }, 1800);
    } catch {
      const msg = gt("gate.common.clipboardFailed");
      toast.push({ tone: "warn", text: msg });
      onStatus?.(msg, true);
    }
  };

  const handleOpenDesktopCredentials = async () => {
    if (navigating) return;
    if (!bridge || surface === "standalone") {
      setNavFallbackHint(true);
      const msg = gt("gate.external.navStandaloneHint");
      toast.push({ tone: "info", text: msg });
      onStatus?.(msg);
      return;
    }
    setNavigating(true);
    setNavFallbackHint(false);
    try {
      await bridge.invoke("shell.navigate", {
        pageId: "settings",
        tab: "external-gateways",
        itemId: gateway.id,
      });
    } catch {
      setNavFallbackHint(true);
      const msg = gt("gate.external.navStandaloneHint");
      toast.push({ tone: "info", text: msg });
      onStatus?.(msg);
    } finally {
      setNavigating(false);
    }
  };

  const hostSummary = shortUpstreamHost(endpoint);
  const subtitleText = [protoShort, hostSummary].filter(Boolean).join(" · ");
  const gatewayLabel = formatGatewayOptionLabel(gateway);

  const propItems = [
    {
      label: gt("gate.detail.prop.type"),
      value: <StatusBadge tone="info">{gt("gate.external.badge")}</StatusBadge>,
    },
    {
      label: gt("gate.detail.prop.proto"),
      value: gateway.protocol,
      mono: true,
    },
    {
      label: gt("gate.detail.prop.id"),
      value: gateway.id,
      mono: true,
    },
    {
      label: gt("gate.detail.prop.credIso"),
      value: secretRef ? (
        <StatusBadge tone="info">{gt("gate.external.keyShellManaged")}</StatusBadge>
      ) : (
        <StatusBadge tone="idle">{gt("gate.external.noKey")}</StatusBadge>
      ),
    },
  ];

  return (
    <div
      ref={inspectorRef}
      className="sp-inspector"
      id="gateway-editor"
      data-external-readonly="true"
      data-gateway-id={gateway.id}
    >
      <DetailBar
        leading={
          <Avatar
            name={gatewayLabel}
            size="m"
            tone="ink"
            status="info"
          />
        }
        title={gatewayLabel}
        subtitle={subtitleText}
        onBack={onBack}
        meta={<StatusBadge tone="info">{gt("gate.external.readonlyBadge")}</StatusBadge>}
        actions={
          <Button
            size="small"
            variant={secretRef ? "primary" : "quiet"}
            busy={navigating}
            data-action="open-shell-credentials"
            onClick={() => void handleOpenDesktopCredentials()}
          >
            {secretRef ? gt("gate.external.openShellKeyBtn") : gt("gate.external.openShellCredsBtn")}
          </Button>
        }
      />

      <div className="sp-inspector-body gate-ext-body">
        <Notice
          tone="info"
          title={gt("gate.external.noticeTitle")}
          text={gt("gate.external.noticeText")}
        />

        {navFallbackHint && (
          <Notice tone="warn" text={gt("gate.external.navStandaloneHint")} />
        )}

        <PropList items={propItems} />

        <div data-gate-quota-grid="external-readonly">
          <QuotaMetricGrid
            snapshot={extQuotaView.snapshot}
            title={gt("gate.quota.gridTitle")}
            canRefresh={false}
            variant="compact"
            showHonestEmpty
          />
        </div>

        <ConfigSectionCard
          title={gt("gate.external.sectionConnTitle")}
          subtitle={gt("gate.external.sectionConnSub")}
          badge={<StatusBadge tone="idle">{gt("gate.external.readonlyPill")}</StatusBadge>}
        >
          <dl className="gate-ext-facts">
            <div className="gate-ext-fact-row">
              <dt>{gt("gate.external.fieldEndpoint")}</dt>
              <dd className="gate-ext-endpoint-cell">
                <code className="gate-ext-code" data-external-endpoint="">
                  {endpoint || gt("gate.common.notSet")}
                </code>
                {endpoint && (
                  <Button
                    size="small"
                    variant="quiet"
                    className="gate-copy-btn"
                    data-action="copy-external-endpoint"
                    onClick={() => void handleCopyEndpoint()}
                  >
                    {copiedEndpoint ? gt("gate.common.copied") : gt("gate.common.copy")}
                  </Button>
                )}
              </dd>
            </div>

            {gateway.description && (
              <div className="gate-ext-fact-row">
                <dt>{gt("gate.external.fieldDesc")}</dt>
                <dd>{gateway.description}</dd>
              </div>
            )}

            <div className="gate-ext-fact-row">
              <dt>{gt("gate.external.fieldDefaultModel")}</dt>
              <dd className="gate-ext-mono">
                {gateway.defaultModel || gt("gate.common.notSet")}
              </dd>
            </div>

            {gateway.timeoutMs !== undefined && (
              <div className="gate-ext-fact-row">
                <dt>{gt("gate.external.fieldTimeout")}</dt>
                <dd className="gate-ext-mono">
                  {gt("gate.external.timeoutMsVal", { ms: gateway.timeoutMs })}
                </dd>
              </div>
            )}

            <div className="gate-ext-fact-row">
              <dt>{gt("gate.external.fieldApiKey")}</dt>
              <dd className="gate-ext-key-cell">
                {secretRef ? (
                  <>
                    <code className="gate-ext-code">{secretRef}</code>
                    <Button
                      size="small"
                      variant="primary"
                      busy={navigating}
                      data-action="open-shell-credentials-inline"
                      onClick={() => void handleOpenDesktopCredentials()}
                    >
                      {gt("gate.external.openShellKeyBtn")}
                    </Button>
                  </>
                ) : (
                  <span className="gate-ext-muted">{gt("gate.external.noKeyDeclared")}</span>
                )}
              </dd>
            </div>
          </dl>
        </ConfigSectionCard>

        <ConfigSectionCard
          title={gt("gate.external.sectionModelsTitle")}
          subtitle={gt("gate.external.sectionModelsSub")}
          badge={
            <StatusBadge tone="idle">
              {gt("gate.external.modelCountBadge", { count: declaredModels.length })}
            </StatusBadge>
          }
        >
          {declaredModels.length === 0 ? (
            <p className="gate-ext-muted">{gt("gate.external.modelsEmpty")}</p>
          ) : (
            <ul className="gate-ext-model-list" data-external-models="">
              {declaredModels.map((model) => (
                <li key={model.id} className="gate-ext-model-row">
                  <div className="gate-ext-model-main">
                    <span className="gate-ext-mono gate-ext-model-id">{model.id}</span>
                    {model.id === gateway.defaultModel && (
                      <StatusBadge tone="ok">{gt("gate.external.defaultTag")}</StatusBadge>
                    )}
                  </div>
                  <div className="gate-ext-model-meta">
                    {model.requestModel && model.requestModel !== model.id && (
                      <span className="gate-ext-mono">
                        {gt("gate.external.requestModel", { target: model.requestModel })}
                      </span>
                    )}
                    {typeof model.contextLength === "number" && model.contextLength > 0 && (
                      <span className="gate-ext-mono">
                        {gt("gate.external.contextLength", {
                          tokens: model.contextLength.toLocaleString(),
                        })}
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </ConfigSectionCard>

        {mergedTags.length > 0 && (
          <ConfigSectionCard
            title={gt("gate.external.sectionTagsTitle")}
            badge={<StatusBadge tone="idle">{gt("gate.external.readonlyPill")}</StatusBadge>}
          >
            <DualTagStrip userTags={mergedTags} max={12} />
          </ConfigSectionCard>
        )}

        <ConfigSectionCard
          title={gt("gate.external.sectionGuideTitle")}
          subtitle={gt("gate.external.sectionGuideSub")}
        >
          <ul className="gate-ext-guide-list">
            <li>{gt("gate.external.guideDirect")}</li>
            <li>{gt("gate.external.guideNoGroup")}</li>
            <li>{gt("gate.external.guideSpecFile", { id: gateway.id })}</li>
          </ul>
        </ConfigSectionCard>
      </div>
    </div>
  );
}
