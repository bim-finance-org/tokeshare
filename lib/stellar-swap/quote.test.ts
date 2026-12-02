import { describe, expect, it } from 'vitest';
import {
  bestQuote,
  effectiveSharePrice,
  minimumReceived,
  poolSharePrice,
  priceImpactBps,
  saleSharesFor,
  type VenueQuote,
} from './quote';

const usdc = (units: number) => BigInt(Math.round(units * 1e7));
const shares = usdc;

const quote = (venue: VenueQuote['venue'], amountOut: bigint | null): VenueQuote => ({
  venue,
  label: venue,
  amountOut,
  feeBps: 0,
  ...(amountOut === null ? { unavailable: 'closed' } : {}),
});

describe('saleSharesFor', () => {
  it('converts USDC to shares at the sale price', () => {
    expect(saleSharesFor(usdc(0.5), usdc(50))).toBe(shares(0.01));
    expect(saleSharesFor(usdc(50), usdc(50))).toBe(shares(1));
  });

  it('rounds down, so the buyer never pays more than entered', () => {
    // 1 USDC at 3 USDC per share = 0.3333333… share
    expect(saleSharesFor(usdc(1), usdc(3))).toBe(3_333_333n);
  });

  it('returns nothing for a zero amount or an unset price', () => {
    expect(saleSharesFor(0n, usdc(50))).toBe(0n);
    expect(saleSharesFor(usdc(1), 0n)).toBe(0n);
  });
});

describe('minimumReceived', () => {
  it('applies the tolerance and rounds down', () => {
    expect(minimumReceived(98_715n, 100)).toBe(97_727n);
    expect(minimumReceived(1_000_000n, 50)).toBe(995_000n);
    expect(minimumReceived(1_000_000n, 0)).toBe(1_000_000n);
  });

  it('clamps a tolerance outside 0–100 %', () => {
    expect(minimumReceived(1_000n, -5)).toBe(1_000n);
    expect(minimumReceived(1_000n, 20_000)).toBe(0n);
  });
});

describe('priceImpactBps', () => {
  it('matches the first mainnet test swap: 0.5 USDC into a 50 USDC / 1 share pool', () => {
    // Received 0.0098715 share where the pool price gave 0.01: 1.285 % worse, fee included.
    expect(priceImpactBps(usdc(0.5), 98_715n, usdc(50), shares(1))).toBe(129);
  });

  it('grows with the size of the trade', () => {
    const small = priceImpactBps(usdc(0.5), 98_715n, usdc(50), shares(1));
    // 10 USDC into the same pool returns about 0.1662 share
    const large = priceImpactBps(usdc(10), 1_662_000n, usdc(50), shares(1));
    expect(large).toBeGreaterThan(small);
    expect(large).toBeGreaterThan(1_500);
  });

  it('is zero for an empty pool or an empty trade', () => {
    expect(priceImpactBps(usdc(1), 1n, 0n, shares(1))).toBe(0);
    expect(priceImpactBps(0n, 0n, usdc(50), shares(1))).toBe(0);
  });
});

describe('prices', () => {
  it('reads the pool price from its reserves', () => {
    expect(poolSharePrice({ pay: usdc(50), shares: shares(1) })).toBe(usdc(50));
    expect(poolSharePrice({ pay: usdc(50.5), shares: 9_901_285n })).toBe(510_034_808n);
    expect(poolSharePrice({ pay: 0n, shares: 0n })).toBeNull();
  });

  it('expresses a quote as a price per share on both sides', () => {
    expect(effectiveSharePrice('buy', usdc(0.5), shares(0.01))).toBe(usdc(50));
    expect(effectiveSharePrice('sell', shares(0.01), usdc(0.475))).toBe(usdc(47.5));
    expect(effectiveSharePrice('buy', usdc(1), 0n)).toBeNull();
  });
});

describe('bestQuote', () => {
  it('picks the venue returning the most', () => {
    const quotes = [quote('sale', 100_000n), quote('soroswap', 98_715n), quote('aquarius', 98_700n)];
    expect(bestQuote(quotes)?.venue).toBe('sale');
    expect(bestQuote([quote('sale', 4_750_000n), quote('soroswap', 4_970_256n)])?.venue).toBe('soroswap');
  });

  it('ignores venues that cannot take the trade', () => {
    expect(bestQuote([quote('sale', null), quote('soroswap', 0n), quote('aquarius', 10n)])?.venue).toBe('aquarius');
    expect(bestQuote([quote('sale', null), quote('soroswap', null)])).toBeUndefined();
    expect(bestQuote([])).toBeUndefined();
  });

  it('keeps the earlier venue on a tie, so the primary sale wins when listed first', () => {
    expect(bestQuote([quote('sale', 100n), quote('soroswap', 100n)])?.venue).toBe('sale');
    expect(bestQuote([quote('soroswap', 100n), quote('aquarius', 100n)])?.venue).toBe('soroswap');
  });
});
