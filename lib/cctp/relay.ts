// CCTP relay: finishes a registered transfer on Stellar.
//
// Circle runs no forwarding service for Stellar, so somebody has to call
// `CctpForwarder.mint_and_forward(message, attestation)`. We do, with the fee
// sponsor as transaction source: the investor needs no XLM.
//
// What this function may act on comes from two places only: our own row
// (written by the server when the burn was registered) and Iris, queried by
// burn transaction hash. A message or an attestation is NEVER accepted from a
// client. Before spending a fee, the attested message must be bound for
// Stellar (domain 27), minted to and deliverable by OUR forwarder, burned on
// one of our enabled source chains, and pay exactly the registered recipient
// and amount.
//
// Idempotent by construction — the worker, a manual retry and a restart can
// all run it on the same row:
//   - the MessageTransmitter's `is_nonce_used` is read before anything is
//     signed: a message already delivered (by us, or by anyone else — the call
//     is public) reconciles the row to `minted` without a transaction;
//   - the row is claimed atomically (`minting`) before signing, so two relays
//     never sign for the same transfer;
//   - a submission whose outcome is unknown stays `minting` with its hash, and
//     is only retried once it has expired (transactions are valid 3 minutes)
//     and the nonce is confirmed unused.
//
// Server-side only. Never import from a client component.

import { Keypair } from '@stellar/stellar-sdk';
import type { Hex } from 'viem';
import { enabledCctpChains } from '@/config/cctp';
import { getNetworkProfile, type StellarNetwork } from '@/config/stellar';
import { errorMessage } from '@/lib/error-message';
import { prisma } from '@/lib/prisma';
import { checkForwarderMessage, decodeCctpMessage, type DecodedCctpMessage } from './encode';
import { fetchIrisMessages, isAttested, type IrisMessage } from './iris';
import { readRecipientReadiness, type RecipientReadiness } from './recipient';
import { getMintTxStatus, isNonceUsed, mintAndForward, type MintResult, type MintTxStatus } from './stellar';

export type CctpTransferStatus = 'burned' | 'attested' | 'needs_trustline' | 'minting' | 'minted' | 'failed';

/** Failed relay attempts after which the worker stops and the row is `failed`. */
export const MAX_RELAY_ATTEMPTS = 8;
/**
 * A `minting` row older than this was abandoned (crash, or an unconfirmed
 * submission). Longer than the 180 s validity of the transaction, so the
 * previous attempt has either landed or expired.
 */
export const MINTING_STALE_MS = 5 * 60_000;

/** The columns of a CctpTransfer row the relay reads. */
export interface RelayTransfer {
  id: string;
  stellarNetwork: string;
  sourceDomain: number;
  burnTxHash: string;
  recipient: string;
  amount: bigint;
  status: string;
  mintTxHash: string | null;
  attempts: number;
  updatedAt: Date;
}

export interface RelayUpdate {
  status?: CctpTransferStatus;
  mintTxHash?: string | null;
  lastError?: string | null;
  attempts?: number;
}

/** Everything the relay touches outside its own logic — replaced by fakes in tests. */
export interface RelayDeps {
  fetchMessages(network: StellarNetwork, sourceDomain: number, burnTxHash: string): Promise<IrisMessage[] | null>;
  /** CCTP domains of the source chains currently enabled on `network`. */
  enabledSourceDomains(network: StellarNetwork): number[];
  readRecipient(network: StellarNetwork, recipient: string): Promise<RecipientReadiness>;
  isNonceUsed(network: StellarNetwork, nonce: Hex): Promise<boolean>;
  getMintTxStatus(network: StellarNetwork, hash: string): Promise<MintTxStatus>;
  mint(
    network: StellarNetwork,
    message: Hex,
    attestation: Hex,
    onSigned: (hash: string) => Promise<void>,
  ): Promise<MintResult>;
  update(id: string, data: RelayUpdate): Promise<void>;
  /**
   * Atomically moves the row to `minting`. Returns false when it is not in one
   * of `from` (nor a `minting` row untouched since `staleBefore`): another
   * relay holds it.
   */
  claim(id: string, from: CctpTransferStatus[], staleBefore: Date): Promise<boolean>;
}

export interface RelayOutcome {
  status: CctpTransferStatus;
  /** What happened, for logs and the worker's health report. */
  detail:
    | 'already_minted'
    | 'in_progress'
    | 'waiting_attestation'
    | 'rejected'
    | 'needs_trustline'
    | 'reconciled'
    | 'minted'
    | 'unconfirmed'
    | 'retry_later'
    | 'gave_up'
    | 'error';
  mintTxHash?: string | null;
  error?: string;
}

