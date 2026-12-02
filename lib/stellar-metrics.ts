// Public ecosystem metrics of the Stellar platform: TVL, holders, transactions
// and volume, per asset and in total (tranche 3, D14).
//
// Everything is derived from what the indexer already keeps (holders, trades,
// distribution lines, bridge transfers, ramp operations): no figure is typed
// in by hand, so each one can be recomputed from the chain. Definitions are
// published with the numbers (METRIC_DEFINITIONS) and must stay in step with
// computeMetrics below.
//
// Mainnet only: testnet assets are rehearsal material, not ecosystem activity.
//
// Server-side only. Never import from client components.

import { Keypair } from '@stellar/stellar-sdk';
import { getNetworkProfile, type StellarNetwork } from '@/config/stellar';
import { getVenueAddresses, STELLAR_ASSETS, type StellarAsset } from '@/config/stellar-assets';
import { getLogger } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { getFromCache, setCache } from '@/lib/redis';
import { stroopsToUnits, unitsToStroops } from '@/lib/stellar';
import { readSalePrice } from '@/lib/stellar-assets';

const log = getLogger('stellar-metrics');

export const METRICS_NETWORK: StellarNetwork = 'mainnet';
const STROOPS = 10_000_000n;
const CACHE_KEY = 'stellar:metrics:v2';
const CACHE_SECONDS = 60;

/** What each published figure means. Shown on the page and returned by the API. */
export const METRIC_DEFINITIONS = {
  tvl: 'Value of the shares held by investors (balance × current share price) plus the liquidity held in secondary-market pools, in USDC. Unsold inventory still in the sale contract is not counted.',
  tokenizedValue:
    'Total value of the assets tokenized on Stellar: every share issued × current share price, sold or not.',
  holders:
    'Distinct addresses holding a positive balance of at least one asset, excluding the sale contracts, the operator account and liquidity pools.',
  liquidity:
    'What the secondary-market pools hold: their USDC, plus their shares at the current share price. Read from the pool contracts.',
  transactions:
    'On-chain operations indexed by the platform: primary purchases and buybacks, swaps on the secondary-market pools, revenue payments to holders, USDC bridged in with CCTP, and bank payouts completed through alfredpay. Trades made by the operator account are not counted.',
  volume:
    'USDC that changed hands in purchases and buybacks of shares and in swaps on the secondary-market pools. Trades made by the operator account are not counted.',
  distributed:
    'USDC of revenue paid to holders, through the Stellar Disbursement Platform or the distributor contract.',
} as const;

// ---- raw input (what the database holds) -----------------------------------

export interface MetricsInput {
  assets: {
    slug: string;
    symbol: string;
    name: string;
    kind: string;
    totalShares: number;
    tokenId: string;
    saleId: string;
    /** Current price of one whole share, in USDC stroops. */
    price: bigint;
    /** Addresses that hold shares without being investors. */
    nonInvestors: string[];
  }[];
  holders: { assetSlug: string; address: string; balance: bigint }[];
  /** Trades on the sale contract and on the pools. `address` is the investor's side. */
  trades: { assetSlug: string; kind: string; address: string; usdc: bigint | null }[];
  /** Reserves of the secondary-market pools. */
  pools: { assetSlug: string; shares: bigint; pay: bigint }[];
  /** Paid revenue lines (SDP payments and distributor entries), one per payment. */
  payments: { assetSlug: string; amount: bigint }[];
  /** CCTP transfers minted on Stellar; amounts in 6-decimals USDC units. */
  bridged: { amount: bigint }[];
  /** Completed, server-verified fiat operations, amounts already in USDC stroops. */
  ramps: { direction: string; usdc: bigint }[];
}

// ---- computed output --------------------------------------------------------

export interface AssetMetrics {
  slug: string;
  symbol: string;
  name: string;
  kind: string;
  priceUsdc: string;
  totalShares: number;
  /** Shares held by investors (whole-share decimal string). */
  sharesHeld: string;
  holders: number;
  /** Investor holdings plus pool liquidity. */
  tvlUsdc: string;
  /** Part of the TVL held in liquidity pools. */
  liquidityUsdc: string;
  tokenizedValueUsdc: string;
  trades: number;
  volumeUsdc: string;
  distributions: number;
  distributedUsdc: string;
  tokenId: string;
  saleId: string;
}

