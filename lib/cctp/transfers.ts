// CctpTransfer rows: registering a burn, listing a recipient's transfers, and
// the worker loop that advances them.
//
// A row is only ever written from what the server read itself: the burn's
// `MessageSent` event on the source chain (available at once) or Circle's
// attested message (available 15–19 minutes after a Base burn). The browser
// supplies a transaction hash and the recipient it expects — both are checked
// against the burn, never stored as given.
//
// Server-side only. Never import from a client component.

import type { CctpTransfer } from '@prisma/client';
import { formatUnits } from 'viem';
import {
  CCTP_MIN_AMOUNT,
  CCTP_USDC_DECIMALS,
  getEnabledCctpChain,
  type CctpChainKey,
  type CctpSourceChain,
} from '@/config/cctp';
import type { StellarNetwork } from '@/config/stellar';
import { errorMessage } from '@/lib/error-message';
import { prisma } from '@/lib/prisma';
import {
  bytes32ToEvmAddress,
  checkForwarderMessage,
  decodeCctpMessage,
  isValidStellarRecipient,
  type DecodedCctpMessage,
} from './encode';
import { BURN_TX_HASH_PATTERN, fetchIrisMessages, isAttested, type IrisMessage } from './iris';
import { MINTING_STALE_MS, relayTransfer, type CctpTransferStatus, type RelayOutcome } from './relay';
import { readBurnMessages } from './source';

/** A refusal with the HTTP status the route should answer with. */
export class CctpRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The same request may succeed later (burn not visible yet). */
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'CctpRequestError';
  }
}

// ---- public shape ----------------------------------------------------------

/** What the API returns: addresses, hashes and amounts — no internal error text. */
export interface PublicCctpTransfer {
  id: string;
  network: string;
  sourceChain: string;
  burnTxHash: string;
  evmSender: string;
  recipient: string;
  /** Burned amount in 6-decimals units, as a string. */
  amount: string;
  /** The same amount as a decimal USDC string, e.g. "12.5". */
  amountUsdc: string;
  status: CctpTransferStatus;
  mintTxHash: string | null;
  createdAt: string;
  updatedAt: string;
}

