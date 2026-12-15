import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import {
  GATEWAY_AUTH_CHANGED_EVENT,
  type GatewayAuthStartResult,
  type GatewayAuthState,
  type GatewayAuthStatus,
} from "@hikoo-core/ai-law-contracts";
import { useUiBridge, useUiEvent, type NoticeTone } from "@hikoo-core/ai-weaver-ui/react";
import { errorText, type GatewayListItem, type GatewaysListResponse } from "./gateway-draft.js";
import { gt } from "./i18n.js";

export type SubscriptionBusyAction = "start" | "cancel" | "logout" | null;

export interface UseGatewaySubscriptionOptions {
  selected?: GatewayListItem;
  creating: boolean;
  editorGen: number;
  creatingRef: MutableRefObject<boolean>;
  dirtyRef: MutableRefObject<boolean>;
  setListState: Dispatch<SetStateAction<GatewaysListResponse>>;
  setSelected: Dispatch<SetStateAction<GatewayListItem | undefined>>;
  setStatus: (text: string, isError?: boolean) => void;
  setActionNotice: (notice: { tone: NoticeTone; text: string } | null) => void;
}

function authStatusIsAuthorized(status: GatewayAuthStatus): boolean {
  return status.supported && status.state === "logged-in" && status.reason !== "SUBSCRIPTION_SCOPE_MISSING";
}

