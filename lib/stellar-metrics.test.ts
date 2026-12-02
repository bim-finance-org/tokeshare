import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/lib/redis', () => ({ getFromCache: vi.fn(), setCache: vi.fn() }));

const { computeMetrics, nonInvestorAddresses, utcDay, METRIC_DEFINITIONS, VERIFIED_RAMP_FILTER } =
  await import('./stellar-metrics');
const { STELLAR_ASSETS } = await import('@/config/stellar-assets');

// Every published figure must be recomputable from the chain, so the
// definitions are pinned here: who counts as a holder, what enters the TVL,
// what a transaction is.

const SHARE = 10_000_000n; // one whole share
const USDC = 10_000_000n; // one USDC
const SALE = 'CSALE';
const POOL = 'CPOOL';
const OPERATOR = 'GOPERATOR';

const asset = (overrides: Record<string, unknown> = {}) => ({
  slug: 'tfw001',
  symbol: 'TFW_001',
  name: 'Tokeshare forwill001',
  kind: 'vehicle',
  totalShares: 100,
  tokenId: 'CTOKEN',
  saleId: SALE,
  price: 50n * USDC,
  nonInvestors: [SALE, POOL, OPERATOR],
  ...overrides,
});

const empty = { holders: [], trades: [], pools: [], payments: [], bridged: [], ramps: [] };

describe('computeMetrics', () => {
  it('counts only investors as holders and only their shares in the TVL', () => {
    const { metrics, values } = computeMetrics({
      ...empty,
      assets: [asset()],
      holders: [
        { assetSlug: 'tfw001', address: SALE, balance: 97n * SHARE }, // unsold inventory
        { assetSlug: 'tfw001', address: POOL, balance: 1n * SHARE }, // liquidity pool
        { assetSlug: 'tfw001', address: OPERATOR, balance: 1n * SHARE },
        { assetSlug: 'tfw001', address: 'GALICE', balance: SHARE / 2n },
        { assetSlug: 'tfw001', address: 'GBOB', balance: SHARE / 2n },
        { assetSlug: 'tfw001', address: 'GGONE', balance: 0n }, // sold everything
      ],
    });

    expect(metrics.totals.holders).toBe(2);
    expect(metrics.assets[0]).toMatchObject({ holders: 2, sharesHeld: '1', tvlUsdc: '50', tokenizedValueUsdc: '5000' });
    expect(metrics.totals).toMatchObject({
      tvlUsdc: '50',
      investorHoldingsUsdc: '50',
      liquidityUsdc: '0',
      tokenizedValueUsdc: '5000',
    });
    expect(values.tvl).toBe(50n * USDC);
  });

  it('counts an investor holding two assets once', () => {
    const { metrics } = computeMetrics({
      ...empty,
      assets: [
        asset(),
        asset({ slug: 'other', symbol: 'OTH', saleId: 'CSALE2', nonInvestors: ['CSALE2'], price: 10n * USDC }),
      ],
      holders: [
        { assetSlug: 'tfw001', address: 'GALICE', balance: SHARE },
        { assetSlug: 'other', address: 'GALICE', balance: 3n * SHARE },
        { assetSlug: 'other', address: 'GBOB', balance: SHARE },
      ],
    });
    expect(metrics.totals.holders).toBe(2);
    expect(metrics.assets.map((a) => a.holders)).toEqual([1, 2]);
    // 1 × 50 + 4 × 10
    expect(metrics.totals.tvlUsdc).toBe('90');
  });

  it('keeps fractional shares exact', () => {
    const { metrics } = computeMetrics({
      ...empty,
      assets: [asset()],
      holders: [{ assetSlug: 'tfw001', address: 'GALICE', balance: 300_000n }], // 0.03 share
    });
    expect(metrics.assets[0].sharesHeld).toBe('0.03');
    expect(metrics.assets[0].tvlUsdc).toBe('1.5');
  });

  it('adds up transactions and volumes by kind', () => {
    const { metrics, values } = computeMetrics({
      ...empty,
      assets: [asset()],
      trades: [
        { assetSlug: 'tfw001', kind: 'buy', address: 'GALICE', usdc: 50n * USDC },
        { assetSlug: 'tfw001', kind: 'sell', address: 'GALICE', usdc: (475n * USDC) / 10n },
        { assetSlug: 'tfw001', kind: 'buy', address: 'GBOB', usdc: null }, // USDC leg not indexed yet
      ],
      payments: [
        { assetSlug: 'tfw001', amount: 1n * USDC },
        { assetSlug: 'tfw001', amount: 2n * USDC },
      ],
      bridged: [{ amount: 25_000_000n }], // 25 USDC, 6 decimals
      ramps: [
        { direction: 'deposit', usdc: 100n * USDC },
        { direction: 'withdrawal', usdc: 40n * USDC },
      ],
    });

    expect(metrics.totals.transactionBreakdown).toEqual({
      trades: 3,
      distributions: 2,
      bridgeTransfers: 1,
      rampOperations: 2,
    });
    expect(metrics.totals.transactions).toBe(8);
    expect(metrics.totals).toMatchObject({
      volumeUsdc: '97.5',
      distributedUsdc: '3',
      bridgedUsdc: '25',
      rampedUsdc: '140',
    });
    expect(metrics.assets[0]).toMatchObject({ trades: 3, volumeUsdc: '97.5', distributions: 2, distributedUsdc: '3' });
    expect(values).toMatchObject({ transactions: 8, volume: (975n * USDC) / 10n, distributed: 3n * USDC });
  });

  it('adds what the pools hold to the TVL: their USDC plus their shares at the share price', () => {
    const { metrics, values } = computeMetrics({
      ...empty,
      assets: [asset()],
      holders: [
        { assetSlug: 'tfw001', address: POOL, balance: 1n * SHARE }, // counted through the pool reserves, not as a holder
        { assetSlug: 'tfw001', address: 'GALICE', balance: SHARE / 2n },
      ],
      pools: [
        { assetSlug: 'tfw001', shares: 1n * SHARE, pay: 50n * USDC },
        { assetSlug: 'tfw001', shares: SHARE / 2n, pay: 100n * USDC },
        { assetSlug: 'tres', shares: 9n * SHARE, pay: 9n * USDC }, // not a published asset
      ],
    });

    // Pools: (50 + 1 × 50) + (100 + 0.5 × 50) = 225. Investors: 0.5 × 50 = 25.
    expect(metrics.totals).toMatchObject({ liquidityUsdc: '225', investorHoldingsUsdc: '25', tvlUsdc: '250' });
    expect(metrics.totals.holders).toBe(1);
    expect(metrics.assets[0]).toMatchObject({ liquidityUsdc: '225', tvlUsdc: '250', holders: 1 });
    expect(values.tvl).toBe(250n * USDC);
  });

  it("counts pool swaps like sale trades, and leaves out the operator's own trades", () => {
    const { metrics } = computeMetrics({
      ...empty,
      assets: [asset()],
      trades: [
        { assetSlug: 'tfw001', kind: 'buy', address: 'GALICE', usdc: 50n * USDC }, // sale
        { assetSlug: 'tfw001', kind: 'sell', address: 'GBOB', usdc: 5n * USDC }, // pool swap
        { assetSlug: 'tfw001', kind: 'buy', address: OPERATOR, usdc: USDC / 2n }, // pool test by the operator
        { assetSlug: 'tfw001', kind: 'sell', address: OPERATOR, usdc: USDC / 2n },
      ],
    });

    expect(metrics.totals.transactionBreakdown.trades).toBe(2);
    expect(metrics.totals.volumeUsdc).toBe('55');
    expect(metrics.assets[0]).toMatchObject({ trades: 2, volumeUsdc: '55' });
  });

  it('ignores rows of assets that are not published', () => {
    const { metrics } = computeMetrics({
      ...empty,
      assets: [asset()],
      holders: [{ assetSlug: 'tres', address: 'GALICE', balance: SHARE }],
      trades: [{ assetSlug: 'tres', kind: 'buy', address: 'GALICE', usdc: 10n * USDC }],
      payments: [{ assetSlug: 'tres', amount: USDC }],
    });
    expect(metrics.totals).toMatchObject({
      holders: 0,
      transactions: 0,
      volumeUsdc: '0',
      distributedUsdc: '0',
      tvlUsdc: '0',
    });
  });

  it('is all zeros, not an error, on an empty platform', () => {
    const { metrics } = computeMetrics({ ...empty, assets: [] });
    expect(metrics.totals).toMatchObject({ tvlUsdc: '0', tokenizedValueUsdc: '0', holders: 0, transactions: 0 });
    expect(metrics.assets).toEqual([]);
  });
});