/** The sponsor pays the relay's fees; without it nothing can be submitted. */
function sponsorKeypair(): Keypair {
  const secret = process.env.STELLAR_FEE_SPONSOR_SECRET;
  if (!secret) throw new Error('STELLAR_FEE_SPONSOR_SECRET is not set: the CCTP relay cannot submit');
  return Keypair.fromSecret(secret);
}

const defaultDeps: RelayDeps = {
  fetchMessages: (network, sourceDomain, burnTxHash) => fetchIrisMessages(network, sourceDomain, burnTxHash),
  enabledSourceDomains: (network) => enabledCctpChains(network).map((chain) => chain.domain),
  readRecipient: (network, recipient) => readRecipientReadiness(getNetworkProfile(network), recipient),
  isNonceUsed,
  getMintTxStatus,
  mint: (network, message, attestation, onSigned) =>
    mintAndForward({ network, message, attestation, signer: sponsorKeypair(), onSigned }),
  update: async (id, data) => {
    await prisma.cctpTransfer.update({ where: { id }, data });
  },
  claim: async (id, from, staleBefore) => {
    const claimed = await prisma.cctpTransfer.updateMany({
      where: { id, OR: [{ status: { in: from } }, { status: 'minting', updatedAt: { lt: staleBefore } }] },
      data: { status: 'minting' },
    });
    return claimed.count === 1;
  },
};

