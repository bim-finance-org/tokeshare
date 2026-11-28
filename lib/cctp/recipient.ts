// Can this Stellar address receive bridged USDC right now?
//
// `mint_and_forward` ends with a USDC transfer to the recipient. A classic
// account (G…, or the base account of a muxed M… address) must exist and hold
// a USDC trustline, or the whole call fails; a contract (C…) needs neither.
// The same check gates the burn in the browser and the relay on the server.
//
// Client-safe (plain Horizon read).

import type { StellarNetworkProfile } from '@/config/stellar';
import { recipientBaseAccount } from './encode';

export interface RecipientReadiness {
  /** Classic account that needs the trustline; null for a contract recipient. */
  account: string | null;
  /** The account exists on the ledger (always true for a contract). */
  exists: boolean;
  /** The account trusts the network's USDC (always true for a contract). */
  hasTrustline: boolean;
  /** USDC sent to this address will be credited. */
  ready: boolean;
}

export async function readRecipientReadiness(
  profile: StellarNetworkProfile,
  recipient: string,
): Promise<RecipientReadiness> {
  const account = recipientBaseAccount(recipient);
  if (account === null) return { account: null, exists: true, hasTrustline: true, ready: true };

  const response = await fetch(`${profile.horizonUrl}/accounts/${account}`, { cache: 'no-store' });
  if (response.status === 404) return { account, exists: false, hasTrustline: false, ready: false };
  if (!response.ok) throw new Error(`Could not load the Stellar account (${response.status})`);

  const data = (await response.json()) as { balances?: { asset_code?: string; asset_issuer?: string }[] };
  const hasTrustline = (data.balances ?? []).some(
    (balance) => balance.asset_code === profile.pay.code && balance.asset_issuer === profile.pay.issuer,
  );
  return { account, exists: true, hasTrustline, ready: hasTrustline };
}
