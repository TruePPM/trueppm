/**
 * Owns the schedule-export dialog's state machine and the client-side render
 * pipeline (issue 1438, ADR-0233). Keeps `ScheduleView` thin: it renders the
 * button, the dialog, and the off-screen print surface from this hook's return.
 *
 * Pure client-side (ADR-0188): no API, no dispatch. The options thread into the
 * SAME `buildSchedulePrintData` + `SchedulePrintLayout` + `exportSchedulePdf`
 * pipeline — parameters, never a divergent path.
 */
import axios from 'axios';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ApiSprint, Task, TaskLink, MonteCarloResult } from '@/types';
import { fmtUtcLong } from '@/lib/formatUtcDate';
import { buildSchedulePrintData, type SchedulePrintData } from './schedulePrintData';
import {
  exportSchedulePdf,
  scheduledPdfFileName,
  type ExportProgress,
  type ExportResult,
} from './exportSchedulePdf';
import {
  DEFAULT_EXPORT_OPTIONS,
  estimateRenderMs,
  type ScheduleExportOptions,
} from './exportOptions';
import type { ReportFacts } from './reportFacts';
import { buildSteeringModel, type SteeringModel, type SteeringSnapshot } from './steeringSnapshot';

export type ExportPhase = 'configuring' | 'generating' | 'success' | 'error';

/** Inclusive ISO date window derived from the live timeline viewport. */
export interface VisibleWindow {
  start: string;
  end: string;
}

export interface ExportBlock {
  reason: string;
  short: string;
}

interface UseScheduleExportArgs {
  projectName: string;
  projectKey: string | null;
  workspaceUrl: string | null;
  userName: string | null;
  tasks: Task[];
  links: TaskLink[];
  /** Project sprints — label the "Unscheduled — Planned Work" groups (#1799). */
  sprints?: ApiSprint[];
  forecast: MonteCarloResult | null;
  /** The project's data date (status date, else today); absent → the dialog-open day. */
  dataDate?: string;
  /** The active baseline's name for the masthead provenance block. */
  baselineName?: string | null;
  /** Snapshot the currently-visible [start,end] ISO window; null when unavailable. */
  getVisibleWindow: () => VisibleWindow | null;
  /** Whether the "Visible window" range option can be offered (engine rendered). */
  visibleWindowAvailable: boolean;
  /** Seed the export's arrow toggle from the in-app Chart menu so export is
   *  WYSIWYG on open — hidden dependency lines stay hidden (#2097). Undefined
   *  leaves the default (arrows on). The user can still override in the dialog. */
  initialArrows?: boolean;
  /** Reads the "Steering snapshot" preset's saved server data (#2417). */
  loadSteering: () => Promise<SteeringSnapshot>;
  /** Server reads Layout B prints (issue 1439); absent → those cells print "—". */
  loadReportFacts?: () => Promise<ReportFacts>;
  /**
   * Replaces the project projection — the program export (issue 1292) builds the
   * same print model from its own already-redacted payload.
   */
  buildData?: (options: ScheduleExportOptions, generatedAtIso: string) => SchedulePrintData;
  /** Option defaults that differ per surface. */
  initialOptions?: Partial<ScheduleExportOptions>;
  /**
   * Why the schedule cannot be exported yet, or null/absent when it can (#3382): the
   * PDF draws dependency arrows and row fields that are not loaded at first paint.
   * `reason` is the sentence; `short` fits in a menu label.
   */
  blocked?: ExportBlock | null;
}

export interface UseScheduleExportReturn {
  open: boolean;
  canExport: boolean;
  /** Set while the data the PDF draws is still loading, or failed to (#3382). */
  blocked: ExportBlock | null;
  visibleWindowAvailable: boolean;
  phase: ExportPhase;
  options: ScheduleExportOptions;
  setOption: <K extends keyof ScheduleExportOptions>(
    key: K,
    value: ScheduleExportOptions[K],
  ) => void;
  /** Post-filter activity count for the footer read-out + render estimate. */
  filteredCount: number;
  estimateMs: number;
  progress: ExportProgress | null;
  result: ExportResult | null;
  error: string | null;
  openDialog: () => void;
  closeDialog: () => void;
  startExport: () => void;
  /** Cancel an in-flight generation (aborts between bands, nothing saved) and close. */
  cancel: () => void;
  /** "Export again…" — back to the options from success/error. */
  reset: () => void;
  openInViewer: () => void;
  // Off-screen print surface, rendered by ScheduleView only while generating.
  printSurfaceMounted: boolean;
  printRef: RefObject<HTMLDivElement | null>;
  printData: SchedulePrintData;
  printDataDate: string;
  /** Set only while a steering snapshot is being rendered. */
  steering: SteeringModel | null;
  /** Set only while a Layout B report is being rendered. */
  reportFacts: ReportFacts | null;
}