/** MessageTransmitterError::NonceAlreadyUsed — the message was delivered already. */
const NONCE_USED_ERROR = /#6908\b/;
/** The Stellar Asset Contract refusing to credit an account without a USDC trustline (error 13). */
const TRUSTLINE_ERROR = /trustline|Error\(Contract, #13\)/i;

const isNetwork = (value: string): value is StellarNetwork => value === 'mainnet' || value === 'testnet';

const shorten = (message: string): string => (message.length > 500 ? `${message.slice(0, 500)}…` : message);

interface Deliverable {
  message: Hex;
  attestation: Hex;
  nonce: Hex;
}

/**
 * Advances one transfer as far as it can go right now. Never throws: every
 * failure is recorded on the row and returned.
 */
export async function relayTransfer(
  transfer: RelayTransfer,
  options: { manual?: boolean; now?: Date; deps?: Partial<RelayDeps> } = {},
): Promise<RelayOutcome> {
  const deps: RelayDeps = { ...defaultDeps, ...options.deps };
  const now = options.now ?? new Date();
  const staleBefore = new Date(now.getTime() - MINTING_STALE_MS);
  const status = transfer.status as CctpTransferStatus;

  if (status === 'minted') return { status: 'minted', detail: 'already_minted', mintTxHash: transfer.mintTxHash };
  if (status === 'minting' && transfer.updatedAt > staleBefore) return { status: 'minting', detail: 'in_progress' };
  // Only a person can ask to look at a failed transfer again.
  if (status === 'failed' && !options.manual) return { status: 'failed', detail: 'gave_up' };

  try {
    if (!isNetwork(transfer.stellarNetwork)) throw new Error(`Unknown Stellar network "${transfer.stellarNetwork}"`);
    const network = transfer.stellarNetwork;

    // ---- 1. message and attestation, from Iris only -------------------------
    const messages = await deps.fetchMessages(network, transfer.sourceDomain, transfer.burnTxHash);
    const attested = (messages ?? []).filter(isAttested);
    if (attested.length === 0) return { status, detail: 'waiting_attestation' };

    // ---- 2. verify before trusting anything in it ---------------------------
    const sourceDomains = deps.enabledSourceDomains(network).filter((domain) => domain === transfer.sourceDomain);
    // A configuration matter, not a verdict on the burn: hold the transfer
    // (no attempt counted) until the chain is enabled on this process again.
    if (sourceDomains.length === 0) {
      throw new Error(`Source domain ${transfer.sourceDomain} is not enabled here (NEXT_PUBLIC_CCTP_CHAINS)`);
    }
    const candidates: Deliverable[] = [];
    let rejection = 'no attested message matches this transfer';
    for (const entry of attested) {
      let decoded: DecodedCctpMessage;
      try {
        decoded = decodeCctpMessage(entry.message);
      } catch (error) {
        rejection = errorMessage(error);
        continue;
      }
      const check = checkForwarderMessage(decoded, {
        network,
        sourceDomains,
        recipient: transfer.recipient,
        amount: transfer.amount,
      });
      if (!check.ok) {
        rejection = check.reason;
        continue;
      }
      candidates.push({ message: entry.message, attestation: entry.attestation, nonce: decoded.nonce });
    }

    if (candidates.length === 0) {
      // Some messages of the transaction may still be waiting for finality.
      if ((messages ?? []).some((entry) => !isAttested(entry))) return { status, detail: 'waiting_attestation' };
      await deps.update(transfer.id, { status: 'failed', lastError: `Rejected: ${rejection}` });
      return { status: 'failed', detail: 'rejected', error: rejection };
    }

    // ---- 3. already delivered? ----------------------------------------------
    let pending: Deliverable | null = null;
    for (const candidate of candidates) {
      if (!(await deps.isNonceUsed(network, candidate.nonce))) {
        pending = candidate;
        break;
      }
    }
    if (!pending) return await reconcileMinted(transfer, network, deps);

    // ---- 4. can the recipient be credited? ----------------------------------
    const readiness = await deps.readRecipient(network, transfer.recipient);
    if (!readiness.ready) {
      // Written every time: `updatedAt` paces the worker's next look.
      await deps.update(transfer.id, { status: 'needs_trustline', lastError: null });
      return { status: 'needs_trustline', detail: 'needs_trustline' };
    }

    // ---- 5. claim, then sign and submit -------------------------------------
    // Reached with the nonce confirmed unused: earlier submissions are dead.
    if (!options.manual && transfer.attempts >= MAX_RELAY_ATTEMPTS) {
      await deps.update(transfer.id, { status: 'failed' });
      return { status: 'failed', detail: 'gave_up' };
    }
    const from: CctpTransferStatus[] = ['burned', 'attested', 'needs_trustline'];
    if (options.manual) from.push('failed');
    if (!(await deps.claim(transfer.id, from, staleBefore))) return { status: 'minting', detail: 'in_progress' };

    let result: MintResult;
    try {
      result = await deps.mint(network, pending.message, pending.attestation, (hash) =>
        deps.update(transfer.id, { mintTxHash: hash }),
      );
    } catch (error) {
      // Nothing was signed (missing sponsor key, RPC down before simulation):
      // release the claim without counting an attempt.
      const message = shorten(errorMessage(error));
      await deps.update(transfer.id, { status: 'attested', lastError: message });
      return { status: 'attested', detail: 'error', error: message };
    }

    if (result.kind === 'minted') {
      await deps.update(transfer.id, { status: 'minted', mintTxHash: result.hash, lastError: null });
      return { status: 'minted', detail: 'minted', mintTxHash: result.hash };
    }

    // Did it fail because the message was delivered in the meantime?
    const delivered =
      NONCE_USED_ERROR.test(result.error) || (await deps.isNonceUsed(network, pending.nonce).catch(() => false));
    if (delivered)
      return await reconcileMinted(transfer, network, deps, result.kind === 'submit_failed' ? result.hash : null);

    if (result.kind === 'simulation_failed' && TRUSTLINE_ERROR.test(result.error)) {
      await deps.update(transfer.id, { status: 'needs_trustline', lastError: null });
      return { status: 'needs_trustline', detail: 'needs_trustline' };
    }

    const error = shorten(result.error);
    const attempts = transfer.attempts + 1;
    if (result.kind === 'submit_failed' && result.uncertain) {
      // It may still land. Stay `minting` with the hash; the stale-claim path
      // re-checks the nonce once the transaction has expired.
      await deps.update(transfer.id, { status: 'minting', mintTxHash: result.hash, attempts, lastError: error });
      return { status: 'minting', detail: 'unconfirmed', mintTxHash: result.hash, error };
    }

    const gaveUp = attempts >= MAX_RELAY_ATTEMPTS;
    await deps.update(transfer.id, { status: gaveUp ? 'failed' : 'attested', attempts, lastError: error });
    return { status: gaveUp ? 'failed' : 'attested', detail: gaveUp ? 'gave_up' : 'retry_later', error };
  } catch (error) {
    // Iris, Horizon or the RPC failed: nothing was attempted, nothing is counted.
    const message = shorten(errorMessage(error));
    await deps.update(transfer.id, { lastError: message }).catch(() => undefined);
    return { status, detail: 'error', error: message };
  }
}

/**
 * The message is already delivered on Stellar. Keeps our transaction hash only
 * if that transaction did not fail (somebody else may have delivered it).
 */
async function reconcileMinted(
  transfer: RelayTransfer,
  network: StellarNetwork,
  deps: RelayDeps,
  hash: string | null = transfer.mintTxHash,
): Promise<RelayOutcome> {
  let mintTxHash = hash;
  if (mintTxHash) {
    const txStatus = await deps.getMintTxStatus(network, mintTxHash).catch((): MintTxStatus => 'unknown');
    if (txStatus === 'failed') mintTxHash = null;
  }
  await deps.update(transfer.id, { status: 'minted', mintTxHash, lastError: null });
  return { status: 'minted', detail: 'reconciled', mintTxHash };
}