export const toPublicTransfer = (row: CctpTransfer): PublicCctpTransfer => ({
  id: row.id,
  network: row.stellarNetwork,
  sourceChain: row.sourceChain,
  burnTxHash: row.burnTxHash,
  evmSender: row.evmSender,
  recipient: row.recipient,
  amount: row.amount.toString(),
  amountUsdc: formatUnits(row.amount, CCTP_USDC_DECIMALS),
  status: row.status as CctpTransferStatus,
  mintTxHash: row.mintTxHash,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

// ---- registration ----------------------------------------------------------

export interface RegisterInput {
  network: StellarNetwork;
  chain: CctpChainKey;
  burnTxHash: string;
  /** Recipient the caller expects; must match the burn's hook data. */
  recipient: string;
}

export interface RegisterDeps {
  fetchMessages(network: StellarNetwork, sourceDomain: number, burnTxHash: string): Promise<IrisMessage[] | null>;
  readBurn(network: StellarNetwork, chain: CctpSourceChain, burnTxHash: string): Promise<DecodedCctpMessage[] | null>;
  find(network: StellarNetwork, sourceDomain: number, burnTxHash: string): Promise<CctpTransfer | null>;
  create(data: {
    stellarNetwork: string;
    sourceChain: string;
    sourceDomain: number;
    burnTxHash: string;
    evmSender: string;
    recipient: string;
    amount: bigint;
    status: CctpTransferStatus;
  }): Promise<CctpTransfer>;
}

const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';

const defaultRegisterDeps: RegisterDeps = {
  fetchMessages: (network, sourceDomain, burnTxHash) => fetchIrisMessages(network, sourceDomain, burnTxHash),
  readBurn: (network, chain, burnTxHash) => readBurnMessages(network, chain, burnTxHash),
  find: (stellarNetwork, sourceDomain, burnTxHash) =>
    prisma.cctpTransfer.findUnique({
      where: { stellarNetwork_sourceDomain_burnTxHash: { stellarNetwork, sourceDomain, burnTxHash } },
    }),
  create: (data) => prisma.cctpTransfer.create({ data }),
};

const NOT_VISIBLE_YET = 'This burn is not visible yet. It will be picked up as soon as the network confirms it.';

/**
 * Registers a burn so the worker finishes it. Idempotent: the same hash
 * returns the existing row. Throws CctpRequestError for anything refused.
 */
export async function registerTransfer(
  input: RegisterInput,
  overrides: Partial<RegisterDeps> = {},
): Promise<{ transfer: CctpTransfer; created: boolean }> {
  const deps: RegisterDeps = { ...defaultRegisterDeps, ...overrides };
  const { network, recipient } = input;

  const chain = getEnabledCctpChain(network, input.chain);
  if (!chain) throw new CctpRequestError('This source chain is not enabled', 400);
  if (!BURN_TX_HASH_PATTERN.test(input.burnTxHash)) throw new CctpRequestError('Invalid transaction hash', 400);
  if (!isValidStellarRecipient(recipient)) throw new CctpRequestError('Invalid Stellar address', 400);
  const burnTxHash = input.burnTxHash.toLowerCase();

  const existing = await deps.find(network, chain.domain, burnTxHash);
  if (existing) return { transfer: confirmRecipient(existing, recipient), created: false };

  // Attested by Circle already (late registration, or a fast chain)?
  let irisKnowsIt = false;
  let attested: DecodedCctpMessage[] = [];
  try {
    const messages = await deps.fetchMessages(network, chain.domain, burnTxHash);
    irisKnowsIt = messages !== null && messages.length > 0;
    attested = decodeAll((messages ?? []).filter(isAttested).map((message) => message.message));
  } catch {
    // Iris being down must not block a registration the source chain can settle.
  }

  let candidates = attested;
  let status: CctpTransferStatus = 'attested';
  if (candidates.length === 0) {
    // Usual case right after the burn: read it from its own transaction.
    status = 'burned';
    let onChain: DecodedCctpMessage[] | null;
    try {
      onChain = await deps.readBurn(network, chain, burnTxHash);
    } catch (error) {
      if (/reverted/i.test(errorMessage(error, ''))) {
        throw new CctpRequestError('The burn transaction failed on the source chain', 422);
      }
      throw new CctpRequestError('The burn transaction could not be read right now. Try again shortly.', 503, true);
    }
    if (onChain === null) throw new CctpRequestError(NOT_VISIBLE_YET, 404, true);
    candidates = onChain;
  }

  if (candidates.length === 0) {
    // Circle lists the transaction but we could not read its message yet:
    // the attested copy will settle it.
    if (irisKnowsIt) throw new CctpRequestError(NOT_VISIBLE_YET, 404, true);
    throw new CctpRequestError('This transaction contains no CCTP burn', 422);
  }

  let rejection = '';
  let burn: DecodedCctpMessage | null = null;
  for (const candidate of candidates) {
    const check = checkForwarderMessage(candidate, { network, sourceDomains: [chain.domain], recipient });
    if (check.ok) {
      burn = candidate;
      break;
    }
    rejection = check.reason;
  }
  if (!burn) throw new CctpRequestError(`This burn cannot be relayed: ${rejection}`, 422);

  if (burn.body.amount < CCTP_MIN_AMOUNT) {
    throw new CctpRequestError(
      `Transfers under ${formatUnits(CCTP_MIN_AMOUNT, CCTP_USDC_DECIMALS)} USDC are not relayed by Tokeshare`,
      422,
    );
  }

  try {
    const transfer = await deps.create({
      stellarNetwork: network,
      sourceChain: chain.key,
      sourceDomain: chain.domain,
      burnTxHash,
      evmSender: bytes32ToEvmAddress(burn.body.messageSender),
      recipient,
      amount: burn.body.amount,
      status,
    });
    return { transfer, created: true };
  } catch (error) {
    // Two registrations of the same burn raced: the other one won.
    if (isUniqueViolation(error)) {
      const winner = await deps.find(network, chain.domain, burnTxHash);
      if (winner) return { transfer: confirmRecipient(winner, recipient), created: false };
    }
    throw error;
  }
}

/** An existing row is the truth; a caller naming another recipient is told so. */
function confirmRecipient(row: CctpTransfer, recipient: string): CctpTransfer {
  if (row.recipient !== recipient) throw new CctpRequestError('This burn pays a different Stellar address', 409);
  return row;
}

function decodeAll(messages: string[]): DecodedCctpMessage[] {
  const decoded: DecodedCctpMessage[] = [];
  for (const message of messages) {
    try {
      decoded.push(decodeCctpMessage(message));
    } catch {
      // Not a burn message.
    }
  }
  return decoded;
}

// ---- reads -----------------------------------------------------------------

/** A recipient's transfers on `network`, newest first. */
export const listTransfers = (network: StellarNetwork, recipient: string, take = 20): Promise<CctpTransfer[]> =>
  prisma.cctpTransfer.findMany({
    where: { stellarNetwork: network, recipient },
    orderBy: { createdAt: 'desc' },
    take,
  });

/** Manual retry of one transfer — the same verified relay as the worker's. */
export async function relayTransferById(id: string): Promise<{ transfer: CctpTransfer; outcome: RelayOutcome } | null> {
  const row = await prisma.cctpTransfer.findUnique({ where: { id } });
  if (!row) return null;
  const outcome = await relayTransfer(row, { manual: true });
  const transfer = await prisma.cctpTransfer.findUnique({ where: { id } });
  return { transfer: transfer ?? row, outcome };
}

// ---- worker loop -----------------------------------------------------------

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A burn never attested after this long is left to a manual retry. */
const BURNED_MAX_AGE_MS = 7 * DAY;
/** A recipient who never opens a trustline stops being polled after this long. */
const TRUSTLINE_MAX_AGE_MS = 30 * DAY;
/** Transfers examined per worker pass. */
const BATCH = 25;

/** Wait before the next look after `attempts` failures: 1, 2, 4… minutes, capped at one hour. */
export const backoffMs = (attempts: number): number =>
  attempts <= 0 ? 0 : Math.min(MINUTE * 2 ** (attempts - 1), HOUR);

export type DueRow = Pick<CctpTransfer, 'status' | 'attempts' | 'createdAt' | 'updatedAt'>;

/** Whether the worker should look at this transfer on this pass. */
export function isDue(row: DueRow, now: Date): boolean {
  const age = now.getTime() - row.createdAt.getTime();
  const idle = now.getTime() - row.updatedAt.getTime();
  switch (row.status) {
    case 'burned':
      // Every pass during the first hour (the attestation window), then every 10 minutes.
      if (age > BURNED_MAX_AGE_MS) return false;
      return idle >= Math.max(backoffMs(row.attempts), age > HOUR ? 10 * MINUTE : 0);
    case 'attested':
      return idle >= backoffMs(row.attempts);
    case 'needs_trustline':
      // The user is probably opening it right now; later, look less often.
      if (age > TRUSTLINE_MAX_AGE_MS) return false;
      return idle >= (age > DAY ? HOUR : 2 * MINUTE);
    case 'minting':
      // Abandoned mid-submission; the relay re-checks the nonce first.
      return idle >= MINTING_STALE_MS;
    default:
      return false; // minted, failed
  }
}

export interface CctpSyncResult {
  /** Transfers the relay looked at. */
  checked: number;
  minted: number;
  /** Still waiting for Circle or for a trustline. */
  waiting: number;
  errors: string[];
}

/** One worker pass over every transfer still in flight. Never throws for a single transfer. */
export async function advanceCctpTransfers(now: Date = new Date()): Promise<CctpSyncResult> {
  const result: CctpSyncResult = { checked: 0, minted: 0, waiting: 0, errors: [] };
  const rows = await prisma.cctpTransfer.findMany({
    where: { status: { in: ['burned', 'attested', 'needs_trustline', 'minting'] } },
    orderBy: { updatedAt: 'asc' },
    take: BATCH * 4,
  });

  for (const row of rows.filter((candidate) => isDue(candidate, now)).slice(0, BATCH)) {
    result.checked += 1;
    const outcome = await relayTransfer(row);
    if (outcome.status === 'minted') result.minted += 1;
    else if (outcome.detail === 'waiting_attestation' || outcome.detail === 'needs_trustline') result.waiting += 1;
    if (outcome.error) result.errors.push(`${row.id}: ${outcome.error}`);

    // A burn still waiting after an hour is paced by its `updatedAt`.
    if (outcome.detail === 'waiting_attestation' && now.getTime() - row.createdAt.getTime() > HOUR) {
      await prisma.cctpTransfer
        .update({ where: { id: row.id }, data: { updatedAt: new Date() } })
        .catch(() => undefined);
    }
  }
  return result;
}