export function useScheduleExport(args: UseScheduleExportArgs): UseScheduleExportReturn {
  const {
    projectName,
    projectKey,
    workspaceUrl,
    userName,
    tasks,
    links,
    sprints,
    forecast,
    dataDate,
    baselineName,
    getVisibleWindow,
    visibleWindowAvailable,
    initialArrows,
    loadSteering,
    loadReportFacts,
    buildData,
    initialOptions,
    blocked = null,
  } = args;

  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<ExportPhase>('configuring');
  const [options, setOptions] = useState<ScheduleExportOptions>(() => ({
    ...DEFAULT_EXPORT_OPTIONS,
    ...initialOptions,
  }));
  const [openedAtIso, setOpenedAtIso] = useState('');
  const [visibleWindow, setVisibleWindow] = useState<VisibleWindow | null>(null);
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<SteeringSnapshot | null>(null);
  const [reportFacts, setReportFacts] = useState<ReportFacts | null>(null);

  const printRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const blobUrlRef = useRef<string | null>(null);

  const canExport = tasks.length > 0 && !blocked;

  const setOption = useCallback<UseScheduleExportReturn['setOption']>((key, value) => {
    setOptions((prev) => ({ ...prev, [key]: value }));
  }, []);

  const revokeBlob = useCallback(() => {
    if (blobUrlRef.current) {
      try {
        URL.revokeObjectURL(blobUrlRef.current);
      } catch {
        /* jsdom / already revoked */
      }
      blobUrlRef.current = null;
    }
  }, []);

  const openDialog = useCallback(() => {
    if (!canExport) return;
    setOpenedAtIso(new Date().toISOString());
    setVisibleWindow(getVisibleWindow());
    // If the viewport window can't be derived, force Full so the dialog never
    // opens on an un-satisfiable "Visible window" selection. Seed the arrow
    // toggle from the in-app Chart menu so the export opens WYSIWYG (#2097).
    setOptions((prev) => ({
      ...prev,
      range: visibleWindowAvailable ? prev.range : 'full',
      includeArrows: initialArrows ?? prev.includeArrows,
    }));
    setProgress(null);
    setResult(null);
    setError(null);
    setPhase('configuring');
    setOpen(true);
  }, [canExport, getVisibleWindow, visibleWindowAvailable, initialArrows]);

  const closeDialog = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    revokeBlob();
    setOpen(false);
    setPhase('configuring');
    setProgress(null);
    setResult(null);
    setError(null);
  }, [revokeBlob]);

  const startExport = useCallback(() => {
    setSnapshot(null);
    setReportFacts(null);
    setError(null);
    setResult(null);
    setProgress({ phase: 'rasterize', done: 0, total: 1 });
    setPhase('generating');
  }, []);

  const cancel = useCallback(() => {
    // closeDialog aborts the in-flight controller; nothing reaches disk.
    closeDialog();
  }, [closeDialog]);

  const reset = useCallback(() => {
    revokeBlob();
    setResult(null);
    setError(null);
    setProgress(null);
    setPhase('configuring');
  }, [revokeBlob]);

  const openInViewer = useCallback(() => {
    if (result?.blobUrl) window.open(result.blobUrl, '_blank', 'noopener,noreferrer');
  }, [result]);

  // Revoke any lingering blob URL on unmount.
  useEffect(() => () => revokeBlob(), [revokeBlob]);

  const printDataDate = dataDate ?? openedAtIso;

  const printData = useMemo(
    () =>
      buildData?.(options, openedAtIso || new Date().toISOString()) ??
      buildSchedulePrintData({
        projectName: projectName || 'Schedule',
        projectKey,
        workspaceUrl,
        tasks,
        links,
        sprints,
        forecast,
        userName,
        baselineLabel: baselineName ? `Baseline: ${baselineName}` : null,
        generatedAtLabel: fmtUtcLong(openedAtIso || new Date().toISOString()),
        windowStart: options.range === 'visible' ? (visibleWindow?.start ?? null) : null,
        windowEnd: options.range === 'visible' ? (visibleWindow?.end ?? null) : null,
        criticalOnly: !options.includeNonCritical,
      }),
    [
      projectName,
      projectKey,
      workspaceUrl,
      tasks,
      links,
      sprints,
      forecast,
      userName,
      openedAtIso,
      baselineName,
      visibleWindow,
      buildData,
      options,
    ],
  );

  const filteredCount = printData.rows.length;
  const estimateMs = estimateRenderMs(filteredCount);

  // Steering is a one-page chart pack; Layout B is its own document.
  const isSteering = options.preset === 'steering' && options.layout === 'gantt';
  const awaitingFacts =
    options.layout === 'report' && loadReportFacts !== undefined && reportFacts === null;
  const awaitingSnapshot = (isSteering && snapshot === null) || awaitingFacts;

  // The steering snapshot reads the server before the print surface can mount.
  useEffect(() => {
    if (phase !== 'generating' || !isSteering) return undefined;
    let cancelled = false;
    void loadSteering().then(
      (next) => {
        if (!cancelled) setSnapshot(next);
      },
      (err: unknown) => {
        if (cancelled) return;
        // A rate limit is not a connection problem, and the dialog must not say it is.
        const limited = axios.isAxiosError(err) && err.response?.status === 429;
        setError(limited ? 'RATE_LIMITED' : 'SAVED_DATA_UNAVAILABLE');
        setPhase('error');
      },
    );
    return () => {
      cancelled = true;
    };
    // Read once per generation, like the render below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  useEffect(() => {
    if (phase !== 'generating' || options.layout !== 'report' || !loadReportFacts) return undefined;
    let cancelled = false;
    // Each read inside settles to null on failure, so this never rejects.
    void loadReportFacts().then((next) => {
      if (!cancelled) setReportFacts(next);
    });
    return () => {
      cancelled = true;
    };
    // Read once per generation, like the steering snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  // Run the export once per entry into `generating`. Options are frozen while
  // generating (the dialog shows progress, not the form), so the captured values
  // never change under the effect and it never re-fires mid-render.
  useEffect(() => {
    if (phase !== 'generating' || awaitingSnapshot) return undefined;
    const node = printRef.current;
    if (!node) return undefined;
    const controller = new AbortController();
    controllerRef.current = controller;
    let cancelled = false;
    void (async () => {
      try {
        const res = await exportSchedulePdf(node, {
          fileName: scheduledPdfFileName(
            projectName || 'Project',
            openedAtIso || new Date().toISOString(),
          ),
          paper: options.paper,
          // Frozen at generate-start: `options` don't mutate while generating, so
          // reading `destination` here is equivalent to capturing it (issue 1970).
          destination: options.destination,
          signal: controller.signal,
          onProgress: (p) => {
            if (!cancelled) setProgress(p);
          },
        });
        if (cancelled || res.canceled) return;
        blobUrlRef.current = res.blobUrl;
        setResult(res);
        setPhase('success');
      } catch {
        if (!cancelled) {
          setError('RASTER_TIMEOUT');
          setPhase('error');
        }
      } finally {
        controllerRef.current = null;
      }
    })();
    return () => {
      cancelled = true;
    };
    // Options/name/date are captured intentionally at generate-start; re-running
    // on their change would restart a live export. Keyed on the phase and on the
    // snapshot arriving only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, awaitingSnapshot]);

  const steering = useMemo(
    () => (isSteering && snapshot ? buildSteeringModel(snapshot, tasks, forecast) : null),
    [isSteering, snapshot, tasks, forecast],
  );

  return {
    open,
    canExport,
    blocked,
    visibleWindowAvailable,
    phase,
    options,
    setOption,
    filteredCount,
    estimateMs,
    progress,
    result,
    error,
    openDialog,
    closeDialog,
    startExport,
    cancel,
    reset,
    openInViewer,
    printSurfaceMounted: open && phase === 'generating' && !awaitingSnapshot,
    printRef,
    printData,
    printDataDate,
    steering,
    reportFacts,
  };
}
