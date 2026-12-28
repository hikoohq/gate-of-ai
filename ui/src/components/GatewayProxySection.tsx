import { useCallback, useId, useMemo } from "react";
import {
  Button,
  ConfigSectionCard,
  Field,
  Select,
  useUiBridge,
  useUiLocale,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import type { RevealProxyAuthResult } from "../gateway-cards.js";
import type { GatewayDraft, GatewayListItem } from "../gateway-draft.js";
import { gt } from "../i18n.js";
import {
  PROXY_NODE_DIRECT,
  PROXY_NODE_SYSTEM,
  egressPreviewRuleText,
  formatProxyNodeSelectLabel,
  proxyNodeLabel,
  resolveEgressPreview,
  resolvePastedInputValue,
  splitProxyUrlCredentials,
  type NetworkRoutingConfig,
} from "../network-types.js";
import type { DraftUpdater } from "./GatewayConnectionAuthForm.js";
import { ProxyCredentialsFields } from "./ProxyCredentialsFields.js";

export interface GatewayProxySectionProps {
  active: boolean;
  secretResetTick: number;
  creating: boolean;
  dirty?: boolean;
  selected?: GatewayListItem;
  draft: GatewayDraft;
  routing: NetworkRoutingConfig;
  onDraftChange: DraftUpdater;
  onOpenGlobalProxy: () => void;
}

const VALUE_RULE = "__rule__";
const VALUE_DIRECT = "__direct__";
const VALUE_CUSTOM = "__legacy_custom__";
const NODE_PREFIX = "node:";

export function GatewayProxySection({
  active,
  secretResetTick,
  creating,
  dirty = false,
  selected,
  draft,
  routing,
  onDraftChange,
  onOpenGlobalProxy,
}: GatewayProxySectionProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const idPrefix = useId();
  const selectedId = selected?.id;

  const revealProviderProxy = useCallback(async (): Promise<RevealProxyAuthResult> => {
    if (!bridge || !selectedId) return { configured: false, username: null, password: null };
    return bridge.invoke<RevealProxyAuthResult>("gateways.secret.reveal", { id: selectedId, kind: "proxy" });
  }, [bridge, selectedId]);

  const matchedPreview = useMemo(
    () => resolveEgressPreview(draft.upstreamUrl, routing),
    [draft.upstreamUrl, routing],
  );
  const defaultModeHint = useMemo(() => {
    void locale;
    if (matchedPreview.status === "unknown") {
      return gt("gate.proxySec.hintUnknownUpstream");
    }
    const matchedNodeText = proxyNodeLabel(matchedPreview.nodeId, routing.nodes);
    const ruleText = egressPreviewRuleText(matchedPreview);
    return ruleText
      ? gt("gate.proxySec.hintMatched", { rule: ruleText, node: matchedNodeText })
      : gt("gate.proxySec.hintFallback", { node: matchedNodeText });
  }, [locale, matchedPreview, routing.nodes]);

  const selectValue =
    draft.proxyMode === "direct"
      ? VALUE_DIRECT
      : draft.proxyMode === "node" && draft.proxyNodeId
        ? `${NODE_PREFIX}${draft.proxyNodeId}`
        : draft.proxyMode === "custom"
          ? VALUE_CUSTOM
          : VALUE_RULE;

  const options = useMemo<SelectOptionItem[]>(() => {
    const list: SelectOptionItem[] = [
      { value: VALUE_RULE, label: gt("gate.proxySec.optRule") },
      { value: VALUE_DIRECT, label: gt("gate.net.direct") },
      { value: `${NODE_PREFIX}${PROXY_NODE_SYSTEM}`, label: gt("gate.net.system") },
      ...routing.nodes
        .filter((n) => n.enabled !== false)
        .map((n) => ({
          value: `${NODE_PREFIX}${n.id}`,
          label: formatProxyNodeSelectLabel(n),
        })),
    ];
    if (draft.proxyMode === "node" && draft.proxyNodeId && draft.proxyNodeId !== PROXY_NODE_SYSTEM && draft.proxyNodeId !== PROXY_NODE_DIRECT) {
      const matchedNode = routing.nodes.find((n) => n.id === draft.proxyNodeId);
      if (!matchedNode) {
        list.push({
          value: `${NODE_PREFIX}${draft.proxyNodeId}`,
          label: gt("gate.proxySec.optDeleted", { id: draft.proxyNodeId }),
        });
      } else if (matchedNode.enabled === false) {
        list.push({
          value: `${NODE_PREFIX}${matchedNode.id}`,
          label: gt("gate.proxySec.optDisabled", { name: matchedNode.name }),
          disabled: true,
        });
      }
    }
    if (draft.proxyMode === "custom") {
      list.push({ value: VALUE_CUSTOM, label: gt("gate.proxySec.optLegacyCustom") });
    }
    return list;
  }, [draft.proxyMode, draft.proxyNodeId, locale, routing.nodes]);

  const handleSelectChange = (val: string) => {
    if (val === VALUE_RULE) {
      onDraftChange(
        (prev) => ({ ...prev, proxyMode: "default", proxyNodeId: "", proxyUsername: "", proxyPassword: "", clearProxyAuth: false }),
        { invalidateTest: true, bumpProxyCredSeq: true },
      );
      return;
    }
    if (val === VALUE_DIRECT || val === `${NODE_PREFIX}${PROXY_NODE_DIRECT}`) {
      onDraftChange(
        (prev) => ({ ...prev, proxyMode: "direct", proxyNodeId: "", proxyUsername: "", proxyPassword: "", clearProxyAuth: false }),
        { invalidateTest: true, bumpProxyCredSeq: true },
      );
      return;
    }
    if (val.startsWith(NODE_PREFIX)) {
      const nodeId = val.slice(NODE_PREFIX.length);
      onDraftChange(
        (prev) => ({ ...prev, proxyMode: "node", proxyNodeId: nodeId, proxyUsername: "", proxyPassword: "", clearProxyAuth: false }),
        { invalidateTest: true, bumpProxyCredSeq: true },
      );
      return;
    }
    onDraftChange(
      (prev) => ({ ...prev, proxyMode: "custom", proxyNodeId: "" }),
      { invalidateTest: true, bumpProxyCredSeq: true },
    );
  };

  return (
    <ConfigSectionCard
      title={gt("gate.proxySec.title")}
      dirty={dirty}
    >
      <div className="sp-form">
        <Field
          label={gt("gate.proxySec.nodeLabel")}
          htmlFor={`${idPrefix}-proxy-node`}
          hint={draft.proxyMode === "default" ? defaultModeHint : gt("gate.proxySec.hintPinned")}
        >
          <div className="gate-inline-select-row">
            <Select
              id={`${idPrefix}-proxy-node`}
              ariaLabel={gt("gate.proxySec.nodeLabel")}
              options={options}
              value={selectValue}
              onChange={handleSelectChange}
            />
            <Button size="small" variant="quiet" onClick={onOpenGlobalProxy}>
              {gt("gate.proxySec.managePool")}
            </Button>
          </div>
        </Field>

        {draft.proxyMode === "custom" && (
          <>
            <Field
              label={gt("gate.proxySec.legacyUrlLabel")}
              htmlFor={`${idPrefix}-proxy-url`}
              required
              hint={gt("gate.proxySec.legacyUrlHint")}
            >
              <input
                id={`${idPrefix}-proxy-url`}
                className="sp-input sp-input--mono"
                name="proxyUrl"
                value={draft.proxyUrl}
                placeholder={gt("gate.proxySec.legacyUrlPh")}
                onChange={(event) => {
                  const raw = event.target.value;
                  onDraftChange((prev) => ({ ...prev, proxyUrl: raw }), { invalidateTest: true });
                }}
                onPaste={(event) => {
                  const pasted = event.clipboardData?.getData("text");
                  if (!pasted) return;
                  const nextRaw = resolvePastedInputValue(
                    draft.proxyUrl,
                    pasted,
                    event.currentTarget.selectionStart,
                    event.currentTarget.selectionEnd,
                  );
                  const split = splitProxyUrlCredentials(nextRaw);
                  if (!split || !(split.username || split.password)) return;
                  event.preventDefault();
                  onDraftChange(
                    (prev) => ({
                      ...prev,
                      proxyUrl: split.cleanUrl,
                      proxyUsername: split.username ?? prev.proxyUsername,
                      proxyPassword: split.password ?? prev.proxyPassword,
                      clearProxyAuth: false,
                    }),
                    { invalidateTest: true, bumpProxyCredSeq: true },
                  );
                }}
                onBlur={() => {
                  const split = splitProxyUrlCredentials(draft.proxyUrl);
                  if (!split || !(split.username || split.password)) return;
                  onDraftChange(
                    (prev) => ({
                      ...prev,
                      proxyUrl: split.cleanUrl,
                      proxyUsername: split.username ?? prev.proxyUsername,
                      proxyPassword: split.password ?? prev.proxyPassword,
                      clearProxyAuth: false,
                    }),
                    { invalidateTest: true, bumpProxyCredSeq: true },
                  );
                }}
              />
            </Field>

            <ProxyCredentialsFields
              scope="provider"
              configured={!creating && Boolean(selected?.proxyAuthConfigured)}
              active={active}
              revealKey={selected?.id ?? ""}
              resetTick={secretResetTick}
              onReveal={!creating && selected?.id ? revealProviderProxy : undefined}
              value={draft}
              onChange={(changes) =>
                onDraftChange(
                  (previous) => ({ ...previous, ...changes }),
                  { invalidateTest: true, bumpProxyCredSeq: true },
                )
              }
            />
          </>
        )}
      </div>
    </ConfigSectionCard>
  );
}
