// Secondary market of a Stellar RWA asset: one quote per venue for a trade,
// and the transaction that executes it on a pool.
//
// A trade can execute on the primary sale contract (fixed price, buyback with a
// fee and a limited float) or on a liquidity pool. Every venue is asked, the
// best is proposed (docs/stellar/tranche-3-plan.md, D9). A venue that cannot be
// read is reported as unavailable instead of failing the whole quote.
//
// Runs in the browser and on the server: it only reads the chain by simulation.

import { TransactionBuilder, type xdr } from '@stellar/stellar-sdk';
import { getNetworkProfile, type StellarNetworkProfile } from '@/config/stellar';
import type { StellarAsset, StellarVenue, StellarVenueType } from '@/config/stellar-assets';
import { errorMessage } from '@/lib/error-message';
import { getServer, stroopsToUnits } from '@/lib/stellar';
import {
  quoteSell,
  readBuybackAvailable,
  readBuybackPrice,
  readFeeBps,
  readSaleAvailable,
  readSalePrice,
} from '@/lib/stellar-assets';
import { aquariusSwapOperation, quoteAquarius, readAquariusReserves } from './aquarius';
import { priceImpactBps, saleSharesFor, type PoolReserves, type SwapSide, type VenueQuote } from './quote';
import { quoteSoroswap, readSoroswapReserves, soroswapSwapOperation } from './soroswap';

/** Inclusion fee of a swap, in stroops; the Soroban resource fee is added by simulation. */
const INCLUSION_FEE = '100000';

/** Venues of the asset whose pool exists. */
export const liveVenues = (asset: StellarAsset): StellarVenue[] =>
  (asset.venues ?? []).filter((venue) => Boolean(venue.poolAddress));

const unavailable = (venue: VenueQuote['venue'], label: string, feeBps: number, reason: string): VenueQuote => ({
  venue,
  label,
  amountOut: null,
  feeBps,
  unavailable: reason,
});

/** Input and output token contracts of a trade. */
export function swapTokens(asset: StellarAsset, side: SwapSide): { tokenIn: string; tokenOut: string } {
  const pay = getNetworkProfile(asset.network).pay.sacId;
  return side === 'buy' ? { tokenIn: pay, tokenOut: asset.tokenId } : { tokenIn: asset.tokenId, tokenOut: pay };
}

async function quoteSale(
  profile: StellarNetworkProfile,
  asset: StellarAsset,
  side: SwapSide,
  amountIn: bigint,
): Promise<VenueQuote> {
  const label = 'Tokeshare';
  if (side === 'buy') {
    const [price, available] = await Promise.all([
      readSalePrice(profile, asset.saleId),
      readSaleAvailable(profile, asset.saleId),
    ]);
    const shares = saleSharesFor(amountIn, price);
    if (shares <= 0n) return unavailable('sale', label, 0, 'Amount too small');
    if (shares > available) {
      return unavailable('sale', label, 0, `Only ${stroopsToUnits(available)} ${asset.symbol} left in the sale`);
    }
    return { venue: 'sale', label, amountOut: shares, feeBps: 0 };
  }

  const [price, capacity, feeBps] = await Promise.all([
    readBuybackPrice(profile, asset.saleId),
    readBuybackAvailable(profile, asset.saleId),
    readFeeBps(profile, asset.saleId),
  ]);
  if (price <= 0n) return unavailable('sale', label, feeBps, 'Buyback closed');
  if (amountIn > capacity) {
    return unavailable('sale', label, feeBps, `Buyback limited to ${stroopsToUnits(capacity)} ${asset.symbol}`);
  }
  // quote_sell is the exact net amount `sell` pays, fee and rounding included.
  const net = await quoteSell(profile, asset.saleId, amountIn);
  return net > 0n
    ? { venue: 'sale', label, amountOut: net, feeBps }
    : unavailable('sale', label, feeBps, 'Amount too small');
}

