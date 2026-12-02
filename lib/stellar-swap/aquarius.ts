// Aquarius: quotes and swap operations. Reads go to the pool; swaps go through
// the router, which holds the input token on the way in and the output token
// on the way out — which is why the router is allowlisted on the asset's token
// (docs/stellar/tranche-3-plan.md, D7).

import { Address, Contract, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { StellarNetworkProfile } from '@/config/stellar';
import type { StellarVenue } from '@/config/stellar-assets';
import { simulateCall } from '@/lib/stellar-assets';
import type { PoolReserves } from './quote';
import { sortTokenIds, tokenIndex } from './tokens';

const u128 = (value: bigint) => nativeToScVal(value, { type: 'u128' });
const u32 = (value: number) => nativeToScVal(value, { type: 'u32' });

/** The pool's index in the router, as the 32 bytes `swap` expects. */
export function aquariusPoolIndex(venue: StellarVenue): Buffer {
  const index = Buffer.from(venue.poolIndex ?? '', 'hex');
  if (index.length !== 32) throw new Error(`${venue.label}: the pool index is missing from the venues registry`);
  return index;
}

/** Reserves of the pool, mapped from token order to roles. */
export async function readAquariusReserves(
  profile: StellarNetworkProfile,
  venue: StellarVenue,
  shareToken: string,
): Promise<PoolReserves> {
  const reserves = (await simulateCall(profile, venue.poolAddress, 'get_reserves')) as bigint[];
  const shareAt = tokenIndex(shareToken, shareToken, profile.pay.sacId);
  return { shares: reserves[shareAt], pay: reserves[1 - shareAt] };
}

/** Output of an exact-input swap, pool fee included. */
export async function quoteAquarius(
  profile: StellarNetworkProfile,
  venue: StellarVenue,
  tokenIn: string,
  tokenOut: string,
  amountIn: bigint,
): Promise<bigint> {
  const out = await simulateCall(
    profile,
    venue.poolAddress,
    'estimate_swap',
    u32(tokenIndex(tokenIn, tokenIn, tokenOut)),
    u32(tokenIndex(tokenOut, tokenIn, tokenOut)),
    u128(amountIn),
  );
  return out as bigint;
}

/** `router.swap`: sells exactly `amountIn` on our pool, reverts below `minOut`. */
export function aquariusSwapOperation(
  venue: StellarVenue,
  params: { user: string; tokenIn: string; tokenOut: string; amountIn: bigint; minOut: bigint },
): xdr.Operation {
  const tokens = sortTokenIds(params.tokenIn, params.tokenOut);
  return new Contract(venue.routerAddress).call(
    'swap',
    new Address(params.user).toScVal(),
    xdr.ScVal.scvVec(tokens.map((id) => new Address(id).toScVal())),
    new Address(params.tokenIn).toScVal(),
    new Address(params.tokenOut).toScVal(),
    xdr.ScVal.scvBytes(aquariusPoolIndex(venue)),
    u128(params.amountIn),
    u128(params.minOut),
  );
}
