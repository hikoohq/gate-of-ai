import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { GatewayRemoteModel, UiBridge } from "@hikoo-core/ai-law-contracts";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import { sound, type NoticeTone } from "@hikoo-core/ai-weaver-ui/react";
import type { GatewayCachedModels } from "../../src/contract.js";
import {
  GATEWAY_PROTOCOL_ORDER,
  PROTOCOL_SHORT,
  autoAssignRemoteModelsToDraft,
  buildGatewayPayload,
  canShareCatalogAcrossProtocols,
  errorText,
  pickRemoteModelDefaultToDraft,
  pickRemoteModelMappingToDraft,
  type GatewayDraft,
  type GatewayListItem,
  type GatewaysListResponse,
  type ProviderAdapterInfo,
} from "./gateway-draft.js";
import { gt } from "./i18n.js";
import {
  formatProbeFailureSummary,
  formatTestResultSummary,
  type GatewayTestResultView,
} from "./components/DiagnosticsUsageSection.js";
import type { DraftUpdater } from "./components/GatewayConnectionAuthForm.js";

export interface UseGatewayRemoteActionsParams {
  bridge: UiBridge | null;
  creating: boolean;
  draft: GatewayDraft;
  selected: GatewayListItem | undefined;
  adapters: readonly ProviderAdapterInfo[];
  locale: string;
  testing: boolean;
  creatingRef: MutableRefObject<boolean>;
  selectedRef: MutableRefObject<GatewayListItem | undefined>;
  draftRef: MutableRefObject<GatewayDraft>;
  testGenRef: MutableRefObject<number>;
  setTesting: Dispatch<SetStateAction<boolean>>;
  setTestingProtocol: Dispatch<SetStateAction<GatewayProtocol | null>>;
  setTestResult: Dispatch<SetStateAction<GatewayTestResultView | null>>;
  setSelected: Dispatch<SetStateAction<GatewayListItem | undefined>>;
  setListState: Dispatch<SetStateAction<GatewaysListResponse>>;
  setStatus: (text: string, isError?: boolean) => void;
  setActionNotice: (next: { tone: NoticeTone; text: string } | null) => void;
  pushToast: (item: { tone: NoticeTone; title?: string; text: string }) => void;
  refresh: (keepSelection?: boolean) => Promise<void>;
  handleDraftChange: DraftUpdater;
}

