// Pure arithmetic of the secondary market: what a trade is worth on each venue
// and which venue to use. No network access here, so every rule is unit-tested.
//
// A trade always has an exact input: USDC to spend when buying, shares to sell
// when selling. Amounts are bigints in base units (7 decimals on Stellar).

import { STROOPS_PER_UNIT } from '@/config/stellar';
import type { StellarVenueType } from '@/config/stellar-assets';

export type SwapSide = 'buy' | 'sell';

/** Where a trade can execute: the primary sale contract, or a liquidity pool. */
export type SwapVenueId = 'sale' | StellarVenueType;

/** Reserves of a pool, by role rather than by token order. */
export interface PoolReserves {
  /** Payment asset (USDC) held by the pool. */
  pay: bigint;
  /** Shares held by the pool. */
  shares: bigint;
}

export interface VenueQuote {
  venue: SwapVenueId;
  /** Display name: "Tokeshare", "Soroswap", "Aquarius". */
  label: string;
  /** What the venue returns for the input, in base units of the output asset. Null when it cannot take the trade. */
  amountOut: bigint | null;
  /** Fee charged by the venue on this side of the trade, in basis points. */
  feeBps: number;
  /** Why the venue cannot take this trade. Set exactly when amountOut is null. */
  unavailable?: string;
  /** Pools only: reserves the quote was computed against. */
  reserves?: PoolReserves;
  /** Pools only: how far the trade's price is from the pool's current price, fee included, in basis points. */
  priceImpactBps?: number;
}

const UNIT = BigInt(STROOPS_PER_UNIT);
const BPS = 10_000n;

/** Slippage tolerances offered in the interface, in basis points. */
export const SLIPPAGE_CHOICES_BPS = [50, 100, 300] as const;
export const DEFAULT_SLIPPAGE_BPS = 100;

/**
 * Shares the sale contract delivers for `payIn` at `price` (payment base units
 * per whole share), rounded down: the buyer never pays more than they entered.
 */
export function saleSharesFor(payIn: bigint, price: bigint): bigint {
  if (payIn <= 0n || price <= 0n) return 0n;
  return (payIn * UNIT) / price;
}

/** The least the trader accepts after `slippageBps` of adverse price movement. */
export function minimumReceived(amountOut: bigint, slippageBps: number): bigint {
  const tolerance = BigInt(Math.max(0, Math.min(10_000, Math.round(slippageBps))));
  return (amountOut * (BPS - tolerance)) / BPS;
}

/**
 * Gap between the price a trade gets and the pool's price before it, in basis
 * points, pool fee included. 0 when the pool is empty or the trade is not
 * worse than the pool price.
 */
export function priceImpactBps(amountIn: bigint, amountOut: bigint, reserveIn: bigint, reserveOut: bigint): number {
  if (amountIn <= 0n || amountOut <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0;
  // execution price / pool price = (amountOut / amountIn) / (reserveOut / reserveIn)
  const ratio = (amountOut * reserveIn * BPS) / (amountIn * reserveOut);
  return ratio >= BPS ? 0 : Number(BPS - ratio);
}

/** Price of one whole share on a pool, in payment base units. Null for an empty pool. */
export function poolSharePrice(reserves: PoolReserves): bigint | null {
  if (reserves.shares <= 0n || reserves.pay <= 0n) return null;
  return (reserves.pay * UNIT) / reserves.shares;
}

/**
 * Price per whole share a quote works out to, in payment base units: what the
 * trader pays per share when buying, receives per share when selling.
 */
export function effectiveSharePrice(side: SwapSide, amountIn: bigint, amountOut: bigint): bigint | null {
  const [pay, shares] = side === 'buy' ? [amountIn, amountOut] : [amountOut, amountIn];
  if (pay <= 0n || shares <= 0n) return null;
  return (pay * UNIT) / shares;
}

/**
 * The venue that returns the most for the input. On a tie the earlier quote
 * wins, so callers list the primary sale first. Undefined when no venue can
 * take the trade.
 */
export function bestQuote(quotes: VenueQuote[]): VenueQuote | undefined {
  let best: VenueQuote | undefined;
  for (const quote of quotes) {
    if (quote.amountOut === null || quote.amountOut <= 0n) continue;
    if (!best || quote.amountOut > (best.amountOut as bigint)) best = quote;
  }
  return best;
}
