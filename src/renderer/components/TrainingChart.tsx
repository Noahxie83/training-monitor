import React, { useEffect, useMemo, useState } from 'react';
import type { MetricRunSummary, MetricSeriesPoint } from '../../shared/contracts';
import { formatScalarValue, formatTimeOnly } from '../utils/format';
import { useI18n } from '../i18n';

const SERIES_COLORS: Record<string, string> = {
  loss: 'var(--chart-1)',
  train_loss: 'var(--chart-1)',
  eval_loss: 'var(--chart-2)',
  val_loss: 'var(--chart-2)',
  lr: 'var(--chart-3)',
  learning_rate: 'var(--chart-3)',
  iterations_per_second: 'var(--chart-4)',
};

const PREFERRED_ORDER = ['loss', 'train_loss', 'eval_loss', 'val_loss', 'lr', 'learning_rate', 'iterations_per_second'];

const NULL_RUN_OPTION = '__run_null__';

function encodeRunOption(runId: string | null): string {
  return runId === null ? NULL_RUN_OPTION : `id:${runId}`;
}

function decodeRunOption(value: string): string | null {
  return value === NULL_RUN_OPTION ? null : value.slice(3);
}

function hasRunBoundary(prev: MetricSeriesPoint, next: MetricSeriesPoint): boolean {
  if (prev.runId === undefined && next.runId === undefined) return false;
  return prev.runId !== next.runId;
}

export function splitRunSegments(points: MetricSeriesPoint[]): Array<{ start: number; end: number }> {
  if (points.length === 0) return [];
  const segments: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (let i = 1; i < points.length; i++) {
    if (hasRunBoundary(points[i - 1]!, points[i]!)) {
      segments.push({ start, end: i - 1 });
      start = i;
    }
  }
  segments.push({ start, end: points.length - 1 });
  return segments;
}

export function computeEma(points: MetricSeriesPoint[], alpha = 0.25): MetricSeriesPoint[] {
  if (points.length <= 2) return points;
  const segments = splitRunSegments(points);
  const out: MetricSeriesPoint[] = [];
  for (const seg of segments) {
    const segLen = seg.end - seg.start + 1;
    if (segLen <= 2) {
      for (let i = seg.start; i <= seg.end; i++) out.push(points[i]!);
      continue;
    }
    let acc = points[seg.start]!.value;
    for (let i = seg.start; i <= seg.end; i++) {
      const pt = points[i]!;
      acc = alpha * pt.value + (1 - alpha) * acc;
      out.push({ ...pt, value: acc });
    }
  }
  return out;
}

type RunSelection = { taskId: string; runId: string | null } | null;

interface TrainingChartProps {
  taskId: string;
  currentRunId?: string | null;
  refreshTick?: string | null;
  onHasDataChange?: (hasData: boolean) => void;
}

