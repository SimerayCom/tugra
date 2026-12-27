"use client";

import { memo, useMemo, type ComponentProps, type ReactElement } from "react";
import { Area, CartesianGrid, ComposedChart, Curve, Line, ReferenceArea, ReferenceDot, ReferenceLine, XAxis, YAxis } from "recharts";

type CurveProps = ComponentProps<typeof Curve>;

export interface PlotSeries {
  key: string;
  color: string;
  kind: "line" | "area" | "stacked";
  dash?: string;
  /** Value per point (already inside the axis), null where the line breaks. A stacked series carries its edges: [lower, upper]. */
  points: (number | [number, number] | null)[];
  /** The faint band between the average and the peak, per point. */
  band?: ([number, number] | null)[];
  /** Points with no neighbour to draw a line to: shown as a dot. */
  lone: number[];
  /** At least two neighbouring points, so there is a line or a fill. */
  drawable: boolean;
}

export interface PlotMarker {
  x: number;
  color: string;
  title: string;
}

/** One row per point, plus an empty row in the middle of every collection gap: Recharts breaks a line at an empty value. */
interface Row {
  x: number;
  v: PlotSeries["points"];
  b: ([number, number] | null)[];
}

/**
 * The drawing of a MetricChart: grid, gaps, fills, lines, threshold and event markers, on Recharts. It gets pixels for X (the
 * points are already placed) and values for Y, and knows nothing about hover: the crosshair is drawn on a layer above, so
 * moving the pointer never redraws the chart. `zIndex={0}` everywhere: Recharts then draws in the order written here and not
 * inside its own layers, which take the focus on a click.
 */