export interface MetricsTotals {
  tvlUsdc: string;
  /** Part of the TVL held as shares by investors. */
  investorHoldingsUsdc: string;
  /** Part of the TVL held in liquidity pools. */
  liquidityUsdc: string;
  tokenizedValueUsdc: string;
  holders: number;
  transactions: number;
  volumeUsdc: string;
  distributedUsdc: string;
  bridgedUsdc: string;
  rampedUsdc: string;
  /** How `transactions` splits. */
  transactionBreakdown: { trades: number; distributions: number; bridgeTransfers: number; rampOperations: number };
}

export interface PlatformMetrics {
  network: StellarNetwork;
  updatedAt: string;
  totals: MetricsTotals;
  assets: AssetMetrics[];
}

/** Stroop totals behind the published strings — what the daily snapshot stores. */
export interface MetricsSnapshotValues {
  tvl: bigint;
  tokenizedValue: bigint;
  holders: number;
  transactions: number;
  volume: bigint;
  distributed: bigint;
}

const sum = (values: bigint[]) => values.reduce((a, b) => a + b, 0n);
/** shares (stroops) × price (stroops per whole share) → USDC stroops. */
const valueOf = (shares: bigint, price: bigint) => (shares * price) / STROOPS;

/** Pure computation of every published figure. */
export function computeMetrics(input: MetricsInput): {
  metrics: Omit<PlatformMetrics, 'updatedAt'>;
  values: MetricsSnapshotValues;
} {
  const investors = new Set<string>();
  let holdings = 0n;
  let tokenized = 0n;
  let liquidity = 0n;
  let tradeCount = 0;
  let volume = 0n;

  const assets: AssetMetrics[] = input.assets.map((asset) => {
    const excluded = new Set(asset.nonInvestors);
    const rows = input.holders.filter((h) => h.assetSlug === asset.slug && h.balance > 0n && !excluded.has(h.address));
    for (const row of rows) investors.add(row.address);

    const shares = sum(rows.map((r) => r.balance));
    const held = valueOf(shares, asset.price);
    const tokenizedValue = BigInt(asset.totalShares) * asset.price;
    // A pool holds USDC and shares; both are value locked on the platform.
    const pooled = sum(
      input.pools.filter((p) => p.assetSlug === asset.slug).map((p) => p.pay + valueOf(p.shares, asset.price)),
    );
    holdings += held;
    tokenized += tokenizedValue;
    liquidity += pooled;

    // The operator trades to seed and test the pools: that is not market activity.
    const trades = input.trades.filter((t) => t.assetSlug === asset.slug && !excluded.has(t.address));
    const assetVolume = sum(trades.map((t) => t.usdc ?? 0n));
    tradeCount += trades.length;
    volume += assetVolume;
    const payments = input.payments.filter((p) => p.assetSlug === asset.slug);
    return {
      slug: asset.slug,
      symbol: asset.symbol,
      name: asset.name,
      kind: asset.kind,
      priceUsdc: stroopsToUnits(asset.price),
      totalShares: asset.totalShares,
      sharesHeld: stroopsToUnits(shares),
      holders: rows.length,
      tvlUsdc: stroopsToUnits(held + pooled),
      liquidityUsdc: stroopsToUnits(pooled),
      tokenizedValueUsdc: stroopsToUnits(tokenizedValue),
      trades: trades.length,
      volumeUsdc: stroopsToUnits(assetVolume),
      distributions: payments.length,
      distributedUsdc: stroopsToUnits(sum(payments.map((p) => p.amount))),
      tokenId: asset.tokenId,
      saleId: asset.saleId,
    };
  });

  const known = new Set(input.assets.map((a) => a.slug));
  const payments = input.payments.filter((p) => known.has(p.assetSlug));
  const distributed = sum(payments.map((p) => p.amount));
  // CCTP amounts carry 6 decimals; Stellar USDC has 7.
  const bridged = sum(input.bridged.map((b) => b.amount)) * 10n;
  const ramped = sum(input.ramps.map((r) => r.usdc));
  const tvl = holdings + liquidity;
  const breakdown = {
    trades: tradeCount,
    distributions: payments.length,
    bridgeTransfers: input.bridged.length,
    rampOperations: input.ramps.length,
  };
  const transactions =
    breakdown.trades + breakdown.distributions + breakdown.bridgeTransfers + breakdown.rampOperations;

  return {
    metrics: {
      network: METRICS_NETWORK,
      totals: {
        tvlUsdc: stroopsToUnits(tvl),
        investorHoldingsUsdc: stroopsToUnits(holdings),
        liquidityUsdc: stroopsToUnits(liquidity),
        tokenizedValueUsdc: stroopsToUnits(tokenized),
        holders: investors.size,
        transactions,
        volumeUsdc: stroopsToUnits(volume),
        distributedUsdc: stroopsToUnits(distributed),
        bridgedUsdc: stroopsToUnits(bridged),
        rampedUsdc: stroopsToUnits(ramped),
        transactionBreakdown: breakdown,
      },
      assets,
    },
    values: { tvl, tokenizedValue: tokenized, holders: investors.size, transactions, volume, distributed },
  };
}

