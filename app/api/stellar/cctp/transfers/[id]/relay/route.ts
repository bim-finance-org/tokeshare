// Manual retry of one CCTP transfer ("check now" in the panel, e.g. right
// after the recipient opened a USDC trustline).
//
// The request carries nothing but the transfer id: message and attestation are
// fetched from Iris by the stored burn hash and verified again, exactly as the
// worker does (lib/cctp/relay.ts). The funds can only reach the recipient named
// in the burn, so the route needs no wallet proof — but every accepted call can
// cost the fee sponsor a transaction, hence the tight limits.

import { NextResponse } from 'next/server';
import { guard, handleError, jsonError } from '@/lib/cctp/http';
import { relayTransferById, toPublicTransfer } from '@/lib/cctp/transfers';
import { rateLimit, rateLimitHeaders } from '@/lib/ratelimit';
import { CctpTransferIdSchema } from '@/lib/schemas/cctp';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const stop = await guard(request, 'relay', 20, 3600);
  if (stop) return stop;

  const id = CctpTransferIdSchema.safeParse((await params).id);
  if (!id.success) return jsonError('Invalid transfer id', 400);

  // Per transfer too, whatever the caller's address: one look a minute is plenty.
  const perTransfer = await rateLimit(request, {
    key: 'api:cctp:relay-transfer',
    limit: 2,
    windowSec: 60,
    identifier: id.data,
  });
  if (!perTransfer.success) {
    return NextResponse.json(
      { error: 'This transfer was checked a moment ago' },
      { status: 429, headers: rateLimitHeaders(perTransfer) },
    );
  }

  try {
    const result = await relayTransferById(id.data);
    if (!result) return jsonError('Unknown transfer', 404);
    return NextResponse.json({ transfer: toPublicTransfer(result.transfer) });
  } catch (error) {
    return handleError('cctp relay', error);
  }
}