export const ChartPlot = memo(function ChartPlot({
  id,
  width,
  height,
  pad,
  axisMax,
  xs,
  breakBefore,
  series,
  threshold,
  markers,
}: {
  /** Unique per chart, names the gradients. */
  id: string;
  width: number;
  height: number;
  pad: number;
  axisMax: number;
  xs: number[];
  breakBefore: boolean[];
  series: PlotSeries[];
  threshold?: { value: number; color: string };
  markers: PlotMarker[];
}) {
  const rows = useMemo(() => {
    const out: Row[] = [];
    xs.forEach((x, i) => {
      if (i > 0 && breakBefore[i]) out.push({ x: (xs[i - 1] + x) / 2, v: series.map(() => null), b: series.map(() => null) });
      out.push({ x, v: series.map((s) => s.points[i] ?? null), b: series.map((s) => s.band?.[i] ?? null) });
    });
    return out;
  }, [xs, breakBefore, series]);
  const gaps = xs.flatMap((x, i) => (i > 0 && breakBefore[i] ? [[xs[i - 1], x] as const] : []));
  const plotH = height - pad * 2;
  // With no line or area to measure, Recharts only trusts an axis that says its range is final. Otherwise it would clip the edges.
  const fixedAxes = !series.some((s) => s.drawable);

  return (
    <ComposedChart
      width={width}
      height={height}
      data={rows}
      margin={{ top: pad, right: 0, bottom: pad, left: 0 }}
      // The plot is a picture: the slider around it carries the keyboard and the words.
      accessibilityLayer={false}
      // Marks at the edges (a lone point, an event) reach over the plot.
      className="[&_.recharts-surface]:overflow-visible"
      style={{ cursor: "inherit" }}
    >
      <XAxis dataKey="x" type="number" domain={[0, width]} allowDataOverflow={fixedAxes} hide />
      <YAxis type="number" domain={[0, axisMax]} allowDataOverflow={fixedAxes} hide />
      <CartesianGrid zIndex={0} vertical={false} horizontalPoints={[0, 0.25, 0.5, 0.75, 1].map((f) => pad + f * plotH)} stroke="var(--c-bd)" strokeDasharray="4 4" strokeOpacity={0.5} />
      <defs>
        {series.map((s, k) =>
          s.kind === "area" ? (
            <linearGradient key={s.key} id={`g${id}${k}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={s.color} stopOpacity={series.length > 1 ? 0.2 : 0.35} />
              <stop offset="100%" stopColor={s.color} stopOpacity={0.02} />
            </linearGradient>
          ) : null,
        )}
      </defs>
      {gaps.map(([x1, x2]) => (
        <ReferenceArea
          zIndex={0}
          key={x1}
          x1={x1}
          x2={x2}
          ifOverflow="visible"
          shape={(p: { x?: number; width?: number }): ReactElement<SVGElement> => (
            <rect data-testid="chart-gap" aria-hidden="true" x={p.x} y={pad} width={p.width} height={plotH} fill="color-mix(in srgb, var(--c-tx3) 12%, transparent)" />
          )}
        />
      ))}
      {series.map((s, k) =>
        s.band && s.drawable ? (
          <Area
            zIndex={0}
            key={`band-${s.key}`}
            dataKey={(r: Row) => r.b[k]}
            isAnimationActive={false}
            activeDot={false}
            shape={(p) => <Curve {...(p as CurveProps)} data-testid="chart-peak-band" fill={s.color} fillOpacity={0.14} stroke="none" />}
          />
        ) : null,
      )}
      {series.map((s, k) =>
        s.kind !== "line" && s.drawable ? (
          <Area
            zIndex={0}
            key={`area-${s.key}`}
            dataKey={(r: Row) => r.v[k]}
            isAnimationActive={false}
            activeDot={false}
            shape={(p) =>
              s.kind === "stacked" ? (
                <Curve {...(p as CurveProps)} data-testid={`chart-stack-${s.key}`} fill={s.color} fillOpacity={0.9} stroke="var(--c-sb)" strokeWidth={1.5} strokeLinejoin="round" />
              ) : (
                <Curve {...(p as CurveProps)} fill={`url(#g${id}${k})`} fillOpacity={1} stroke="none" />
              )
            }
          />
        ) : null,
      )}
      {series.map((s, k) =>
        s.kind !== "stacked" && s.drawable ? (
          <Line
            zIndex={0}
            key={`line-${s.key}`}
            dataKey={(r: Row) => r.v[k]}
            isAnimationActive={false}
            dot={false}
            activeDot={false}
            shape={(p) => (
              <Curve
                {...(p as CurveProps)}
                data-testid={`chart-line-${s.key}`}
                fill="none"
                stroke={s.color}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap={s.dash ? "butt" : "round"}
                strokeDasharray={s.dash}
              />
            )}
          />
        ) : null,
      )}
      {series.flatMap((s) =>
        s.kind === "stacked" ? [] : s.lone.map((i) => <ReferenceDot zIndex={0} key={`dot-${s.key}-${i}`} x={xs[i]} y={s.points[i] as number} r={4} fill={s.color} stroke="none" ifOverflow="visible" />),
      )}
      {threshold && (
        <ReferenceLine
          zIndex={0}
          y={threshold.value}
          ifOverflow="visible"
          shape={(p: { y1?: number }): ReactElement<SVGElement> => (
            <line data-testid="chart-threshold" x1={0} x2={width} y1={p.y1} y2={p.y1} stroke={threshold.color} strokeWidth={1.5} strokeDasharray="2 3" opacity={0.9} />
          )}
        />
      )}
      {markers.map((m, i) => (
        <ReferenceLine zIndex={0} key={`${m.title}-${i}`} x={m.x} ifOverflow="visible" shape={<EventMark marker={m} width={width} top={pad} bottom={pad + plotH} />} />
      ))}
    </ComposedChart>
  );
});

/** An event on the time axis: a solid thin line (the gridlines are dashed) with a small flag, both carrying the words as a hover title. */
function EventMark({ marker: m, width, top, bottom }: { marker: PlotMarker; width: number; top: number; bottom: number }) {
  const flag = Math.min(Math.max(m.x, 4), width - 4); // the flag stays inside the plot at the edges
  return (
    <g data-testid="chart-event">
      <line x1={m.x} x2={m.x} y1={top} y2={bottom} stroke={m.color} strokeWidth={1.5} opacity={0.7} />
      {/* A wide transparent line: the thin one is a poor target for the hover title. */}
      <line x1={m.x} x2={m.x} y1={top} y2={bottom} stroke="transparent" strokeWidth={10} style={{ pointerEvents: "stroke" }}>
        <title>{m.title}</title>
      </line>
      <path d={`M ${flag - 4} ${top} L ${flag + 4} ${top} L ${flag} ${top + 5.5} Z`} fill={m.color} stroke="var(--c-sb)" strokeWidth={1}>
        <title>{m.title}</title>
      </path>
    </g>
  );
}