// ---- loading ----------------------------------------------------------------

/** The operator account, when this process holds one of its keys. It never counts as an investor. */
function operatorAddress(): string | null {
  const secret = process.env.STELLAR_DISTRIBUTOR_ADMIN_SECRET || process.env.STELLAR_FEE_SPONSOR_SECRET || '';
  try {
    return secret ? Keypair.fromSecret(secret).publicKey() : null;
  } catch {
    return null;
  }
}

/** Addresses that hold an asset's shares without being investors. */
export function nonInvestorAddresses(
  asset: StellarAsset,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const configured = (env.STELLAR_SNAPSHOT_EXCLUDE ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean);
  return [
    ...new Set(
      [asset.saleId, operatorAddress(), ...getVenueAddresses(asset), ...configured].filter((a): a is string => !!a),
    ),
  ];
}

/** Current price of one whole share: the sale contract's price, else the configured hint. */
async function sharePrice(asset: StellarAsset): Promise<bigint> {
  try {
    const price = await readSalePrice(getNetworkProfile(asset.network), asset.saleId);
    if (typeof price === 'bigint' && price > 0n) return price;
  } catch (error) {
    log.warn(`sale price of ${asset.slug} unreadable, using the configured hint`, error);
  }
  return unitsToStroops(String(asset.priceHintUsdc ?? 0));
}

/**
 * Ramp rows a public figure may count: completed alfredpay payouts. A payout
 * row is written by the server from an alfredpay quote (it is the only kind
 * that carries a payout currency) and completed from alfredpay's own status.
 */
export const VERIFIED_RAMP_FILTER = {
  provider: 'alfred',
  payoutCurrency: { not: null },
  completedAt: { not: null },
} as const;

const toStroops = (value: string | null): bigint => {
  if (!value) return 0n;
  try {
    return unitsToStroops(value);
  } catch {
    return 0n;
  }
};

export const metricsAssets = (): StellarAsset[] =>
  STELLAR_ASSETS.filter((a) => a.network === METRICS_NETWORK && a.tokenId && a.saleId);