export function useGatewayRemoteActions({
  bridge,
  creating,
  draft,
  selected,
  adapters,
  locale,
  testing,
  creatingRef,
  selectedRef,
  draftRef,
  testGenRef,
  setTesting,
  setTestingProtocol,
  setTestResult,
  setSelected,
  setListState,
  setStatus,
  setActionNotice,
  pushToast,
  refresh,
  handleDraftChange,
}: UseGatewayRemoteActionsParams) {
  const handleTest = useCallback(async (protocol?: GatewayProtocol) => {
    if (!bridge || testing) return;
    const gen = ++testGenRef.current;
    const payload = buildGatewayPayload(draft, selected);
    setTesting(true);
    setTestingProtocol(protocol ?? null);
    setTestResult(null);
    setActionNotice(null);
    try {
      const result = await bridge.invoke<GatewayTestResultView>("gateways.test", {
        ...(!creating && selected ? { id: selected.id } : {}),
        ...(protocol ? { protocol } : {}),
        document: payload.document,
        ...(payload.apiKey ? { apiKey: payload.apiKey } : {}),
        ...(payload.proxyUsername ? { proxyUsername: payload.proxyUsername } : {}),
        ...(payload.proxyPassword ? { proxyPassword: payload.proxyPassword } : {}),
      });
      if (gen !== testGenRef.current) return;
      const viewResult: GatewayTestResultView = protocol ? { ...result, testedIngressProtocol: protocol } : result;
      const isRichTestTable = Boolean(
        result.groupResults || (result.protocolResults && result.protocolResults.length > 1),
      );
      setTestResult(isRichTestTable ? viewResult : null);
      pushToast(formatTestResultSummary(viewResult, locale));
      if (result.ok) {
        sound.play("chime");
      } else {
        const enabledRoutes = result.groupResults?.filter((r) => r.enabled);
        const anyProtoOk = result.protocolResults?.some((r) => r.ok);
        if (!anyProtoOk && (!enabledRoutes || enabledRoutes.length === 0 || enabledRoutes.every((r) => !r.ok))) {
          sound.play("thud");
        }
      }
      setStatus(
        result.ok
          ? gt("gate.ctrl.testPass", { ms: result.latencyMs })
          : gt("gate.ctrl.testFail", { reason: formatProbeFailureSummary(result).badge }),
        !result.ok,
      );
      await refresh(true);
    } catch (error) {
      if (gen !== testGenRef.current) return;
      const message = errorText(error);
      setStatus(message, true);
      setActionNotice({ tone: "error", text: message });
    } finally {
      if (gen === testGenRef.current) {
        setTesting(false);
        setTestingProtocol(null);
      }
    }
  }, [bridge, creating, draft, locale, pushToast, refresh, selected, setActionNotice, setStatus, setTestResult, setTesting, setTestingProtocol, testGenRef, testing]);

  const handleModelsFetched = useCallback((cached: GatewayCachedModels, protocol?: GatewayProtocol) => {
    const meta = { count: cached.count, fetchedAt: cached.fetchedAt, adapterId: cached.adapterId };
    const currentSelected = selectedRef.current;
    if (creatingRef.current || !currentSelected) return;
    const targetProto: GatewayProtocol = protocol ?? currentSelected.protocol ?? "openai-chat";
    const primaryProto: GatewayProtocol = currentSelected.protocol ?? "openai-chat";
    const sameBase = canShareCatalogAcrossProtocols(currentSelected, targetProto, primaryProto);
    const applyFetched = (gw: GatewayListItem, updateMetaOnDifferentBase: boolean): GatewayListItem => ({
      ...gw,
      cachedModelsByProtocol: { ...(gw.cachedModelsByProtocol ?? {}), [targetProto]: cached },
      ...(sameBase
        ? { cachedModels: cached, cachedModelsMeta: meta }
        : updateMetaOnDifferentBase
          ? { cachedModelsMeta: meta }
          : {}),
    });
    setSelected((prev) => {
      if (creatingRef.current || !prev || prev.id !== currentSelected.id) return prev;
      return applyFetched(prev, false);
    });
    setListState((prev) => ({
      ...prev,
      gateways: prev.gateways.map((g) => (g.id === currentSelected.id ? applyFetched(g, true) : g)),
    }));
  }, [creatingRef, selectedRef, setListState, setSelected]);

  const handlePickDefault = useCallback((model: GatewayRemoteModel, protocol?: GatewayProtocol) => {
    const currentDraft = draftRef.current;
    const fallbackProto = protocol ?? currentDraft.protocol;
    const currentAdapter = adapters.find((a) => a.id === currentDraft.adapter);
    const preview = pickRemoteModelDefaultToDraft(currentDraft, model, fallbackProto, currentAdapter);
    if (!preview.targetProtocol) return;
    const targetProto = preview.targetProtocol;
    if (preview.changed) {
      handleDraftChange(
        (prev) => pickRemoteModelDefaultToDraft(prev, model, fallbackProto, currentAdapter).draft,
        { invalidateTest: true },
      );
    }
    const redirected = targetProto !== fallbackProto;
    const msg = redirected
      ? gt("gate.ctrl.pickedDefaultRouted", { proto: PROTOCOL_SHORT[targetProto] ?? targetProto, model: model.id })
      : gt("gate.ctrl.pickedDefault", { model: model.id });
    setStatus(msg);
    if (redirected) pushToast({ tone: "ok", text: msg });
  }, [adapters, draftRef, handleDraftChange, pushToast, setStatus]);

  const handlePickMapping = useCallback((model: GatewayRemoteModel, protocol?: GatewayProtocol) => {
    const currentDraft = draftRef.current;
    const fallbackProto = protocol ?? currentDraft.protocol;
    const currentAdapter = adapters.find((a) => a.id === currentDraft.adapter);
    const preview = pickRemoteModelMappingToDraft(currentDraft, model, fallbackProto, currentAdapter);
    if (preview.status === "unsupported" || !preview.targetProtocol) return;
    const targetProto = preview.targetProtocol;
    const redirected = targetProto !== fallbackProto;
    if (preview.status === "exists" && !preview.newlyEnabled) {
      const msg = redirected
        ? gt("gate.ctrl.mappingExistsInProto", { proto: PROTOCOL_SHORT[targetProto] ?? targetProto, model: model.id })
        : gt("gate.ctrl.mappingExists", { model: model.id });
      setStatus(msg);
      if (redirected) pushToast({ tone: "info", text: msg });
      return;
    }
    handleDraftChange(
      (prev) => pickRemoteModelMappingToDraft(prev, model, fallbackProto, currentAdapter).draft,
      { invalidateTest: preview.status === "added" || preview.newlyEnabled },
    );
    const msg = redirected
      ? gt("gate.ctrl.pickedMappingRouted", { proto: PROTOCOL_SHORT[targetProto] ?? targetProto, model: model.id })
      : gt("gate.ctrl.pickedMapping", { model: model.id });
    setStatus(msg);
    if (redirected) pushToast({ tone: "ok", text: msg });
  }, [adapters, draftRef, handleDraftChange, pushToast, setStatus]);

  const handleAutoAssignModels = useCallback((models: readonly GatewayRemoteModel[]) => {
    const currentDraft = draftRef.current;
    const currentAdapter = adapters.find((a) => a.id === currentDraft.adapter);
    const result = autoAssignRemoteModelsToDraft(currentDraft, models, currentAdapter);
    if (result.changed) {
      handleDraftChange(
        (prev) => autoAssignRemoteModelsToDraft(prev, models, currentAdapter).draft,
        { invalidateTest: result.addedCount > 0 || result.enabledProtocols.length > 0 },
      );
    }
    const protoParts = GATEWAY_PROTOCOL_ORDER
      .filter((p) => result.byProtocol[p].total > 0)
      .map((p) => `${PROTOCOL_SHORT[p] ?? p} ${result.byProtocol[p].total}`);
    const sep = gt("gate.remote.listSep");
    const skippedParts: string[] = [];
    if (result.skippedUnsupportedCount > 0) {
      skippedParts.push(gt("gate.remote.autoAssignSkippedGemini", { count: result.skippedUnsupportedCount }));
    }
    if (result.skippedUnassignedCount > 0) {
      skippedParts.push(gt("gate.remote.autoAssignSkippedUndeclared", { count: result.skippedUnassignedCount }));
    }
    const skippedSuffix = skippedParts.length > 0
      ? gt("gate.remote.autoAssignSkippedSuffix", { items: skippedParts.join(sep) })
      : "";
    const toastMsg = {
      tone: (result.changed ? "ok" : "info") as "ok" | "info",
      title: result.changed ? gt("gate.remote.autoAssignTitle") : gt("gate.remote.autoAssignNoopTitle"),
      text: result.changed
        ? gt("gate.remote.autoAssignDone", {
            added: result.addedCount,
            updated: result.updatedCount,
            breakdown: protoParts.join(" / "),
            skipped: skippedSuffix,
          })
        : gt("gate.remote.autoAssignNoop", { skipped: skippedSuffix }),
    };
    setStatus(toastMsg.text, false);
    pushToast(toastMsg);
  }, [adapters, draftRef, handleDraftChange, pushToast, setStatus]);

  const collectRemoteDraft = useCallback(() => {
    const payload = buildGatewayPayload(draft, selected);
    return {
      ...(!creating && selected ? { id: selected.id } : {}),
      document: payload.document,
      ...(payload.apiKey ? { apiKey: payload.apiKey } : {}),
      ...(payload.proxyUsername ? { proxyUsername: payload.proxyUsername } : {}),
      ...(payload.proxyPassword ? { proxyPassword: payload.proxyPassword } : {}),
    };
  }, [creating, draft, selected]);

  return {
    handleTest,
    handleModelsFetched,
    handlePickDefault,
    handlePickMapping,
    handleAutoAssignModels,
    collectRemoteDraft,
  };
}
