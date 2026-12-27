import { memo, type RefObject } from "react";
import { AdvancedSection, Button, StatusBadge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { gt } from "../i18n.js";
import {
  formatProxyNodeAddress,
  formatProxyProtocolBadge,
  formatProxyXraySummary,
  type ProxyNode,
  type ProxyNodeProbeResult,
} from "../network-types.js";

export interface ProxyNodeProbeState {
  busy: boolean;
  result?: ProxyNodeProbeResult;
  missingKernel?: boolean;
}

export interface ProxyNodeRowActions {
  probe: (nodeId: string) => void;
  enable?: (nodeId: string) => void;
  edit: (node: ProxyNode, opener: HTMLElement) => void;
  remove: (node: ProxyNode) => void;
}

interface ProxyNodeRowProps {
  node: ProxyNode;
  tags?: readonly string[];
  probe?: ProxyNodeProbeState;
  saved: boolean;
  probeDisabledTitle?: string;
  probingAll: boolean;
  locked: boolean;
  /** Always the newest handlers; the ref itself never changes, so one probe result redraws one row. */
  actions: RefObject<ProxyNodeRowActions | null>;
}

function ProbeBadge({ probe }: { probe?: ProxyNodeProbeState }) {
  if (!probe) return null;
  if (probe.busy) return <StatusBadge tone="working">{gt("gate.proxyTab.probing")}</StatusBadge>;
  if (probe.missingKernel) {
    return (
      <span title={probe.result?.error}>
        <StatusBadge tone="waiting">{gt("gate.proxyTab.probeMissingKernel")}</StatusBadge>
      </span>
    );
  }
  if (probe.result?.ok) {
    return <StatusBadge tone="ok">{`${probe.result.latencyMs ?? 0} ms`}</StatusBadge>;
  }
  return (
    <span title={probe.result?.error}>
      <StatusBadge tone="error">
        {probe.result?.error ? gt("gate.proxyTab.probeFail") : gt("gate.proxyTab.probeUnreachable")}
      </StatusBadge>
    </span>
  );
}

export const ProxyNodeRow = memo(function ProxyNodeRow({
  node,
  tags,
  probe,
  saved,
  probeDisabledTitle,
  probingAll,
  locked,
  actions,
}: ProxyNodeRowProps) {
  useUiLocale();
  const protoBadge = formatProxyProtocolBadge(node);
  const xraySummary = formatProxyXraySummary(node);
  const isDisabled = node.enabled === false;
  return (
    <div className={`gate-node-row${isDisabled ? " is-disabled" : ""}`}>
      <div className="gate-node-main">
        <div className="gate-node-title">
          <strong className="gate-node-name">{node.name}</strong>
          {isDisabled && <StatusBadge tone="idle">{gt("gate.proxyTab.nodeDisabledBadge")}</StatusBadge>}
          {protoBadge && (
            <span className="gate-badge gate-badge--encrypted">{protoBadge}</span>
          )}
          <code className="sp-mono gate-node-addr">{formatProxyNodeAddress(node)}</code>
          {node.hasAuth && <StatusBadge tone="ok">{gt("gate.proxyTab.vaultAuthBadge")}</StatusBadge>}
          <ProbeBadge probe={probe} />
        </div>
        {xraySummary && (
          <div data-proxy-advanced="node-xray">
            <AdvancedSection
              title={gt("gate.proxyTab.advancedParamsSummary")}
              emptySummary={protoBadge || node.protocol.toUpperCase()}
              summaryItems={[]}
            >
              <span className="sp-meta sp-mono gate-node-xray-meta">{xraySummary}</span>
            </AdvancedSection>
          </div>
        )}
        {tags && tags.length > 0 && (
          <div className="sp-tags" aria-label={gt("gate.proxyTab.nodeTagsAria")}>
            {tags.map((t) => (
              <span className="sp-tag sp-tag--user" key={t}>{t}</span>
            ))}
          </div>
        )}
      </div>
      <div className="gate-node-actions">
        {isDisabled && (
          <Button
            size="small"
            variant="primary"
            data-action="enable-proxy-node"
            data-node-id={node.id}
            disabled={locked}
            onClick={() => actions.current?.enable?.(node.id)}
          >
            {gt("gate.proxyTab.enableNodeBtn")}
          </Button>
        )}
        <Button
          size="small"
          variant="quiet"
          data-action="probe-one-node"
          data-node-id={node.id}
          disabled={!saved || probingAll || Boolean(probe?.busy)}
          aria-busy={Boolean(probe?.busy) || undefined}
          title={!saved ? (probeDisabledTitle || gt("gate.proxyTab.probeNeedSave")) : undefined}
          onClick={() => actions.current?.probe(node.id)}
        >
          {probe?.busy ? gt("gate.proxyTab.probing") : gt("gate.proxyTab.probeBtn")}
        </Button>
        <Button size="small" variant="quiet" disabled={locked} onClick={(e) => actions.current?.edit(node, e.currentTarget)}>
          {gt("gate.common.edit")}
        </Button>
        <Button size="small" variant="danger" disabled={locked} onClick={() => actions.current?.remove(node)}>
          {gt("gate.common.delete")}
        </Button>
      </div>
    </div>
  );
});
