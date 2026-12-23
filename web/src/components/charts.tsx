import { useState, type MouseEvent } from 'react';
import type { DailyBar, LatencyBucket } from '../../../shared/types';
import { formatDateTime, formatMs, formatTime, formatUptime } from '../format';
import { useElementWidth } from '../hooks';

/** Tiny inline chart of the latest checks; failures are red dots on the baseline. */
export function Sparkline({ points, width = 120, height = 28 }: { points: Array<{ ok: boolean; latencyMs: number | null }>; width?: number; height?: number }) {
  if (points.length === 0) return <span className="subtle">No data yet</span>;
  const values = points.map((p) => (p.ok ? p.latencyMs : null));
  const max = Math.max(1, ...values.filter((v): v is number => v !== null));
  const step = points.length > 1 ? width / (points.length - 1) : 0;
  const y = (v: number) => height - 3 - (v / max) * (height - 6);
  let d = '';
  values.forEach((v, i) => {
    if (v === null) return;
    d += `${d === '' || values[i - 1] === null ? 'M' : 'L'}${(i * step).toFixed(1)},${y(v).toFixed(1)}`;
  });
  const failures = points.filter((p) => !p.ok).length;
  return (
    <svg className="sparkline" width={width} height={height} role="img" aria-label={`Last ${points.length} checks, ${failures} failed, peak ${max} ms`}>
      <path className="line" d={d} />
      {points.map((p, i) => (!p.ok ? <circle key={i} className="fail" cx={i * step} cy={height - 3} r={2.5} /> : null))}
    </svg>
  );
}

function niceMax(v: number): number {
  if (v <= 0) return 100;
  const mag = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * mag) return m * mag;
  return 10 * mag;
}

/** 24h response-time area chart with a hover cursor and failure markers. */
export function LatencyChart({ buckets, height = 200 }: { buckets: LatencyBucket[]; height?: number }) {
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const pad = { top: 10, right: 8, bottom: 22, left: 44 };
  const w = Math.max(0, width - pad.left - pad.right);
  const h = height - pad.top - pad.bottom;
  const peak = niceMax(Math.max(0, ...buckets.map((b) => b.avg ?? 0)));
  const x = (i: number) => (buckets.length > 1 ? (i / (buckets.length - 1)) * w : 0);
  const y = (v: number) => h - (v / peak) * h;

  // Split into continuous segments so gaps (no data) are not drawn as fake values.
  const segments: Array<Array<[number, number]>> = [];
  let current: Array<[number, number]> = [];
  buckets.forEach((b, i) => {
    if (b.avg === null) {
      if (current.length) segments.push(current);
      current = [];
    } else current.push([x(i), y(b.avg)]);
  });
  if (current.length) segments.push(current);

  const line = segments.map((s) => s.map(([px, py], i) => `${i ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`).join('')).join('');
  // A lone data point has no line to draw; show it as a dot so it isn't invisible.
  const lonePoints = segments.filter((s) => s.length === 1).map((s) => s[0] as [number, number]);
  const area = segments
    .map((s) => {
      const first = s[0] as [number, number];
      const last = s[s.length - 1] as [number, number];
      return `M${first[0]},${h}` + s.map(([px, py]) => `L${px.toFixed(1)},${py.toFixed(1)}`).join('') + `L${last[0]},${h}Z`;
    })
    .join('');

  const ticks = [0, 0.5, 1].map((t) => t * peak);
  const xTicks = buckets.length ? [0, Math.floor(buckets.length / 3), Math.floor((2 * buckets.length) / 3), buckets.length - 1] : [];

  const onMove = (e: MouseEvent<SVGRectElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const rel = (e.clientX - rect.left) / Math.max(1, rect.width);
    setHover(Math.min(buckets.length - 1, Math.max(0, Math.round(rel * (buckets.length - 1)))));
  };

  const hb = hover !== null ? buckets[hover] : undefined;
  const withData = buckets.filter((b) => b.avg !== null);
  const summary = withData.length
    ? `Response time over 24 hours, average ranging ${Math.min(...withData.map((b) => b.avg as number))} to ${Math.max(...withData.map((b) => b.avg as number))} ms`
    : 'No response time data in the last 24 hours';

  return (
    <div className="chart" ref={ref}>
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label={summary}>
          <g transform={`translate(${pad.left},${pad.top})`}>
            <g className="grid axis">
              {ticks.map((t) => (
                <g key={t} transform={`translate(0,${y(t)})`}>
                  <line x1={0} x2={w} />
                  <text x={-8} dy="0.32em" textAnchor="end">
                    {t >= 1000 ? `${(t / 1000).toFixed(1)}s` : `${Math.round(t)}ms`}
                  </text>
                </g>
              ))}
            </g>
            <g className="axis">
              {xTicks.map((i, k) => {
                const b = buckets[i];
                return b ? (
                  <text key={k} x={x(i)} y={h + 16} textAnchor={k === 0 ? 'start' : k === xTicks.length - 1 ? 'end' : 'middle'}>
                    {k === xTicks.length - 1 ? 'now' : formatTime(b.start)}
                  </text>
                ) : null;
              })}
            </g>
            <path className="area" d={area} />
            <path className="line" d={line} />
            {lonePoints.map(([px, py]) => (
              <circle key={`${px}-${py}`} className="cursor-dot" cx={px} cy={py} r={3} />
            ))}
            {buckets.map((b, i) => (b.failures > 0 ? <rect key={i} className="fail" x={x(i) - 1.5} y={h - 4} width={3} height={4} rx={1} /> : null))}
            {hb && hover !== null && (
              <g>
                <line className="cursor" x1={x(hover)} x2={x(hover)} y1={0} y2={h} />
                {hb.avg !== null && <circle className="cursor-dot" cx={x(hover)} cy={y(hb.avg)} r={4} />}
              </g>
            )}
            <rect x={0} y={0} width={w} height={h} fill="transparent" onMouseMove={onMove} onMouseLeave={() => setHover(null)} />
          </g>
        </svg>
      )}
      {hb && hover !== null && (
        <div className="tooltip" style={{ left: Math.min(Math.max(pad.left + x(hover) - 70, 0), Math.max(0, width - 150)), top: 0 }}>
          <div>{formatDateTime(hb.start)}</div>
          {hb.total === 0 ? (
            <div>No checks</div>
          ) : (
            <>
              <div>avg {formatMs(hb.avg)} · max {formatMs(hb.max)}</div>
              <div>{hb.failures > 0 ? `${hb.failures} of ${hb.total} checks failed` : `${hb.total} checks, all OK`}</div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function barClass(b: DailyBar): string {
  if (b.uptime === null) return '';
  if (b.uptime >= 0.995) return 'up';
  if (b.uptime >= 0.95) return 'warn';
  return 'down';
}

/** The classic status-page strip: one bar per day for 90 days (30 on phones). */
export function UptimeBars({ days }: { days: DailyBar[] }) {
  return (
    <div>
      <div className="bars" role="list" aria-label="Daily uptime, oldest first">
        {days.map((d) => {
          const label = d.uptime === null ? `${d.day}: no data` : `${d.day}: ${formatUptime(d.uptime)} uptime (${d.total} checks)`;
          return <div key={d.day} role="listitem" className={`bar ${barClass(d)}`} title={label} aria-label={label} />;
        })}
      </div>
      <div className="bars-legend">
        <span>
          <span className="hide-sm">{days.length} days ago</span>
          <span className="show-sm">30 days ago</span>
        </span>
        <span>Today</span>
      </div>
    </div>
  );
}