export function TrainingChart({ taskId, currentRunId, refreshTick, onHasDataChange }: TrainingChartProps) {
  const { t } = useI18n();
  const [seriesMap, setSeriesMap] = useState<Record<string, MetricSeriesPoint[]>>({});
  const [runs, setRuns] = useState<MetricRunSummary[]>([]);
  const [resolvedRunId, setResolvedRunId] = useState<string | null | undefined>(undefined);
  const [runSelection, setRunSelection] = useState<RunSelection>(null);
  const [loading, setLoading] = useState(false);
  const [selectedMetric, setSelectedMetric] = useState<string>('');
  const [smoothed, setSmoothed] = useState(true);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const scopedSelection = runSelection && runSelection.taskId === taskId ? runSelection : null;
  const selectedExplicitRunId = scopedSelection ? scopedSelection.runId : undefined;

  useEffect(() => {
    setRuns([]);
    setResolvedRunId(undefined);
    setHoverIdx(null);
  }, [taskId]);

  useEffect(() => {
    let active = true;
    const getter = window.monitor?.getMetricSeries;
    if (!getter) {
      setSeriesMap({});
      setRuns([]);
      setResolvedRunId(undefined);
      onHasDataChange?.(false);
      return;
    }
    setLoading(true);
    const query = selectedExplicitRunId === undefined
      ? { taskId, rangeMs: 6 * 60 * 60 * 1000, maxPoints: 240 }
      : { taskId, runId: selectedExplicitRunId, rangeMs: 6 * 60 * 60 * 1000, maxPoints: 240 };
    getter(query)
      .then((res) => {
        if (!active) return;
        const cleaned: Record<string, MetricSeriesPoint[]> = {};
        for (const [key, pts] of Object.entries(res.series ?? {})) {
          if (Array.isArray(pts) && pts.length > 0) cleaned[key] = pts;
        }
        const nextRuns = Array.isArray(res.runs) ? res.runs : [];
        if (
          selectedExplicitRunId !== undefined &&
          nextRuns.length > 0 &&
          Object.keys(cleaned).length === 0 &&
          !nextRuns.some((r) => r.runId === selectedExplicitRunId)
        ) {
          setRunSelection(null);
          return;
        }
        setSeriesMap(cleaned);
        setRuns(nextRuns);
        setResolvedRunId(res.selectedRunId);
        onHasDataChange?.(Object.keys(cleaned).length > 0 || nextRuns.length > 0);
      })
      .catch(() => {
        if (active) {
          setSeriesMap({});
          setRuns([]);
          setResolvedRunId(undefined);
          onHasDataChange?.(false);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [taskId, selectedExplicitRunId, refreshTick, onHasDataChange]);

  const metricKeys = useMemo(() => {
    const keys = Object.keys(seriesMap);
    keys.sort((a, b) => {
      const ia = PREFERRED_ORDER.indexOf(a);
      const ib = PREFERRED_ORDER.indexOf(b);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return a.localeCompare(b);
    });
    return keys;
  }, [seriesMap]);

  const activeKey = metricKeys.includes(selectedMetric) ? selectedMetric : (metricKeys[0] ?? '');
  const rawPoints = activeKey ? (seriesMap[activeKey] ?? []) : [];
  const plotPoints = useMemo(() => (smoothed ? computeEma(rawPoints) : rawPoints), [rawPoints, smoothed]);
  const color = SERIES_COLORS[activeKey] ?? 'var(--chart-1)';

  const labelForMetric = (key: string) => {
    if (key === 'loss' || key === 'train_loss') return t('chart.metricLoss');
    if (key === 'eval_loss' || key === 'val_loss') return t('chart.metricEvalLoss');
    if (key === 'lr' || key === 'learning_rate') return t('chart.metricLr');
    if (key === 'iterations_per_second') return t('chart.metricThroughput');
    return key;
  };

  const labelForRun = (run: MetricRunSummary, index: number) => {
    const isCurrent = run.runId !== null && Boolean(currentRunId) && run.runId === currentRunId;
    const base = isCurrent
      ? t('chart.runCurrent')
      : run.runId === null
        ? t('chart.runUnbound')
        : index === 0
          ? t('chart.runLatest')
          : t('chart.runHistory');
    const detail = run.lastStep != null
      ? `${t('chart.stepPrefix')}${run.lastStep}`
      : formatTimeOnly(run.lastObservedAt);
    const timeTag = run.lastStep != null ? formatTimeOnly(run.lastObservedAt) : '';
    if (isCurrent || index === 0) {
      return detail ? `${base} · ${detail}` : base;
    }
    if (timeTag && detail) return `${base} · ${timeTag} · ${detail}`;
    return detail ? `${base} · ${detail}` : base;
  };

  const activeRunId = selectedExplicitRunId === undefined
    ? (resolvedRunId !== undefined ? resolvedRunId : (runs[0]?.runId ?? null))
    : selectedExplicitRunId;
  const activeRunOptionValue = encodeRunOption(activeRunId);

  const W = 400;
  const H = 100;
  const padL = 4;
  const padR = 4;
  const padT = 8;
  const padB = 8;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const geometry = useMemo(() => {
    if (rawPoints.length < 2) return null;
    const vals = rawPoints.map((p) => p.value);
    let minV = Math.min(...vals);
    let maxV = Math.max(...vals);
    if (minV === maxV) {
      const delta = Math.abs(minV) * 0.1 || 1;
      minV -= delta;
      maxV += delta;
    } else {
      const pad = (maxV - minV) * 0.08;
      minV -= pad;
      maxV += pad;
    }
    const xOf = (idx: number) => padL + (idx / Math.max(1, rawPoints.length - 1)) * plotW;
    const yOf = (val: number) => padT + (1 - (val - minV) / (maxV - minV)) * plotH;
    const segments = splitRunSegments(rawPoints);
    const toPath = (pts: MetricSeriesPoint[]) =>
      segments
        .map((seg) => {
          const cmds: string[] = [];
          for (let i = seg.start; i <= seg.end; i++) {
            cmds.push(`${i === seg.start ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(pts[i]!.value).toFixed(1)}`);
          }
          return cmds.join(' ');
        })
        .join(' ');
    const areaPath = segments
      .filter((seg) => seg.end > seg.start)
      .map((seg) => {
        const cmds: string[] = [];
        for (let i = seg.start; i <= seg.end; i++) {
          cmds.push(`${i === seg.start ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(plotPoints[i]!.value).toFixed(1)}`);
        }
        return `${cmds.join(' ')} L${xOf(seg.end).toFixed(1)},${(padT + plotH).toFixed(1)} L${xOf(seg.start).toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
      })
      .join(' ');
    return {
      minV,
      maxV,
      midV: (minV + maxV) / 2,
      rawPath: toPath(rawPoints),
      smoothPath: toPath(plotPoints),
      areaPath,
      xOf,
      yOf,
    };
  }, [rawPoints, plotPoints, plotW, plotH]);

  const hoveredPoint = hoverIdx !== null && plotPoints[hoverIdx] ? plotPoints[hoverIdx] : null;
  const hoveredRaw = hoverIdx !== null && rawPoints[hoverIdx] ? rawPoints[hoverIdx] : null;

  return (
    <div className="training-chart-wrap" role="region" aria-label={t('chart.title')}>
      <div className="chart-controls-bar">
        <div className="chart-metric-chips">
          {metricKeys.map((key) => (
            <button
              key={key}
              type="button"
              className={`chart-metric-chip ${key === activeKey ? 'is-active' : ''}`}
              aria-pressed={key === activeKey}
              onClick={() => {
                setSelectedMetric(key);
                setHoverIdx(null);
              }}
            >
              <span className="chart-swatch" style={{ backgroundColor: SERIES_COLORS[key] ?? 'var(--chart-1)' }} />
              <span>{labelForMetric(key)}</span>
            </button>
          ))}
        </div>

        {(runs.length > 1 || rawPoints.length >= 2) && (
          <div className="chart-controls-right">
            {runs.length > 1 && (
              <select
                className="chart-run-select"
                aria-label={t('chart.runSelectAria')}
                value={activeRunOptionValue}
                onChange={(event) => {
                  const chosen = decodeRunOption(event.target.value);
                  setHoverIdx(null);
                  if (runs[0] && chosen === runs[0].runId) {
                    setRunSelection(null);
                  } else {
                    setRunSelection({ taskId, runId: chosen });
                  }
                }}
              >
                {runs.map((run, idx) => (
                  <option key={encodeRunOption(run.runId)} value={encodeRunOption(run.runId)}>
                    {labelForRun(run, idx)}
                  </option>
                ))}
              </select>
            )}

            {rawPoints.length >= 2 && (
              <button
                type="button"
                className={`chart-metric-chip ${smoothed ? 'is-active' : ''}`}
                aria-pressed={smoothed}
                onClick={() => setSmoothed((v) => !v)}
              >
                {t('chart.smooth')}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="chart-svg-box">
        {geometry ? (
          <div className="chart-plot-layout">
            <div className="chart-y-axis" aria-hidden="true">
              <span>{formatScalarValue(activeKey, geometry.maxV)}</span>
              <span>{formatScalarValue(activeKey, geometry.midV)}</span>
              <span>{formatScalarValue(activeKey, geometry.minV)}</span>
            </div>
            <div className="chart-canvas-col">
              <div className="chart-svg-stage">
                <svg
                  className="chart-svg"
                  viewBox={`0 0 ${W} ${H}`}
                  preserveAspectRatio="none"
                  onMouseLeave={() => setHoverIdx(null)}
                  onMouseMove={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    const relX = ((event.clientX - rect.left) / Math.max(1, rect.width)) * W;
                    const ratio = Math.max(0, Math.min(1, (relX - padL) / plotW));
                    const idx = Math.round(ratio * (rawPoints.length - 1));
                    setHoverIdx(idx);
                  }}
                >
                  {/* Subtle horizontal gridlines */}
                  {[0, 0.5, 1].map((frac, i) => {
                    const y = padT + frac * plotH;
                    return (
                      <line
                        key={i}
                        x1={padL}
                        x2={W - padR}
                        y1={y}
                        y2={y}
                        stroke="var(--chart-grid)"
                        strokeWidth="1"
                        vectorEffect="non-scaling-stroke"
                      />
                    );
                  })}

                  {/* Area fill */}
                  <path d={geometry.areaPath} fill={color} fillOpacity="0.1" />

                  {/* Faint raw line when smoothed */}
                  {smoothed && (
                    <path
                      d={geometry.rawPath}
                      fill="none"
                      stroke={color}
                      strokeOpacity="0.28"
                      strokeWidth="1.2"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}

                  {/* Primary line */}
                  <path
                    className="chart-line"
                    d={geometry.smoothPath}
                    fill="none"
                    stroke={color}
                    strokeWidth="2"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    vectorEffect="non-scaling-stroke"
                  />

                  {/* Interactive crosshair */}
                  {hoverIdx !== null && hoveredPoint && (
                    <line
                      x1={geometry.xOf(hoverIdx)}
                      x2={geometry.xOf(hoverIdx)}
                      y1={padT}
                      y2={padT + plotH}
                      stroke="var(--border-strong)"
                      strokeDasharray="3 3"
                      strokeWidth="1"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                </svg>
                {hoveredRaw && (
                  <div className="chart-tooltip">
                    {hoveredRaw.step != null
                      ? `${t('chart.stepPrefix')}${hoveredRaw.step} · `
                      : `${formatTimeOnly(hoveredRaw.observedAt)} · `}
                    <strong>{formatScalarValue(activeKey, hoveredRaw.value)}</strong>
                  </div>
                )}
              </div>
              <div className="chart-x-axis" aria-hidden="true">
                <span>
                  {rawPoints[0]?.step != null
                    ? `${t('chart.stepPrefix')}${rawPoints[0].step}`
                    : formatTimeOnly(rawPoints[0]?.observedAt ?? null)}
                </span>
                <span>
                  {rawPoints[rawPoints.length - 1]?.step != null
                    ? `${t('chart.stepPrefix')}${rawPoints[rawPoints.length - 1]!.step}`
                    : formatTimeOnly(rawPoints[rawPoints.length - 1]?.observedAt ?? null)}
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="chart-empty">
            {loading ? t('chart.loading') : t('chart.empty')}
          </div>
        )}
      </div>
    </div>
  );
}
