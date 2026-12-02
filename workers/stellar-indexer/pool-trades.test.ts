import { describe, expect, it } from 'vitest';
import { classifyPoolTrade, type TransferLeg } from './pool-trades';

// Legs copied from the transfer events of the mainnet transactions of
// 2026-12-01 (docs/stellar/tranche-3-plan.md, WS-C), addresses shortened.
const OPERATOR = 'G-OPERATOR';
const INVESTOR = 'G-INVESTOR';
const PAIR = 'C-SOROSWAP-PAIR';
const AQUA_POOL = 'C-AQUARIUS-POOL';
const AQUA_ROUTER = 'C-AQUARIUS-ROUTER';
const VENUES = new Set([PAIR, AQUA_POOL, AQUA_ROUTER]);

const leg = (from: string, to: string, amount: bigint): TransferLeg => ({ from, to, amount });

describe('classifyPoolTrade', () => {
  it('reads a Soroswap purchase (tx 7c7c8576…3ebc)', () => {
    const trade = classifyPoolTrade(PAIR, [leg(PAIR, OPERATOR, 98_715n)], [leg(OPERATOR, PAIR, 5_000_000n)], VENUES);
    expect(trade).toEqual({ kind: 'buy', address: OPERATOR, shares: 98_715n, usdc: 5_000_000n });
  });

  it('reads a Soroswap sale (tx 9f5f7102…6125)', () => {
    const trade = classifyPoolTrade(PAIR, [leg(OPERATOR, PAIR, 98_715n)], [leg(PAIR, OPERATOR, 4_970_256n)], VENUES);
    expect(trade).toEqual({ kind: 'sell', address: OPERATOR, shares: 98_715n, usdc: 4_970_256n });
  });

  it('reads an Aquarius purchase and sale (tx f3b5213e…9873, e81e815d…aad1)', () => {
    expect(
      classifyPoolTrade(AQUA_POOL, [leg(AQUA_POOL, OPERATOR, 98_715n)], [leg(OPERATOR, AQUA_POOL, 5_000_000n)], VENUES),
    ).toEqual({ kind: 'buy', address: OPERATOR, shares: 98_715n, usdc: 5_000_000n });
    expect(
      classifyPoolTrade(AQUA_POOL, [leg(OPERATOR, AQUA_POOL, 98_715n)], [leg(AQUA_POOL, OPERATOR, 4_970_182n)], VENUES),
    ).toEqual({ kind: 'sell', address: OPERATOR, shares: 98_715n, usdc: 4_970_182n });
  });

  it('does not take a liquidity deposit for a sale (tx d9eab289…0212, aa1f7fe5…0bd2)', () => {
    expect(
      classifyPoolTrade(PAIR, [leg(OPERATOR, PAIR, 10_000_000n)], [leg(OPERATOR, PAIR, 500_000_000n)], VENUES),
    ).toBeNull();
    expect(
      classifyPoolTrade(
        AQUA_POOL,
        [leg(OPERATOR, AQUA_POOL, 10_000_000n)],
        [leg(OPERATOR, AQUA_POOL, 500_000_000n)],
        VENUES,
      ),
    ).toBeNull();
  });

  it('does not take a liquidity withdrawal for a purchase', () => {
    expect(
      classifyPoolTrade(PAIR, [leg(PAIR, OPERATOR, 10_000_000n)], [leg(PAIR, OPERATOR, 500_000_000n)], VENUES),
    ).toBeNull();
  });

  it('records nothing while the USDC leg is unknown', () => {
    expect(classifyPoolTrade(PAIR, [leg(PAIR, INVESTOR, 98_715n)], [], VENUES)).toBeNull();
  });

  it('ignores transfers that do not touch the pool', () => {
    expect(
      classifyPoolTrade(PAIR, [leg(OPERATOR, INVESTOR, 1_000n)], [leg(OPERATOR, AQUA_POOL, 5_000n)], VENUES),
    ).toBeNull();
  });

  it('follows the shares through a custodial router to the investor', () => {
    // Multi-hop swap: the router stands between the pool and the investor.
    const bought = classifyPoolTrade(
      AQUA_POOL,
      [leg(AQUA_POOL, AQUA_ROUTER, 98_715n), leg(AQUA_ROUTER, INVESTOR, 98_715n)],
      [leg(AQUA_ROUTER, AQUA_POOL, 5_000_000n)],
      VENUES,
    );
    expect(bought).toEqual({ kind: 'buy', address: INVESTOR, shares: 98_715n, usdc: 5_000_000n });

    const sold = classifyPoolTrade(
      AQUA_POOL,
      [leg(INVESTOR, AQUA_ROUTER, 98_715n), leg(AQUA_ROUTER, AQUA_POOL, 98_715n)],
      [leg(AQUA_POOL, AQUA_ROUTER, 4_970_182n)],
      VENUES,
    );
    expect(sold).toEqual({ kind: 'sell', address: INVESTOR, shares: 98_715n, usdc: 4_970_182n });
  });

  it('records nothing when the investor cannot be identified', () => {
    expect(
      classifyPoolTrade(
        AQUA_POOL,
        [leg(AQUA_POOL, AQUA_ROUTER, 98_715n)],
        [leg(AQUA_ROUTER, AQUA_POOL, 5_000n)],
        VENUES,
      ),
    ).toBeNull();
  });

  it('nets several transfers of the same transaction', () => {
    const trade = classifyPoolTrade(
      PAIR,
      [leg(PAIR, INVESTOR, 60_000n), leg(PAIR, INVESTOR, 40_000n)],
      [leg(INVESTOR, PAIR, 3_000_000n), leg(INVESTOR, PAIR, 2_000_000n)],
      VENUES,
    );
    expect(trade).toEqual({ kind: 'buy', address: INVESTOR, shares: 100_000n, usdc: 5_000_000n });
  });
});