async function quotePool(
  profile: StellarNetworkProfile,
  asset: StellarAsset,
  venue: StellarVenue,
  side: SwapSide,
  amountIn: bigint,
): Promise<VenueQuote> {
  const { tokenIn, tokenOut } = swapTokens(asset, side);
  const [reserves, amountOut]: [PoolReserves, bigint] =
    venue.type === 'soroswap'
      ? await Promise.all([
          readSoroswapReserves(profile, venue, asset.tokenId),
          quoteSoroswap(profile, venue, tokenIn, tokenOut, amountIn),
        ])
      : await Promise.all([
          readAquariusReserves(profile, venue, asset.tokenId),
          quoteAquarius(profile, venue, tokenIn, tokenOut, amountIn),
        ]);
  if (reserves.pay <= 0n || reserves.shares <= 0n) {
    return { ...unavailable(venue.type, venue.label, venue.feeBps, 'No liquidity'), reserves };
  }
  if (amountOut <= 0n) return { ...unavailable(venue.type, venue.label, venue.feeBps, 'Amount too small'), reserves };
  const [reserveIn, reserveOut] = side === 'buy' ? [reserves.pay, reserves.shares] : [reserves.shares, reserves.pay];
  return {
    venue: venue.type,
    label: venue.label,
    amountOut,
    feeBps: venue.feeBps,
    reserves,
    priceImpactBps: priceImpactBps(amountIn, amountOut, reserveIn, reserveOut),
  };
}

/**
 * One quote per venue for an exact-input trade: the primary sale first, then
 * each live pool in registry order. Never throws for a single venue.
 */
export async function getSwapQuotes(asset: StellarAsset, side: SwapSide, amountIn: bigint): Promise<VenueQuote[]> {
  if (amountIn <= 0n) return [];
  const profile = getNetworkProfile(asset.network);
  const guarded = (venue: VenueQuote['venue'], label: string, feeBps: number, quote: Promise<VenueQuote>) =>
    quote.catch((error) => unavailable(venue, label, feeBps, errorMessage(error, 'Quote unavailable')));
  return Promise.all([
    guarded('sale', 'Tokeshare', 0, quoteSale(profile, asset, side, amountIn)),
    ...liveVenues(asset).map((venue) =>
      guarded(venue.type, venue.label, venue.feeBps, quotePool(profile, asset, venue, side, amountIn)),
    ),
  ]);
}

/** Reserves of every live pool of the asset. A pool that cannot be read is left out. */
export async function getPoolReserves(
  asset: StellarAsset,
): Promise<Array<{ venue: StellarVenueType; label: string; reserves: PoolReserves }>> {
  const profile = getNetworkProfile(asset.network);
  const read = (venue: StellarVenue) =>
    venue.type === 'soroswap'
      ? readSoroswapReserves(profile, venue, asset.tokenId)
      : readAquariusReserves(profile, venue, asset.tokenId);
  const results = await Promise.all(
    liveVenues(asset).map((venue) =>
      read(venue)
        .then((reserves) => ({ venue: venue.type, label: venue.label, reserves }))
        .catch(() => null),
    ),
  );
  return results.filter((result) => result !== null);
}

/** The swap operation on `venueType`, selling exactly `amountIn` for at least `minOut`. */
export function swapOperation(
  asset: StellarAsset,
  venueType: StellarVenueType,
  params: { side: SwapSide; user: string; amountIn: bigint; minOut: bigint },
): xdr.Operation {
  const venue = liveVenues(asset).find((v) => v.type === venueType);
  if (!venue) throw new Error(`${asset.symbol} has no ${venueType} pool`);
  if (params.amountIn <= 0n || params.minOut <= 0n) throw new Error('Enter an amount');
  const swap = {
    ...swapTokens(asset, params.side),
    user: params.user,
    amountIn: params.amountIn,
    minOut: params.minOut,
  };
  return venue.type === 'soroswap' ? soroswapSwapOperation(venue, swap) : aquariusSwapOperation(venue, swap);
}

/**
 * Builds the swap transaction for the trader to sign: simulated, with the
 * Soroban footprint, authorization and resource fee attached.
 */
export async function buildSwapXdr(
  asset: StellarAsset,
  venueType: StellarVenueType,
  params: { side: SwapSide; user: string; amountIn: bigint; minOut: bigint },
): Promise<string> {
  const profile = getNetworkProfile(asset.network);
  const server = getServer(profile.rpcUrl);
  const account = await server.getAccount(params.user);
  const tx = new TransactionBuilder(account, { fee: INCLUSION_FEE, networkPassphrase: profile.networkPassphrase })
    .addOperation(swapOperation(asset, venueType, params))
    .setTimeout(180)
    .build();
  return (await server.prepareTransaction(tx)).toXDR();
}