export async function loadMetricsInput(): Promise<MetricsInput> {
  const assets = metricsAssets();
  const slugs = assets.map((a) => a.slug);

  const [prices, holders, trades, pools, entries, sdpPayouts, bridged, ramps] = await Promise.all([
    Promise.all(assets.map(sharePrice)),
    prisma.stellarHolder.findMany({ where: { assetSlug: { in: slugs }, balance: { gt: 0n } } }),
    prisma.stellarTrade.findMany({
      where: { assetSlug: { in: slugs }, network: METRICS_NETWORK },
      select: { assetSlug: true, kind: true, address: true, usdc: true },
    }),
    prisma.stellarPoolState.findMany({
      where: { assetSlug: { in: slugs }, network: METRICS_NETWORK },
      select: { assetSlug: true, shares: true, pay: true },
    }),
    // Distributor payments, pushed or claimed.
    prisma.distributionEntry.findMany({
      where: { network: METRICS_NETWORK, paidAt: { not: null }, cycle: { assetSlug: { in: slugs } } },
      select: { amount: true, cycle: { select: { assetSlug: true } } },
    }),
    // SDP payments that went through.
    prisma.distributionPayout.findMany({
      where: { channel: 'sdp', status: 'success', round: { network: METRICS_NETWORK, assetSlug: { in: slugs } } },
      select: { amount: true, round: { select: { assetSlug: true } } },
    }),
    prisma.cctpTransfer.findMany({
      where: { stellarNetwork: METRICS_NETWORK, status: 'minted' },
      select: { amount: true },
    }),
    // Only fiat operations the server itself verified: alfredpay payouts, whose
    // amounts and status come from alfredpay's API. SEP-24 rows (MoneyGram) are
    // mirrored from what the browser reports, so anyone could post one — they
    // stay out of public figures until they are checked on-chain.
    prisma.rampTransaction.findMany({
      where: { network: METRICS_NETWORK, ...VERIFIED_RAMP_FILTER },
      select: { direction: true, amountIn: true, amountOut: true },
    }),
  ]);

  return {
    assets: assets.map((asset, i) => ({
      slug: asset.slug,
      symbol: asset.symbol,
      name: asset.name,
      kind: asset.kind,
      totalShares: asset.totalShares,
      tokenId: asset.tokenId,
      saleId: asset.saleId,
      price: prices[i],
      nonInvestors: nonInvestorAddresses(asset),
    })),
    holders,
    trades,
    pools,
    payments: [
      ...entries.map((e) => ({ assetSlug: e.cycle.assetSlug, amount: e.amount })),
      ...sdpPayouts.map((p) => ({ assetSlug: p.round.assetSlug, amount: p.amount })),
    ],
    bridged,
    // The USDC leg of a ramp: what arrives on a deposit, what leaves on a withdrawal.
    ramps: ramps.map((r) => ({
      direction: r.direction,
      usdc: r.direction === 'deposit' ? toStroops(r.amountOut ?? r.amountIn) : toStroops(r.amountIn),
    })),
  };
}

/** Current metrics, computed fresh. */
export async function computePlatformMetrics(): Promise<{ metrics: PlatformMetrics; values: MetricsSnapshotValues }> {
  const { metrics, values } = computeMetrics(await loadMetricsInput());
  return { metrics: { ...metrics, updatedAt: new Date().toISOString() }, values };
}

/** Current metrics, cached for a minute (page and API share the entry). */
export async function getPlatformMetrics(): Promise<PlatformMetrics> {
  const cached = await getFromCache<PlatformMetrics>(CACHE_KEY);
  if (cached) return cached;
  const { metrics } = await computePlatformMetrics();
  await setCache(CACHE_KEY, metrics, CACHE_SECONDS);
  return metrics;
}

// ---- daily history ----------------------------------------------------------

export interface MetricsHistoryPoint {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  tvlUsdc: string;
  tokenizedValueUsdc: string;
  holders: number;
  transactions: number;
  volumeUsdc: string;
  distributedUsdc: string;
}

/** UTC midnight of the day `at` falls on. */
export const utcDay = (at: Date = new Date()): Date =>
  new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));

/**
 * Writes today's row (one per UTC day, overwritten through the day so it ends
 * on the day's closing values). Called by the indexer worker after each pass.
 */
export async function recordDailyMetrics(at: Date = new Date()): Promise<void> {
  const { values } = await computePlatformMetrics();
  const day = utcDay(at);
  await prisma.stellarMetricDaily.upsert({
    where: { network_day: { network: METRICS_NETWORK, day } },
    create: { network: METRICS_NETWORK, day, ...values },
    update: values,
  });
}

export async function getMetricsHistory(days = 180): Promise<MetricsHistoryPoint[]> {
  const rows = await prisma.stellarMetricDaily.findMany({
    where: { network: METRICS_NETWORK },
    orderBy: { day: 'desc' },
    take: days,
  });
  return rows.reverse().map((row) => ({
    day: row.day.toISOString().slice(0, 10),
    tvlUsdc: stroopsToUnits(row.tvl),
    tokenizedValueUsdc: stroopsToUnits(row.tokenizedValue),
    holders: row.holders,
    transactions: row.transactions,
    volumeUsdc: stroopsToUnits(row.volume),
    distributedUsdc: stroopsToUnits(row.distributed),
  }));
}
