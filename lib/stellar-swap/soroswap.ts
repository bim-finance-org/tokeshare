// Soroswap: quotes and swap operations, by direct calls to the router and the
// pair. The Soroswap aggregator is deliberately not used: it takes its
// commission in the input token, which an allowlisted asset cannot pay
// (docs/stellar/tranche-3-plan.md, D6).
//
// Transfers go straight between the trader and the pair; the router never
// holds tokens.

import { Address, Contract, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { StellarNetworkProfile } from '@/config/stellar';
import type { StellarVenue } from '@/config/stellar-assets';
import { simulateCall } from '@/lib/stellar-assets';
import type { PoolReserves } from './quote';
import { tokenIndex } from './tokens';

/** How long a signed swap stays valid, in seconds. */
const DEADLINE_SECONDS = 600;

const i128 = (value: bigint) => nativeToScVal(value, { type: 'i128' });
const addressVec = (ids: string[]) => xdr.ScVal.scvVec(ids.map((id) => new Address(id).toScVal()));

/** Reserves of the pair, mapped from token order to roles. */
export async function readSoroswapReserves(
  profile: StellarNetworkProfile,
  venue: StellarVenue,
  shareToken: string,
): Promise<PoolReserves> {
  const reserves = (await simulateCall(profile, venue.poolAddress, 'get_reserves')) as [bigint, bigint];
  const shareAt = tokenIndex(shareToken, shareToken, profile.pay.sacId);
  return { shares: reserves[shareAt], pay: reserves[1 - shareAt] };
}

/** Output of an exact-input swap, pool fee included. */
export async function quoteSoroswap(
  profile: StellarNetworkProfile,
  venue: StellarVenue,
  tokenIn: string,
  tokenOut: string,
  amountIn: bigint,
): Promise<bigint> {
  const amounts = (await simulateCall(
    profile,
    venue.routerAddress,
    'router_get_amounts_out',
    i128(amountIn),
    addressVec([tokenIn, tokenOut]),
  )) as bigint[];
  return amounts[amounts.length - 1];
}

/** `router.swap_exact_tokens_for_tokens`: sells exactly `amountIn`, reverts below `minOut`. */
export function soroswapSwapOperation(
  venue: StellarVenue,
  params: { user: string; tokenIn: string; tokenOut: string; amountIn: bigint; minOut: bigint; now?: Date },
): xdr.Operation {
  const deadline = Math.floor((params.now ?? new Date()).getTime() / 1000) + DEADLINE_SECONDS;
  return new Contract(venue.routerAddress).call(
    'swap_exact_tokens_for_tokens',
    i128(params.amountIn),
    i128(params.minOut),
    addressVec([params.tokenIn, params.tokenOut]),
    new Address(params.user).toScVal(),
    nativeToScVal(BigInt(deadline), { type: 'u64' }),
  );
}
