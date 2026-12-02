// Token ordering shared by Soroswap and Aquarius: both protocols key a pool by
// its two token contracts in ascending order of their raw 32-byte ids, and
// report reserves in that order.

import { StrKey } from '@stellar/stellar-sdk';

/** The two contract ids in the order the protocols use. */
export function sortTokenIds(a: string, b: string): [string, string] {
  return Buffer.compare(StrKey.decodeContract(a), StrKey.decodeContract(b)) <= 0 ? [a, b] : [b, a];
}

/** Position (0 or 1) of `token` in the sorted pair. */
export function tokenIndex(token: string, a: string, b: string): 0 | 1 {
  return sortTokenIds(a, b)[0] === token ? 0 : 1;
}
