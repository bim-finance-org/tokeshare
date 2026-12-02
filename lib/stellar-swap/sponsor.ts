// Which swap transactions the platform pays the fees of.
//
// Exactly one shape per venue, checked argument by argument: a swap of one of
// our assets against USDC, on our pool, for the account that signed. Anything
// else is refused, so the relay cannot be used to sponsor arbitrary calls
// (docs/stellar/tranche-3-plan.md, D12).

import { Address, scValToNative, type Transaction, type xdr } from '@stellar/stellar-sdk';
import { getNetworkProfile, type StellarNetwork } from '@/config/stellar';
import { STELLAR_ASSETS, type StellarAsset, type StellarVenue } from '@/config/stellar-assets';
import { liveVenues } from './index';
import { sortTokenIds } from './tokens';

/** Highest inner fee the sponsor matches, in stroops (2 XLM). A swap costs about 0.03 XLM. */
export const MAX_SPONSORED_SWAP_FEE = 20_000_000n;

const native = (value: xdr.ScVal): unknown => {
  try {
    return scValToNative(value);
  } catch {
    return undefined;
  }
};

const samePair = (tokens: unknown, expected: string[]): boolean =>
  Array.isArray(tokens) && tokens.length === expected.length && expected.every((id, i) => tokens[i] === id);

function isSoroswapSwap(args: xdr.ScVal[], pair: [string, string], trader: string): boolean {
  if (args.length !== 5) return false;
  const path = native(args[2]);
  const to = native(args[3]);
  // The path is the pair itself, in either direction: no hop through another token.
  return (samePair(path, pair) || samePair(path, [pair[1], pair[0]])) && to === trader;
}

function isAquariusSwap(args: xdr.ScVal[], venue: StellarVenue, pair: [string, string], trader: string): boolean {
  if (args.length !== 7 || !venue.poolIndex) return false;
  const [user, tokens, tokenIn, tokenOut, poolIndex] = args.slice(0, 5).map(native);
  return (
    user === trader &&
    samePair(tokens, sortTokenIds(pair[0], pair[1])) &&
    typeof tokenIn === 'string' &&
    typeof tokenOut === 'string' &&
    tokenIn !== tokenOut &&
    pair.includes(tokenIn) &&
    pair.includes(tokenOut) &&
    poolIndex instanceof Uint8Array &&
    Buffer.from(poolIndex).toString('hex') === venue.poolIndex.toLowerCase()
  );
}

/**
 * True when `inner` is a single swap of a registry asset against the payment
 * asset, on one of that asset's pools, for the transaction's own source
 * account, with a fee the sponsor accepts to match.
 */
export function isSponsorableSwap(
  inner: Transaction,
  network: StellarNetwork,
  assets: StellarAsset[] = STELLAR_ASSETS,
): boolean {
  if (inner.operations.length !== 1) return false;
  if (BigInt(inner.fee) > MAX_SPONSORED_SWAP_FEE) return false;
  const op = inner.operations[0];
  if (op.type !== 'invokeHostFunction') return false;
  if (op.source && op.source !== inner.source) return false;
  const func = op.func;
  if (func.type !== 'hostFunctionTypeInvokeContract') return false;

  const invocation = func.invokeContract;
  const target = Address.fromScAddress(invocation.contractAddress).toString();
  const method = invocation.functionName.toString();
  const args = invocation.args;
  const pay = getNetworkProfile(network).pay.sacId;

  return assets
    .filter((asset) => asset.network === network && asset.tokenId)
    .some((asset) =>
      liveVenues(asset).some((venue) => {
        if (venue.routerAddress !== target) return false;
        const pair: [string, string] = [asset.tokenId, pay];
        if (venue.type === 'soroswap') {
          return method === 'swap_exact_tokens_for_tokens' && isSoroswapSwap(args, pair, inner.source);
        }
        return method === 'swap' && isAquariusSwap(args, venue, pair, inner.source);
      }),
    );
}