export function useGatewaySubscription({
  selected,
  creating,
  editorGen,
  creatingRef,
  dirtyRef,
  setListState,
  setSelected,
  setStatus,
  setActionNotice,
}: UseGatewaySubscriptionOptions) {
  const bridge = useUiBridge();
  const [authStatus, setAuthStatus] = useState<GatewayAuthStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<SubscriptionBusyAction>(null);
  const [warning, setWarning] = useState<string | null>(null);

  const reqGenRef = useRef(0);
  const activeId = !creating && selected?.entryKind !== "group" && selected?.authMode === "subscription"
    ? selected.id
    : undefined;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;

  const syncAuthorized = useCallback((gatewayId: string, authorized: boolean) => {
    setListState((prev) => ({
      ...prev,
      gateways: prev.gateways.map((gw) => (gw.id === gatewayId ? { ...gw, subscriptionAuthorized: authorized } : gw)),
    }));
    setSelected((prev) => (!creatingRef.current && prev?.id === gatewayId ? { ...prev, subscriptionAuthorized: authorized } : prev));
  }, [creatingRef, setListState, setSelected]);

  const fetchStatus = useCallback(async (gatewayId: string): Promise<GatewayAuthStatus | null> => {
    if (!bridge) return null;
    const gen = ++reqGenRef.current;
    setLoading(true);
    try {
      const status = await bridge.invoke<GatewayAuthStatus>("gateways.subscription.status", { id: gatewayId });
      if (gen !== reqGenRef.current || activeIdRef.current !== gatewayId) return null;
      setAuthStatus(status);
      if (status.supported) syncAuthorized(gatewayId, authStatusIsAuthorized(status));
      return status;
    } catch {
      if (gen !== reqGenRef.current || activeIdRef.current !== gatewayId) return null;
      setAuthStatus(null);
      return null;
    } finally {
      if (gen === reqGenRef.current) setLoading(false);
    }
  }, [bridge, syncAuthorized]);

  useEffect(() => {
    reqGenRef.current += 1;
    setBusyAction(null);
    setWarning(null);
    if (!activeId) {
      setAuthStatus(null);
      setLoading(false);
      return;
    }
    void fetchStatus(activeId);
  }, [activeId, editorGen, selected?.diskDigest, fetchStatus]);

  useUiEvent<{ gatewayId?: unknown; state?: GatewayAuthState; reason?: unknown }>(
    GATEWAY_AUTH_CHANGED_EVENT,
    (payload) => {
      if (!payload || typeof payload !== "object" || typeof payload.gatewayId !== "string") return;
      const { gatewayId, state, reason } = payload;
      if (gatewayId === activeIdRef.current) {
        if (reason === "LOGIN_FAILED") {
          setStatus(gt("gate.sub.ev.failedStatus"), true);
          setActionNotice({ tone: "error", text: gt("gate.sub.ev.failedNotice") });
          void fetchStatus(gatewayId);
          return;
        }
        if (reason === "LOGIN_TIMEOUT") {
          setStatus(gt("gate.sub.ev.timeoutStatus"), true);
          setActionNotice({ tone: "warn", text: gt("gate.sub.ev.timeoutNotice") });
          void fetchStatus(gatewayId);
          return;
        }
        void fetchStatus(gatewayId).then((status) => {
          if (!status || activeIdRef.current !== gatewayId || state !== "logged-in") return;
          if (status.reason === "SUBSCRIPTION_SCOPE_MISSING") {
            const msg = gt("gate.sub.ev.scopeNotice");
            setStatus(msg, true);
            setActionNotice({ tone: "warn", text: msg });
          } else if (authStatusIsAuthorized(status)) {
            setWarning(null);
            setStatus(gt("gate.sub.ev.okStatus"));
            setActionNotice({ tone: "ok", text: gt("gate.sub.ev.okNotice") });
          }
        });
      } else if (state === "logged-out" || state === "expired") {
        syncAuthorized(gatewayId, false);
      } else if (state === "logged-in") {
        syncAuthorized(gatewayId, reason !== "SUBSCRIPTION_SCOPE_MISSING");
      }
    },
  );

  const runAction = useCallback(async (action: Exclude<SubscriptionBusyAction, null>, work: (id: string) => Promise<void>) => {
    const id = activeIdRef.current;
    if (!bridge || !id || busyAction) return;
    if (action === "start" && dirtyRef.current) {
      const msg = gt("gate.sub.ev.dirtyBlock");
      setStatus(msg, true);
      setActionNotice({ tone: "warn", text: msg });
      return;
    }
    setBusyAction(action);
    setActionNotice(null);
    try {
      await work(id);
      if (activeIdRef.current === id) await fetchStatus(id);
    } catch (error) {
      if (activeIdRef.current === id) {
        const message = errorText(error);
        setStatus(message, true);
        setActionNotice({ tone: "error", text: message });
      }
    } finally {
      if (activeIdRef.current === id) setBusyAction(null);
    }
  }, [bridge, busyAction, dirtyRef, fetchStatus, setActionNotice, setStatus]);

  const handleStart = useCallback(() => runAction("start", async (id) => {
    const res = await bridge!.invoke<GatewayAuthStartResult>("gateways.subscription.start", { id });
    if (activeIdRef.current !== id) return;
    const notIsolated = res.warnings?.some((w) => w.code === "BROWSER_NOT_ISOLATED");
    setWarning(notIsolated ? gt("gate.sub.ev.notIsolated") : null);
    setStatus(gt("gate.sub.ev.openedBrowser"));
  }), [bridge, runAction, setStatus]);

  const handleCancel = useCallback(() => runAction("cancel", async (id) => {
    await bridge!.invoke("gateways.subscription.cancel", { id });
    if (activeIdRef.current !== id) return;
    setWarning(null);
    setStatus(gt("gate.sub.ev.canceled"));
  }), [bridge, runAction, setStatus]);

  const handleLogout = useCallback(() => runAction("logout", async (id) => {
    await bridge!.invoke("gateways.subscription.logout", { id });
    syncAuthorized(id, false);
    if (activeIdRef.current !== id) return;
    setWarning(null);
    setStatus(gt("gate.sub.ev.loggedOutStatus"));
    setActionNotice({ tone: "ok", text: gt("gate.sub.ev.loggedOutNotice") });
  }), [bridge, runAction, setActionNotice, setStatus, syncAuthorized]);

  const resetSubscriptionUi = useCallback(() => {
    reqGenRef.current += 1;
    setAuthStatus(null);
    setLoading(false);
    setBusyAction(null);
    setWarning(null);
  }, []);

  return {
    subscriptionStatus: authStatus,
    subscriptionLoading: loading,
    subscriptionBusy: busyAction,
    subscriptionWarning: warning,
    handleSubscriptionStart: handleStart,
    handleSubscriptionCancel: handleCancel,
    handleSubscriptionLogout: handleLogout,
    resetSubscriptionUi,
  };
}
