// CCTP transfers (USDC from Base/Polygon to Stellar).
//
// POST registers a burn so the worker can finish it on Stellar even if the
// browser is closed. The body carries a transaction hash and the recipient the
// caller expects — the amount, sender and recipient that get stored are read
// from the burn itself (lib/cctp/transfers.ts). Public like the burn it
// mirrors: anyone holding the hash could read the same data on-chain.
//
// GET lists a recipient's transfers: addresses, hashes, amounts and status.

import { NextResponse } from 'next/server';
import { CCTP_NETWORK, isCctpChainKey } from '@/config/cctp';
import { guard, handleError, jsonError } from '@/lib/cctp/http';
import { listTransfers, registerTransfer, toPublicTransfer } from '@/lib/cctp/transfers';
import { CctpListQuerySchema, CctpRegisterSchema } from '@/lib/schemas/cctp';

export async function POST(request: Request) {
  // Each call can cost an Iris request and a source-chain read.
  const stop = await guard(request, 'register', 30, 3600);
  if (stop) return stop;

  const parsed = CctpRegisterSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return jsonError(parsed.error.issues[0]?.message ?? 'Invalid request', 400);
  const { chain, burnTxHash, recipient } = parsed.data;
  if (!isCctpChainKey(chain)) return jsonError('Unknown source chain', 400);

  try {
    const { transfer, created } = await registerTransfer({ network: CCTP_NETWORK, chain, burnTxHash, recipient });
    return NextResponse.json({ transfer: toPublicTransfer(transfer) }, { status: created ? 201 : 200 });
  } catch (error) {
    return handleError('cctp register', error);
  }
}

export async function GET(request: Request) {
  const stop = await guard(request, 'list', 120, 60);
  if (stop) return stop;

  const parsed = CctpListQuerySchema.safeParse({ address: new URL(request.url).searchParams.get('address') ?? '' });
  if (!parsed.success) return jsonError('Invalid Stellar address', 400);

  try {
    const transfers = await listTransfers(CCTP_NETWORK, parsed.data.address);
    return NextResponse.json({ transfers: transfers.map(toPublicTransfer) });
  } catch (error) {
    return handleError('cctp list', error);
  }
}
