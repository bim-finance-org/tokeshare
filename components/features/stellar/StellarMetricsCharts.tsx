'use client';

// Daily history of the public Stellar metrics: two single-series charts side
// by side (value locked, holders) rather than one chart with two scales.
//
// One series each, so no legend: the card title names it. Hovering shows the
// exact figure; the same rows are available as a table under the charts.

import React from 'react';
import { Area, AreaChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { MetricsHistoryPoint } from '@/lib/stellar-metrics';

const SERIES = 'hsl(var(--color2))';
const GRID = '#eceef4';
const AXIS = { fontSize: 11, fill: '#6b7280' } as const;

const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const dayLabel = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const fullDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });

interface Row {
  day: string;
  tvl: number;
  holders: number;
}

const HoverCard = ({
  active,
  payload,
  label,
  unit,
}: {
  active?: boolean;
  payload?: { value?: number }[];
  label?: string;
  unit: string;
}) => {
  if (!active || !payload?.length || !label) return null;
  return (
    <div className="rounded-xl bg-white px-3 py-2 text-xs shadow-md ring-1 ring-black/10">
      <p className="text-gray-500">{fullDay(label)}</p>
      <p className="mt-0.5 font-semibold tabular-nums text-color4">
        {number.format(payload[0].value ?? 0)} {unit}
      </p>
    </div>
  );
};

const ChartCard = ({ title, latest, children }: { title: string; latest: string; children: React.ReactElement }) => (
  <div className="min-w-0 rounded-3xl bg-white p-6 shadow-sm ring-1 ring-black/5">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 className="font-titleSemibold text-base text-color4">{title}</h3>
      <p className="text-sm tabular-nums text-gray-500">{latest}</p>
    </div>
    <div className="mt-4 h-52">
      <ResponsiveContainer width="100%" height="100%">
        {children}
      </ResponsiveContainer>
    </div>
  </div>
);

const StellarMetricsCharts = ({ history }: { history: MetricsHistoryPoint[] }) => {
  const rows: Row[] = history.map((point) => ({ day: point.day, tvl: Number(point.tvlUsdc), holders: point.holders }));

  // A line needs two points. Until then, say when the history starts instead
  // of drawing an empty frame.
  if (rows.length < 2) {
    return (
      <div className="rounded-3xl bg-white p-6 text-sm text-gray-500 shadow-sm ring-1 ring-black/5">
        <h3 className="font-titleSemibold text-base text-color4">History</h3>
        <p className="mt-2">
          {rows.length === 1
            ? `Daily history starts on ${fullDay(rows[0].day)}. The charts appear once a second day is recorded.`
            : 'Daily history is recorded from the first indexer pass after launch.'}
        </p>
      </div>
    );
  }

  const last = rows[rows.length - 1];
  const margin = { top: 8, right: 8, bottom: 0, left: 0 };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <ChartCard title="Total value locked" latest={`${number.format(last.tvl)} USDC`}>
          <AreaChart data={rows} margin={margin}>
            <CartesianGrid stroke={GRID} vertical={false} />
            <XAxis
              dataKey="day"
              tickFormatter={dayLabel}
              tick={AXIS}
              tickLine={false}
              axisLine={{ stroke: GRID }}
              minTickGap={32}
            />
            <YAxis
              tick={AXIS}
              tickLine={false}
              axisLine={false}
              width={44}
              tickFormatter={(value: number) => compact.format(value)}
              domain={[0, 'auto']}
            />
            <Tooltip content={<HoverCard unit="USDC" />} cursor={{ stroke: '#9ca3af', strokeWidth: 1 }} />
            <Area
              type="monotone"
              dataKey="tvl"
              stroke={SERIES}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              fill={SERIES}
              fillOpacity={0.1}
              dot={false}
              activeDot={{ r: 4, stroke: '#ffffff', strokeWidth: 2 }}
              isAnimationActive={false}
            />
          </AreaChart>
        </ChartCard>

        <ChartCard
          title="Holders"
          latest={`${number.format(last.holders)} ${last.holders === 1 ? 'holder' : 'holders'}`}
        >
          <LineChart data={rows} margin={margin}>
            <CartesianGrid stroke={GRID} vertical={false} />
            <XAxis
              dataKey="day"
              tickFormatter={dayLabel}
              tick={AXIS}
              tickLine={false}
              axisLine={{ stroke: GRID }}
              minTickGap={32}
            />
            <YAxis
              tick={AXIS}
              tickLine={false}
              axisLine={false}
              width={44}
              allowDecimals={false}
              domain={[0, 'auto']}
            />
            <Tooltip content={<HoverCard unit="holders" />} cursor={{ stroke: '#9ca3af', strokeWidth: 1 }} />
            {/* A head count moves in whole steps: no interpolation between days. */}
            <Line
              type="stepAfter"
              dataKey="holders"
              stroke={SERIES}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              dot={false}
              activeDot={{ r: 4, stroke: '#ffffff', strokeWidth: 2 }}
              isAnimationActive={false}
            />
          </LineChart>
        </ChartCard>
      </div>

      <details className="rounded-3xl bg-white px-6 py-4 text-sm shadow-sm ring-1 ring-black/5">
        <summary className="cursor-pointer font-medium text-color4">Daily figures as a table</summary>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[420px] text-left tabular-nums">
            <thead className="text-xs uppercase tracking-wide text-gray-400">
              <tr>
                <th className="py-2 font-medium">Day (UTC)</th>
                <th className="py-2 text-right font-medium">TVL (USDC)</th>
                <th className="py-2 text-right font-medium">Holders</th>
                <th className="py-2 text-right font-medium">Transactions</th>
                <th className="py-2 text-right font-medium">Volume (USDC)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 text-gray-600">
              {[...history].reverse().map((point) => (
                <tr key={point.day}>
                  <td className="py-2">{point.day}</td>
                  <td className="py-2 text-right">{number.format(Number(point.tvlUsdc))}</td>
                  <td className="py-2 text-right">{point.holders}</td>
                  <td className="py-2 text-right">{point.transactions}</td>
                  <td className="py-2 text-right">{number.format(Number(point.volumeUsdc))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
};

export default StellarMetricsCharts;
