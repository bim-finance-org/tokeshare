// Client for Iris, Circle's attestation API (CCTP V2). Public, no API key.
//
//   GET {iris}/v2/messages/{sourceDomain}?transactionHash=0x…
//
// A burn is unknown (404) for a few seconds, then listed as
// `pending_confirmations` with an empty message (`0x`) and the attestation
// `PENDING` until the source chain reaches hard finality (about 15–19 minutes
// from Base), then `complete` with both. When Stellar is involved Iris returns
// its decoded address fields as `null`, so callers parse `message` themselves
// (lib/cctp/encode.ts → decodeCctpMessage) and nothing decoded is exposed here.
//
// Read-only; usable from the server, the worker and the CLI.

import { isHex, type Hex } from 'viem';
import { getCctpConfig } from '@/config/cctp';
import type { StellarNetwork } from '@/config/stellar';

const TIMEOUT_MS = 15_000;
const RETRIES = 2;
const RETRY_DELAY_MS = 750;

export type IrisStatus = 'pending_confirmations' | 'complete';

export interface IrisMessage {
  status: IrisStatus;
  /** Raw message bytes; null while Iris has not published them yet (`0x`). */
  message: Hex | null;
  /** Circle's signatures over the message; null while `PENDING`. */
  attestation: Hex | null;
  /** Nonce Circle assigned to the message (bytes32 hex), when known. */
  eventNonce: string | null;
  cctpVersion: number | null;
  /** Why Circle is holding the message back, if it says so. */
  delayReason: string | null;
}

/** A message that can be delivered: attested, with its bytes and signatures. */
export type AttestedIrisMessage = IrisMessage & { status: 'complete'; message: Hex; attestation: Hex };

export class IrisError extends Error {
  constructor(
    message: string,
    /** HTTP status, or 0 for a network failure / timeout. */
    readonly status: number,
  ) {
    super(message);
    this.name = 'IrisError';
  }
}

export const BURN_TX_HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;

export const isAttested = (message: IrisMessage): message is AttestedIrisMessage =>
  message.status === 'complete' && message.message !== null && message.attestation !== null;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Non-empty, well-formed hex or null (`0x`, `PENDING`, missing…). */
function hexOrNull(value: unknown): Hex | null {
  if (typeof value !== 'string' || value.length <= 2 || value.length % 2 !== 0) return null;
  return isHex(value, { strict: true }) ? value : null;
}

function normalize(raw: unknown): IrisMessage | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const entry = raw as Record<string, unknown>;
  const message = hexOrNull(entry.message);
  const attestation = hexOrNull(entry.attestation);
  // `complete` without its bytes cannot be delivered: treat it as still pending.
  const status: IrisStatus =
    entry.status === 'complete' && message && attestation ? 'complete' : 'pending_confirmations';
  return {
    status,
    message,
    attestation,
    eventNonce: typeof entry.eventNonce === 'string' && entry.eventNonce.length > 2 ? entry.eventNonce : null,
    cctpVersion: typeof entry.cctpVersion === 'number' ? entry.cctpVersion : null,
    delayReason: typeof entry.delayReason === 'string' ? entry.delayReason : null,
  };
}

export interface FetchIrisOptions {
  /** Extra attempts after a network failure, a 429 or a 5xx (default 2). */
  retries?: number;
  retryDelayMs?: number;
}

/**
 * Messages emitted by a burn transaction, in log order. Returns `null` when
 * Iris does not know the transaction (yet): a normal state right after the
 * burn, not an error. Throws IrisError for anything else.
 */
export async function fetchIrisMessages(
  network: StellarNetwork,
  sourceDomain: number,
  burnTxHash: string,
  options: FetchIrisOptions = {},
): Promise<IrisMessage[] | null> {
  if (!Number.isInteger(sourceDomain) || sourceDomain < 0) throw new IrisError('Invalid CCTP source domain', 400);
  if (!BURN_TX_HASH_PATTERN.test(burnTxHash)) throw new IrisError('Invalid burn transaction hash', 400);

  const url = `${getCctpConfig(network).irisBaseUrl}/v2/messages/${sourceDomain}?transactionHash=${burnTxHash}`;
  const retries = options.retries ?? RETRIES;
  const retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;

  let lastError: IrisError = new IrisError('Iris request failed', 0);
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0) await sleep(retryDelayMs * attempt);

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: 'no-store',
      });
    } catch (error) {
      lastError = new IrisError(`Iris is unreachable: ${error instanceof Error ? error.message : String(error)}`, 0);
      continue;
    }

    if (response.status === 404) return null;
    if (response.status === 429 || response.status >= 500) {
      lastError = new IrisError(`Iris request failed (${response.status})`, response.status);
      continue;
    }
    if (!response.ok) throw new IrisError(`Iris request failed (${response.status})`, response.status);

    const body = (await response.json().catch(() => null)) as { messages?: unknown } | null;
    if (!body || !Array.isArray(body.messages)) throw new IrisError('Unexpected Iris response', 502);
    return body.messages.map(normalize).filter((message): message is IrisMessage => message !== null);
  }
  throw lastError;
}
