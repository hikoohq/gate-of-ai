import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import { PopoverPortal, useAnchoredPopover, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { formatProviderAdapterDisplayName, type ProviderAdapterInfo } from "../gateway-draft.js";
import { gt } from "../i18n.js";

const PROTOCOL_SHORT: Record<GatewayProtocol, string> = {
  "openai-chat": "Chat",
  "openai-responses": "Responses",
  "anthropic-messages": "Anthropic",
};

interface AdapterOption {
  value: string;
  label: string;
  description: string;
  isLocal?: boolean;
  searchExtra?: string;
}

export interface AdapterSelectorProps {
  adapters: ProviderAdapterInfo[];
  value: string;
  disabled?: boolean;
  onChange: (adapterId: string) => void;
  onCreateLocalAdapter?: () => void;
  onManageLocalAdapters?: () => void;
}

export function AdapterSelector({
  adapters,
  value,
  disabled = false,
  onChange,
  onCreateLocalAdapter,
  onManageLocalAdapters,
}: AdapterSelectorProps) {
  const locale = useUiLocale();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);
  const focusTriggerRef = useRef<(() => void) | null>(null);

  const handleClose = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => focusTriggerRef.current?.());
    }
  }, []);

  const { anchorRef, popoverRef, place } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(
    open,
    handleClose,
    { align: "start", offset: 4, matchWidth: true },
  );
  focusTriggerRef.current = () => anchorRef.current?.focus();

  const options = useMemo<AdapterOption[]>(() => {
    const quotaSuffix = (adapter: ProviderAdapterInfo): string => {
      if (adapter.quotaMode === "balance-api") return ` · ${gt("gate.adapter.quota.balanceApi")}`;
      if (adapter.quotaMode === "rate-limit-headers") return ` · ${gt("gate.adapter.quota.rateHeaders")}`;
      if (adapter.quotaMode === "manual-only") return ` · ${gt("gate.adapter.quota.manualOnly")}`;
      return "";
    };
    const customSearchTokens = `${gt("gate.adapter.customTag")} ${gt("gate.adapter.localTag")} custom local`;
    const items: AdapterOption[] = [
      { value: "", label: gt("gate.adapter.autoLabel"), description: gt("gate.adapter.autoDesc") },
      ...adapters.map((adapter) => ({
        value: adapter.id,
        label: formatProviderAdapterDisplayName(adapter),
        description: `${adapter.id} · ${adapter.supportedProtocols.map((p) => PROTOCOL_SHORT[p] ?? p).join(" / ")}${quotaSuffix(adapter)}`,
        isLocal: adapter.source === "local",
        searchExtra: `${adapter.name} ${adapter.description ?? ""} ${adapter.source === "local" ? customSearchTokens : ""}`,
      })),
    ];
    if (value && !items.some((item) => item.value === value)) {
      items.push({
        value,
        label: gt("gate.adapter.uninstalled", { id: value }),
        description: gt("gate.adapter.missingDesc"),
      });
    }
    return items;
  }, [adapters, locale, value]);

  const selected = options.find((opt) => opt.value === value) ?? options[0];

  const filtered = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    if (!q) return options;
    return options.filter((opt) =>
      `${opt.label} ${opt.value} ${opt.description} ${opt.searchExtra ?? ""}`.toLocaleLowerCase().includes(q),
    );
  }, [options, query]);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => {
      searchRef.current?.focus();
      place();
    });
  }, [open, place]);

  useEffect(() => {
    if (open) place();
  }, [open, filtered.length, place]);

  const selectedTitle = `${selected.label} · ${selected.description}`;

  return (
    <div className={`gate-adapter-select${open ? " is-open" : ""}`}>
      <button
        ref={anchorRef}
        type="button"
        className="sp-input gate-adapter-trigger"
        role="combobox"
        aria-label={gt("gate.conn.adapter.label")}
        aria-expanded={open}
        aria-haspopup="listbox"
        title={selectedTitle}
        disabled={disabled}
        onClick={() => {
          if (disabled) return;
          setQuery("");
          setOpen((prev) => !prev);
        }}
      >
        <span className="gate-adapter-trigger-text">
          <span className="gate-adapter-trigger-label">{selected.label}</span>
          {selected.isLocal && (
            <span className="gate-adapter-source-pill">{gt("gate.adapter.customTag")}</span>
          )}
          <span className="gate-adapter-trigger-desc">{selected.description}</span>
        </span>
        <span className="gate-adapter-caret" aria-hidden="true">▾</span>
      </button>

      {open && (
        <PopoverPortal>
          <div ref={popoverRef} className="paper-popover gate-adapter-popover">
            <input
              ref={searchRef}
              className="sp-input sp-input--mono gate-adapter-search"
              value={query}
              placeholder={gt("gate.adapter.searchPh")}
              onChange={(event) => setQuery(event.target.value)}
            />
            <div className="gate-adapter-listbox" role="listbox" aria-label={gt("gate.adapter.listAria")}>
              {filtered.length === 0 ? (
                <p className="sld-list-empty">{gt("gate.adapter.empty")}</p>
              ) : (
                filtered.map((opt) => {
                  const isSelected = opt.value === value;
                  const optionTitle = `${opt.label} · ${opt.description}`;
                  return (
                    <button
                      key={opt.value || "__auto__"}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-adapter-value={opt.value}
                      title={optionTitle}
                      className={`gate-adapter-option${isSelected ? " is-selected" : ""}`}
                      onClick={() => {
                        setOpen(false);
                        if (opt.value !== value) onChange(opt.value);
                      }}
                    >
                      <span className="gate-adapter-option-title">
                        <span className="gate-adapter-option-label">{opt.label}</span>
                        {opt.isLocal && (
                          <span className="gate-adapter-source-pill">{gt("gate.adapter.customTag")}</span>
                        )}
                      </span>
                      <span className="gate-adapter-option-desc">{opt.description}</span>
                    </button>
                  );
                })
              )}
            </div>
            {(onCreateLocalAdapter || onManageLocalAdapters) && (
              <div className="gate-adapter-popover-foot">
                {onCreateLocalAdapter && (
                  <button
                    type="button"
                    className="gate-adapter-foot-btn is-primary"
                    data-action="adapter-selector-create"
                    onClick={() => {
                      setOpen(false);
                      onCreateLocalAdapter();
                    }}
                  >
                    {gt("gate.adapter.createAction")}
                  </button>
                )}
                {onManageLocalAdapters && (
                  <button
                    type="button"
                    className="gate-adapter-foot-btn"
                    data-action="adapter-selector-manage"
                    onClick={() => {
                      setOpen(false);
                      onManageLocalAdapters();
                    }}
                  >
                    {gt("gate.adapter.manageAction")}
                  </button>
                )}
              </div>
            )}
          </div>
        </PopoverPortal>
      )}
    </div>
  );
}