describe('nonInvestorAddresses', () => {
  const tfw = STELLAR_ASSETS.find((a) => a.slug === 'tfw001')!;

  it('always leaves out the sale contract and the venues of the asset', () => {
    const excluded = nonInvestorAddresses(tfw, {});
    expect(excluded).toContain(tfw.saleId);
    for (const venue of tfw.venues ?? []) {
      if (venue.poolAddress) expect(excluded).toContain(venue.poolAddress);
      if (venue.routerHoldsTokens) expect(excluded).toContain(venue.routerAddress);
    }
  });

  it('honours STELLAR_SNAPSHOT_EXCLUDE, like the distribution snapshot', () => {
    expect(nonInvestorAddresses(tfw, { STELLAR_SNAPSHOT_EXCLUDE: ' GAAA , GBBB ' })).toEqual(
      expect.arrayContaining(['GAAA', 'GBBB']),
    );
  });
});

describe('utcDay', () => {
  it('truncates to the UTC day, whatever the hour', () => {
    expect(utcDay(new Date('2026-12-01T23:59:59Z')).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(utcDay(new Date('2026-12-02T00:00:01Z')).toISOString()).toBe('2026-12-02T00:00:00.000Z');
  });
});

describe('METRIC_DEFINITIONS', () => {
  it('defines every headline figure', () => {
    for (const key of ['tvl', 'holders', 'transactions', 'volume'] as const) {
      expect(METRIC_DEFINITIONS[key].length).toBeGreaterThan(20);
    }
  });
});

describe('VERIFIED_RAMP_FILTER', () => {
  // SEP-24 rows are mirrored from the browser: a public figure must never count them.
  it('only lets completed alfredpay payouts into public figures', () => {
    expect(VERIFIED_RAMP_FILTER).toEqual({
      provider: 'alfred',
      payoutCurrency: { not: null },
      completedAt: { not: null },
    });
  });
});
