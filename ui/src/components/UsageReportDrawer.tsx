import { useCallback, useEffect, useRef, useState } from "react";
import {
  Button,
  LightDialog,
  Notice,
  PaperSegmented,
  triggerBlobDownload,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import type {
  GatewayUsageFilters,
  GatewayUsageGroupBy,
  GatewayUsageRange,
  GatewayUsageReportFormat,
  GatewayUsageReportResult,
} from "../../../src/contract.js";
import { errorText } from "../gateway-draft.js";
import { gt } from "../i18n.js";

export interface UsageReportDrawerProps {
  open: boolean;
  range: GatewayUsageRange;
  fromDate?: string;
  toDate?: string;
  groupBy: Exclude<GatewayUsageGroupBy, "detail">;
  scopedGatewayId?: string;
  filters?: GatewayUsageFilters;
  onClose: () => void;
  onStatus: (text: string, isError?: boolean) => void;
}

const FORMATS: ReadonlyArray<{ value: GatewayUsageReportFormat; label: string }> = [
  { value: "markdown", label: "Markdown (.md)" },
  { value: "csv", label: "CSV (.csv)" },
  { value: "json", label: "JSON (.json)" },
];

export function UsageReportDrawer({
  open,
  range,
  fromDate,
  toDate,
  groupBy,
  scopedGatewayId,
  filters,
  onClose,
  onStatus,
}: UsageReportDrawerProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [format, setFormat] = useState<GatewayUsageReportFormat>("markdown");
  const [report, setReport] = useState<GatewayUsageReportResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState<GatewayUsageReportFormat | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  const reportParams = useCallback(
    (targetFormat: GatewayUsageReportFormat, exportDir?: string) => ({
      source: "gateway" as const,
      range,
      ...(range === "custom" && fromDate && toDate ? { fromDate, toDate } : {}),
      groupBy,
      ...(scopedGatewayId ? { gatewayId: scopedGatewayId } : {}),
      ...(filters?.workspaceId ? { workspaceId: filters.workspaceId } : {}),
      ...(filters?.workspacePath ? { workspacePath: filters.workspacePath } : {}),
      ...(filters?.identityId ? { identityId: filters.identityId } : {}),
      ...(filters?.memberId ? { memberId: filters.memberId } : {}),
      ...(filters?.model ? { model: filters.model } : {}),
      ...(filters?.targetId ? { targetId: filters.targetId } : {}),
      ...(filters?.externalKeyId ? { externalKeyId: filters.externalKeyId } : {}),
      format: targetFormat,
      ...(exportDir ? { exportDir } : {}),
    }),
    [filters, fromDate, groupBy, range, scopedGatewayId, toDate],
  );

  const loadPreview = useCallback(
    async (targetFormat: GatewayUsageReportFormat) => {
      if (!bridge) return;
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setLoadError(null);
      setReport(null);
      try {
        const res = await bridge.invoke<GatewayUsageReportResult>("gateway.usage.report", reportParams(targetFormat));
        if (seq === reqSeqRef.current) setReport(res);
      } catch (err) {
        if (seq === reqSeqRef.current) {
          setReport(null);
          setLoadError(errorText(err));
        }
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [bridge, reportParams],
  );

  useEffect(() => {
    if (!open) return;
    void loadPreview(format);
    return () => {
      reqSeqRef.current += 1;
    };
  }, [format, loadPreview, open]);

  const handleCopy = async () => {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(report.content);
      const label = format === "markdown" ? "Markdown" : format === "csv" ? "CSV" : "JSON";
      const msg = gt("gate.report.copied", { format: label });
      onStatus(msg);
      toast.push({ tone: "ok", text: msg });
    } catch (err) {
      const msg = gt("gate.report.copyFail", { err: errorText(err) });
      onStatus(msg, true);
      toast.push({ tone: "error", text: msg });
    }
  };

  const handleExport = async (targetFormat: GatewayUsageReportFormat) => {
    if (!bridge || exporting) return;
    setExporting(targetFormat);
    try {
      if (typeof bridge.chooseDirectory === "function") {
        const dir = await bridge.chooseDirectory({ title: gt("gate.report.chooseDir") });
        if (!dir) return;
        const res = await bridge.invoke<GatewayUsageReportResult>("gateway.usage.report", reportParams(targetFormat, dir));
        const msg = gt("gate.report.exportedMsg", { dest: res.savedPath ?? res.filename });
        onStatus(msg);
        toast.push({ tone: "ok", title: gt("gate.report.exportedTitle"), text: msg });
      } else {
        const res =
          report && report.format === targetFormat
            ? report
            : await bridge.invoke<GatewayUsageReportResult>("gateway.usage.report", reportParams(targetFormat));
        const mime =
          targetFormat === "csv"
            ? "text/csv;charset=utf-8"
            : targetFormat === "json"
              ? "application/json;charset=utf-8"
              : "text/markdown;charset=utf-8";
        triggerBlobDownload(res.filename, res.content, mime);
        const msg = gt("gate.report.downloadedMsg", { file: res.filename });
        onStatus(msg);
        toast.push({ tone: "ok", title: gt("gate.report.downloadedTitle"), text: msg });
      }
    } catch (err) {
      const msg = errorText(err);
      onStatus(msg, true);
      toast.push({ tone: "error", text: msg });
    } finally {
      setExporting(null);
    }
  };

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      size="lg"
      busy={Boolean(exporting)}
      eyebrow={gt("gate.report.eyebrow")}
      title={gt("gate.report.title")}
      footer={
        <>
          <Button size="small" disabled={Boolean(exporting)} onClick={onClose}>
            {gt("gate.common.close")}
          </Button>
          <Button size="small" data-action="copy-report" disabled={loading || !report} onClick={() => void handleCopy()}>
            {gt("gate.report.copyBtn")}
          </Button>
          <Button
            size="small"
            variant={format === "csv" ? "primary" : undefined}
            data-action="export-report-csv"
            busy={exporting === "csv"}
            disabled={loading || Boolean(exporting)}
            onClick={() => void handleExport("csv")}
          >
            {gt("gate.report.exportCsv")}
          </Button>
          <Button
            size="small"
            variant={format === "json" ? "primary" : undefined}
            data-action="export-report-json"
            busy={exporting === "json"}
            disabled={loading || Boolean(exporting)}
            onClick={() => void handleExport("json")}
          >
            {gt("gate.report.exportJson")}
          </Button>
          <Button
            size="small"
            variant={format === "markdown" ? "primary" : undefined}
            data-action="export-report-md"
            busy={exporting === "markdown"}
            disabled={loading || Boolean(exporting)}
            onClick={() => void handleExport("markdown")}
          >
            {gt("gate.report.exportMd")}
          </Button>
        </>
      }
    >
      <div className="sp-form">
        <Notice tone="info" text={gt("gate.report.info")} />

        <div className="gate-report-toolbar">
          <PaperSegmented
            role="group"
            size="small"
            ariaLabel={gt("gate.report.formatAria")}
            options={FORMATS}
            value={format}
            onChange={(next) => {
              setFormat(next);
            }}
          />
          {report && <span className="sp-meta sp-mono">{report.filename}</span>}
        </div>

        <pre className="gate-report-preview" aria-label={gt("gate.report.previewAria")}>
          {loading ? gt("gate.report.loading") : (report?.content ?? loadError ?? "")}
        </pre>
      </div>
    </LightDialog>
  );
}
