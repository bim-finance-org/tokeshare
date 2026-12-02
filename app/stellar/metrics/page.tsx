// Public ecosystem metrics of the Stellar platform (tranche 3, D14): value
// locked, holders, transactions and volume, with their history, the detail per
// asset, the contract addresses and the definition of every figure.
//
// Rendered from the indexer's database on each request (figures are cached for
// a minute in lib/stellar-metrics.ts); nothing here is typed in by hand.

import Link from 'next/link';
import type { Route } from 'next';
import { ExternalLink } from 'lucide-react';
import MarketplaceHero from '@/components/shared/MarketplaceHero';
import StellarMetricsCharts from '@/components/features/stellar/StellarMetricsCharts';
import { getNetworkProfile } from '@/config/stellar';
import { getStellarAsset } from '@/config/stellar-assets';
import { getLogger } from '@/lib/logger';
import {
  getMetricsHistory,
  getPlatformMetrics,
  METRIC_DEFINITIONS,
  METRICS_NETWORK,
  type MetricsHistoryPoint,
  type PlatformMetrics,
} from '@/lib/stellar-metrics';

export const metadata = {
  title: 'Ecosystem metrics · Tokeshare on Stellar',
  description: 'Total value locked, holders, transactions and volume of Tokeshare assets on the Stellar network.',
};

export const dynamic = 'force-dynamic';

const log = getLogger('page:stellar-metrics');

const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const usdc = (value: string) => `${number.format(Number(value))} USDC`;
const plural = (count: number, one: string, many: string) => `${number.format(count)} ${count === 1 ? one : many}`;
/** Public technical documentation, in the contracts repository. */
const DOCS_URL = 'https://github.com/bim-finance-org/tokeshare-stellar-contracts/tree/master/docs/platform';
const contractUrl = (id: string) => `https://stellar.expert/explorer/public/contract/${id}`;
const short = (id: string) => `${id.slice(0, 6)}…${id.slice(-6)}`;

const StatTile = ({ label, value, note }: { label: string; value: string; note: string }) => (
  <div className="min-w-0 rounded-3xl bg-white p-6 shadow-sm ring-1 ring-black/5">
    <p className="text-sm text-gray-500">{label}</p>
    <p className="mt-2 font-titleSemibold text-3xl tabular-nums text-color4">{value}</p>
    <p className="mt-2 text-xs leading-relaxed text-gray-500">{note}</p>
  </div>
);

const Figure = ({ label, value }: { label: string; value: string }) => (
  <div className="min-w-0 rounded-2xl bg-color1 px-4 py-3 ring-1 ring-inset ring-black/5">
    <p className="text-[11px] font-medium uppercase tracking-wide text-gray-500">{label}</p>
    <p className="mt-0.5 font-titleSemibold tabular-nums text-color4">{value}</p>
  </div>
);

const ContractRow = ({ label, id }: { label: string; id: string }) => (
  <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3 text-sm">
    <span className="text-gray-600">{label}</span>
    <a
      href={contractUrl(id)}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1.5 font-mono text-xs text-color4 underline-offset-2 hover:underline"
      title={id}
    >
      {short(id)}
      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
    </a>
  </li>
);

async function load(): Promise<{ metrics: PlatformMetrics; history: MetricsHistoryPoint[] } | null> {
  try {
    const [metrics, history] = await Promise.all([getPlatformMetrics(), getMetricsHistory()]);
    return { metrics, history };
  } catch (error) {
    log.error('metrics page failed to load', error);
    return null;
  }
}

