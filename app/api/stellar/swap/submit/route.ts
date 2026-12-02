// Secondary market: sponsor the fees of a trader-signed swap and submit it.
// The trader signed the inner transaction; the platform wraps it in a fee-bump
// so an investor holding no XLM (an email-login wallet, typically) can trade.
//
// Only a swap of one of our assets against USDC, on one of our pools, for the
// account that signed it, is relayed: see lib/stellar-swap/sponsor.ts. A swap
// that fails on-chain costs the sponsor a fraction of a cent and is throttled
// by the rate limit.

import { NextResponse } from 'next/server';
import { FeeBumpTransaction, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { getNetworkProfile, type StellarNetwork } from '@/config/stellar';
import { errorMessage } from '@/lib/error-message';
import { getLogger } from '@/lib/logger';
import { rateLimit, rateLimitHeaders } from '@/lib/ratelimit';
import { sponsorAndSubmit } from '@/lib/stellar-sponsor';
import { isSponsorableSwap } from '@/lib/stellar-swap/sponsor';

const log = getLogger('api:stellar-swap-submit');

export async function POST(request: Request) {
  // Every accepted call can cost the sponsor a fee.
  const limit = await rateLimit(request, { key: 'api:stellar-swap-submit', limit: 30, windowSec: 3600 });
  if (!limit.success) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429, headers: rateLimitHeaders(limit) });
  }

  const body = (await request.json().catch(() => ({}))) as { network?: string; signedXdr?: string };
  const network = body.network as StellarNetwork;
  if ((network !== 'mainnet' && network !== 'testnet') || typeof body.signedXdr !== 'string' || !body.signedXdr) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  const profile = getNetworkProfile(network);

  let inner: Transaction;
  try {
    const parsed = TransactionBuilder.fromXDR(body.signedXdr, profile.networkPassphrase);
    if (parsed instanceof FeeBumpTransaction) {
      return NextResponse.json({ error: 'Already fee-bumped' }, { status: 400 });
    }
    inner = parsed;
  } catch {
    return NextResponse.json({ error: 'Malformed transaction' }, { status: 400 });
  }
  if (!isSponsorableSwap(inner, network)) {
    return NextResponse.json({ error: 'Transaction not eligible for sponsorship' }, { status: 400 });
  }

  try {
    const hash = await sponsorAndSubmit(profile, inner);
    return NextResponse.json({ hash });
  } catch (error) {
    log.error('sponsored swap failed', error);
    return NextResponse.json({ error: errorMessage(error, 'Submit failed') }, { status: 500 });
  }
}
