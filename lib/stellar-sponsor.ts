// Fee sponsoring: the platform wraps a transaction the investor signed in a
// fee-bump transaction, so an investor with no XLM can still act. The inner
// transaction and its signature are untouched.
//
// Deciding WHICH transactions are sponsored is the caller's job: each relay
// route accepts a short list of exact shapes, or it would be an open relay.
//
// Server only: reads STELLAR_FEE_SPONSOR_SECRET.

import { Keypair, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import type { StellarNetworkProfile } from '@/config/stellar';
import { submitSignedXdr } from '@/lib/stellar';

/**
 * Submits `inner`, fee-bumped by the sponsor account when one is configured.
 * Without a sponsor the investor's own fee applies: the transaction still
 * goes through for a wallet that holds XLM. Returns the transaction hash.
 */
export async function sponsorAndSubmit(profile: StellarNetworkProfile, inner: Transaction): Promise<string> {
  const sponsorSecret = process.env.STELLAR_FEE_SPONSOR_SECRET;
  if (!sponsorSecret) return submitSignedXdr(profile, inner.toXDR());

  const sponsor = Keypair.fromSecret(sponsorSecret);
  // Total outer fee = base fee × (inner operations + 1); matching the inner fee
  // per operation doubles it. Ample headroom, and only consumed resources are
  // actually charged.
  const bump = TransactionBuilder.buildFeeBumpTransaction(sponsor, inner.fee, inner, profile.networkPassphrase);
  bump.sign(sponsor);
  return submitSignedXdr(profile, bump.toXDR());
}