export default async function StellarMetricsPage() {
  const data = await load();
  const distributorId = getNetworkProfile(METRICS_NETWORK).distributorId;

  return (
    <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8">
      <div className="space-y-6">
        <MarketplaceHero
          eyebrow="Stellar · Mainnet"
          title="Ecosystem metrics"
          action={
            <Link
              href={'/stellar' as Route}
              className="inline-flex items-center gap-2 rounded-xl bg-white px-5 py-2.5 font-titleSemibold text-color4 shadow-sm transition-colors hover:bg-color2 hover:text-white"
            >
              Browse the assets
            </Link>
          }
        >
          <p>
            Live figures for the real-world assets Tokeshare tokenizes on Stellar, computed from on-chain activity.
            Every number below can be checked against the contracts listed at the bottom of the page.
          </p>
        </MarketplaceHero>

        {!data ? (
          <div className="rounded-3xl bg-white p-6 text-sm text-gray-600 shadow-sm ring-1 ring-black/5">
            The metrics could not be loaded right now. Please try again in a moment.
          </div>
        ) : (
          <>
            <section aria-label="Key figures" className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <StatTile
                label="Total value locked"
                value={usdc(data.metrics.totals.tvlUsdc)}
                note={`${usdc(data.metrics.totals.investorHoldingsUsdc)} held by investors and ${usdc(data.metrics.totals.liquidityUsdc)} in liquidity pools, out of ${usdc(data.metrics.totals.tokenizedValueUsdc)} tokenized.`}
              />
              <StatTile
                label="Holders"
                value={number.format(data.metrics.totals.holders)}
                note={`Across ${plural(data.metrics.assets.length, 'asset', 'assets')}.`}
              />
              <StatTile
                label="Transactions"
                value={number.format(data.metrics.totals.transactions)}
                note={[
                  plural(data.metrics.totals.transactionBreakdown.trades, 'trade', 'trades'),
                  plural(data.metrics.totals.transactionBreakdown.distributions, 'revenue payment', 'revenue payments'),
                  plural(
                    data.metrics.totals.transactionBreakdown.bridgeTransfers,
                    'bridge transfer',
                    'bridge transfers',
                  ),
                  plural(data.metrics.totals.transactionBreakdown.rampOperations, 'bank payout', 'bank payouts'),
                ].join(' · ')}
              />
              <StatTile
                label="Trading volume"
                value={usdc(data.metrics.totals.volumeUsdc)}
                note="USDC exchanged in purchases, buybacks and pool swaps."
              />
            </section>

            <section aria-label="Other figures" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Figure label="Revenue distributed" value={usdc(data.metrics.totals.distributedUsdc)} />
              <Figure label="Bridged in with CCTP" value={usdc(data.metrics.totals.bridgedUsdc)} />
              <Figure label="Bank payouts" value={usdc(data.metrics.totals.rampedUsdc)} />
              <Figure label="Liquidity in pools" value={usdc(data.metrics.totals.liquidityUsdc)} />
            </section>

            <section aria-label="History">
              <StellarMetricsCharts history={data.history} />
            </section>

            <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-black/5 sm:p-8">
              <h2 className="font-titleSemibold text-lg text-color4">By asset</h2>
              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[640px] text-left text-sm tabular-nums">
                  <thead className="text-xs uppercase tracking-wide text-gray-400">
                    <tr>
                      <th className="py-2 font-medium">Asset</th>
                      <th className="py-2 text-right font-medium">Share price</th>
                      <th className="py-2 text-right font-medium">Shares held</th>
                      <th className="py-2 text-right font-medium">Holders</th>
                      <th className="py-2 text-right font-medium">Value locked</th>
                      <th className="py-2 text-right font-medium">Volume</th>
                      <th className="py-2 text-right font-medium">Revenue paid</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 text-gray-600">
                    {data.metrics.assets.map((asset) => (
                      <tr key={asset.slug}>
                        <td className="py-3">
                          <Link
                            href={`/stellar/${asset.slug}` as Route}
                            className="font-semibold text-color4 hover:underline"
                          >
                            {asset.symbol}
                          </Link>
                          <span className="ml-2 text-xs text-gray-400">{asset.name}</span>
                        </td>
                        <td className="py-3 text-right">{usdc(asset.priceUsdc)}</td>
                        <td className="py-3 text-right">
                          {number.format(Number(asset.sharesHeld))} / {number.format(asset.totalShares)}
                        </td>
                        <td className="py-3 text-right">{number.format(asset.holders)}</td>
                        <td className="py-3 text-right">{usdc(asset.tvlUsdc)}</td>
                        <td className="py-3 text-right">{usdc(asset.volumeUsdc)}</td>
                        <td className="py-3 text-right">{usdc(asset.distributedUsdc)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-black/5 sm:p-8">
              <h2 className="font-titleSemibold text-lg text-color4">Contracts on Stellar mainnet</h2>
              <p className="mt-1 text-sm text-gray-500">Each address opens on Stellar Expert.</p>
              <ul className="mt-3 divide-y divide-gray-100">
                {data.metrics.assets.flatMap((asset) => [
                  <ContractRow key={`${asset.slug}-token`} label={`${asset.symbol} token`} id={asset.tokenId} />,
                  <ContractRow key={`${asset.slug}-sale`} label={`${asset.symbol} sale`} id={asset.saleId} />,
                  ...(getStellarAsset(asset.slug)?.venues ?? [])
                    .filter((venue) => venue.poolAddress)
                    .map((venue) => (
                      <ContractRow
                        key={`${asset.slug}-${venue.type}`}
                        label={`${asset.symbol} / USDC pool on ${venue.label}`}
                        id={venue.poolAddress}
                      />
                    )),
                ])}
                {distributorId && <ContractRow label="Revenue distributor" id={distributorId} />}
              </ul>
            </section>

            <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-black/5 sm:p-8">
              <h2 className="font-titleSemibold text-lg text-color4">How these figures are computed</h2>
              <dl className="mt-4 space-y-4 text-sm">
                {(
                  [
                    ['Total value locked', METRIC_DEFINITIONS.tvl],
                    ['Liquidity in pools', METRIC_DEFINITIONS.liquidity],
                    ['Tokenized value', METRIC_DEFINITIONS.tokenizedValue],
                    ['Holders', METRIC_DEFINITIONS.holders],
                    ['Transactions', METRIC_DEFINITIONS.transactions],
                    ['Trading volume', METRIC_DEFINITIONS.volume],
                    ['Revenue distributed', METRIC_DEFINITIONS.distributed],
                  ] as const
                ).map(([term, definition]) => (
                  <div key={term}>
                    <dt className="font-semibold text-color4">{term}</dt>
                    <dd className="mt-1 max-w-3xl leading-relaxed text-gray-600">{definition}</dd>
                  </div>
                ))}
              </dl>
              <p className="mt-6 text-xs text-gray-500">
                Updated {new Date(data.metrics.updatedAt).toLocaleString('en-US', { timeZone: 'UTC' })} UTC. The same
                data is available as JSON at{' '}
                <code className="rounded bg-color1 px-1.5 py-0.5">/api/stellar/metrics</code>.
              </p>
              <p className="mt-2 text-xs text-gray-500">
                Architecture, integrations, the full API reference and these definitions are in the{' '}
                <a
                  href={DOCS_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-color4 underline-offset-2 hover:underline"
                >
                  technical documentation
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
                .
              </p>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
