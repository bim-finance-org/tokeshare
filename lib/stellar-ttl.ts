// Keeps Tokeshare's Soroban contracts alive, at our expense rather than the
// investors'.
//
// Soroban charges rent: every contract instance and its Wasm code carry a TTL.
// When it runs out the entry is ARCHIVED, and the next transaction touching it
// must restore it by paying 120 days of rent at once — about 31 XLM for the RWA
// token (37 KB of code), 15 for a sale contract, 16 for the distributor
// (measured on mainnet, 2026-12-01). That next transaction is usually an
// investor's purchase.
//
// Our contracts also top their own TTL back up to 30 days on every write once
// it drops under 29 days — the rent of that top-up is paid by whoever sends the
// write. So the keeper holds every contract ABOVE 30 days: neither the big
// restore nor the daily top-up ever lands on a user.
//
// Rent is the same price whether paid by extension or by restore (≈ 0.26 XLM a
// day for the token, 0.13 for a sale, 0.14 for the distributor); the keeper
// only decides who pays and when.
//
// Server-side only. Never import from client components.

import {
  Account,
  Contract,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { getNetworkProfile, type StellarNetwork, type StellarNetworkProfile } from '@/config/stellar';
import { STELLAR_ASSETS } from '@/config/stellar-assets';
import { errorMessage } from '@/lib/error-message';
import { getServer, stroopsToUnits, submitSignedXdr } from '@/lib/stellar';

export const LEDGERS_PER_DAY = 17_280;
/** Our contracts top themselves up (at the caller's expense) below this many days. */
export const CONTRACT_SELF_BUMP_DAYS = 29;
/** Same inclusion fee as the other server-signed transactions. */
const INCLUSION_FEE = '100000';

// ---- policy ----------------------------------------------------------------

export interface TtlPolicy {
  /** Extend as soon as a contract has fewer days left than this. */
  minDays: number;
  /** Extend up to this many days from now. */
  targetDays: number;
  /** Refuse an extension whose resource fee is above this (stroops). */
  maxExtendFee: bigint;
  /** Refuse a restore whose resource fee is above this (stroops). */
  maxRestoreFee: bigint;
}

const DEFAULT_MIN_DAYS = 35;
const DEFAULT_TARGET_DAYS = 65;
const DEFAULT_MAX_EXTEND_FEE_XLM = 12;
const DEFAULT_MAX_RESTORE_FEE_XLM = 40;

const positive = (raw: string | undefined, fallback: number): number => {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/**
 * Policy from the environment. `minDays` is never allowed under 30: below
 * that the contracts' own top-up would start charging rent to users again.
 */
export function ttlPolicy(env: Record<string, string | undefined> = process.env): TtlPolicy {
  const minDays = Math.max(
    CONTRACT_SELF_BUMP_DAYS + 1,
    Math.floor(positive(env.STELLAR_TTL_MIN_DAYS, DEFAULT_MIN_DAYS)),
  );
  const targetDays = Math.max(minDays + 1, Math.floor(positive(env.STELLAR_TTL_TARGET_DAYS, DEFAULT_TARGET_DAYS)));
  return {
    minDays,
    targetDays,
    maxExtendFee: unitsToFee(positive(env.STELLAR_TTL_MAX_FEE_XLM, DEFAULT_MAX_EXTEND_FEE_XLM)),
    maxRestoreFee: unitsToFee(positive(env.STELLAR_TTL_MAX_RESTORE_FEE_XLM, DEFAULT_MAX_RESTORE_FEE_XLM)),
  };
}

const unitsToFee = (xlm: number): bigint => BigInt(Math.round(xlm * 10_000_000));

/** Networks the keeper works on: STELLAR_TTL_NETWORKS, comma-separated, mainnet by default. */
export function ttlNetworks(raw: string | undefined = process.env.STELLAR_TTL_NETWORKS): StellarNetwork[] {
  const names = (raw ?? '')
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
  if (names.length === 0) return ['mainnet'];
  const unknown = names.filter((n) => n !== 'mainnet' && n !== 'testnet');
  if (unknown.length > 0) throw new Error(`STELLAR_TTL_NETWORKS: unknown network(s) ${unknown.join(', ')}`);
  return [...new Set(names as StellarNetwork[])];
}

/** The key that pays the rent, or null when the environment has none. */
export function ttlSigner(env: Record<string, string | undefined> = process.env): Keypair | null {
  const secret =
    env.STELLAR_TTL_KEEPER_SECRET || env.STELLAR_FEE_SPONSOR_SECRET || env.STELLAR_DISTRIBUTOR_ADMIN_SECRET || '';
  return secret ? Keypair.fromSecret(secret) : null;
}

// ---- what to keep ----------------------------------------------------------

export interface KeptContract {
  network: StellarNetwork;
  contractId: string;
  label: string;
}

/** Every contract we deployed on the given networks: tokens, sales, distributor. */
export function contractsToKeep(networks: readonly StellarNetwork[]): KeptContract[] {
  const kept = new Map<string, KeptContract>();
  const add = (network: StellarNetwork, contractId: string, label: string) => {
    if (contractId && !kept.has(`${network}:${contractId}`))
      kept.set(`${network}:${contractId}`, { network, contractId, label });
  };
  for (const network of networks) {
    for (const asset of STELLAR_ASSETS) {
      if (asset.network !== network) continue;
      add(network, asset.tokenId, `${asset.symbol} token`);
      add(network, asset.saleId, `${asset.symbol} sale`);
    }
    add(network, getNetworkProfile(network).distributorId, 'distributor');
  }
  return [...kept.values()];
}

// ---- reading TTLs ----------------------------------------------------------

export interface ContractTtl {
  /** Ledger the instance lives until; null when archived or not found. */
  instanceLiveUntil: number | null;
  /**
   * Ledger the Wasm code lives until; null when archived or not found.
   * `undefined` when the contract has no code entry of its own (a Stellar
   * Asset Contract) or the instance could not be read.
   */
  codeLiveUntil: number | null | undefined;
  instanceKey: xdr.LedgerKey;
  codeKey: xdr.LedgerKey | null;
}

const liveUntil = (entry: rpc.Api.LedgerEntryResult | undefined): number | null =>
  entry && entry.liveUntilLedgerSeq ? entry.liveUntilLedgerSeq : null;

/** Wasm code key of a contract instance entry, or null for a contract without its own code. */
function codeKeyOf(entry: rpc.Api.LedgerEntryResult | undefined): xdr.LedgerKey | null {
  const data = entry?.val;
  if (!data || data.type !== 'contractData') return null;
  const value = data.contractData.val;
  if (value.type !== 'scvContractInstance') return null;
  const executable = value.instance.executable;
  if (executable.type !== 'contractExecutableWasm') return null;
  return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: executable.wasmHash }));
}

export async function readContractTtl(profile: StellarNetworkProfile, contractId: string): Promise<ContractTtl> {
  const server = getServer(profile.rpcUrl);
  const instanceKey = new Contract(contractId).getFootprint();
  const instance = (await server.getLedgerEntries(instanceKey)).entries[0];
  const codeKey = codeKeyOf(instance);
  const code = codeKey ? (await server.getLedgerEntries(codeKey)).entries[0] : undefined;
  return {
    instanceLiveUntil: liveUntil(instance),
    codeLiveUntil: codeKey ? liveUntil(code) : undefined,
    instanceKey,
    codeKey,
  };
}

// ---- deciding --------------------------------------------------------------

export type TtlPlan =
  | { action: 'none'; daysLeft: number }
  | { action: 'extend'; daysLeft: number; extendTo: number }
  | { action: 'restore'; archived: ('instance' | 'code')[] };

/** Pure decision: nothing, extend, or restore. */
export function planTtl(
  ttl: Pick<ContractTtl, 'instanceLiveUntil' | 'codeLiveUntil'>,
  latestLedger: number,
  policy: Pick<TtlPolicy, 'minDays' | 'targetDays'>,
): TtlPlan {
  const archived: ('instance' | 'code')[] = [];
  const alive = (until: number | null): until is number => until !== null && until > latestLedger;
  if (!alive(ttl.instanceLiveUntil)) archived.push('instance');
  if (ttl.codeLiveUntil !== undefined && !alive(ttl.codeLiveUntil)) archived.push('code');
  if (archived.length > 0) return { action: 'restore', archived };

  const until = Math.min(ttl.instanceLiveUntil as number, ttl.codeLiveUntil ?? Number.MAX_SAFE_INTEGER);
  const daysLeft = (until - latestLedger) / LEDGERS_PER_DAY;
  if (daysLeft >= policy.minDays) return { action: 'none', daysLeft };
  return { action: 'extend', daysLeft, extendTo: policy.targetDays * LEDGERS_PER_DAY };
}

// ---- acting ----------------------------------------------------------------

export type TtlOutcome =
  | 'ok'
  | 'extended'
  | 'restored'
  | 'would_extend'
  | 'would_restore'
  /** Needed, but not done: no key, or the fee is above the cap. */
  | 'skipped'
  | 'error';

export interface TtlResult extends KeptContract {
  outcome: TtlOutcome;
  /** Days of life left before the run; null when archived. */
  daysLeft: number | null;
  /** Resource fee of the transaction, in XLM, when one was simulated. */
  feeXlm?: string;
  txHash?: string;
  detail?: string;
}

export interface KeeperOptions {
  /** Simulate and report, never sign or submit. */
  dryRun?: boolean;
  policy?: TtlPolicy;
  signer?: Keypair | null;
}

const round1 = (days: number) => Math.round(days * 10) / 10;

/** Checks one contract and, when needed, extends or restores it. Never throws. */
export async function keepContractAlive(contract: KeptContract, options: KeeperOptions = {}): Promise<TtlResult> {
  const policy = options.policy ?? ttlPolicy();
  const signer = options.signer === undefined ? ttlSigner() : options.signer;
  const base = { ...contract, daysLeft: null as number | null };

  try {
    const profile = getNetworkProfile(contract.network);
    const server = getServer(profile.rpcUrl);
    const ttl = await readContractTtl(profile, contract.contractId);
    const latest = (await server.getLatestLedger()).sequence;
    const plan = planTtl(ttl, latest, policy);

    if (plan.action === 'none') return { ...base, outcome: 'ok', daysLeft: round1(plan.daysLeft) };
    const daysLeft = plan.action === 'extend' ? round1(plan.daysLeft) : null;
    const restoring = plan.action === 'restore';

    // Extend: both entries, read-only. Restore: only what is archived, read-write.
    const data = new SorobanDataBuilder();
    if (plan.action === 'extend') {
      data.setReadOnly([ttl.instanceKey, ...(ttl.codeKey ? [ttl.codeKey] : [])]);
    } else {
      const keys: xdr.LedgerKey[] = [];
      if (plan.archived.includes('instance')) keys.push(ttl.instanceKey);
      if (plan.archived.includes('code') && ttl.codeKey) keys.push(ttl.codeKey);
      data.setReadWrite(keys);
    }
    const operation =
      plan.action === 'extend'
        ? Operation.extendFootprintTtl({ extendTo: plan.extendTo })
        : Operation.restoreFootprint({});

    // A dry run needs no key: simulation accepts any source account.
    const source =
      signer && !options.dryRun
        ? await server.getAccount(signer.publicKey())
        : new Account(signer?.publicKey() ?? Keypair.random().publicKey(), '0');
    const tx = new TransactionBuilder(source, { fee: INCLUSION_FEE, networkPassphrase: profile.networkPassphrase })
      .addOperation(operation)
      .setSorobanData(data.build())
      .setTimeout(180)
      .build();

    const simulation = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(simulation)) {
      return { ...base, daysLeft, outcome: 'error', detail: `simulation failed: ${simulation.error}` };
    }
    const fee = BigInt(simulation.minResourceFee);
    const feeXlm = stroopsToUnits(fee);
    const what = restoring ? `restore (${plan.archived.join(' + ')} archived)` : `extend to ${policy.targetDays} days`;

    const cap = restoring ? policy.maxRestoreFee : policy.maxExtendFee;
    if (fee > cap) {
      return {
        ...base,
        daysLeft,
        feeXlm,
        outcome: 'skipped',
        detail: `${what}: fee ${feeXlm} XLM is above the cap of ${stroopsToUnits(cap)} XLM`,
      };
    }
    if (options.dryRun) {
      return { ...base, daysLeft, feeXlm, outcome: restoring ? 'would_restore' : 'would_extend', detail: what };
    }
    if (!signer) {
      return { ...base, daysLeft, feeXlm, outcome: 'skipped', detail: `${what}: no signing key in the environment` };
    }

    const prepared = rpc.assembleTransaction(tx, simulation).build();
    prepared.sign(signer);
    const txHash = await submitSignedXdr(profile, prepared.toXDR());
    return { ...base, daysLeft, feeXlm, txHash, outcome: restoring ? 'restored' : 'extended', detail: what };
  } catch (error) {
    const message = errorMessage(error);
    const detail = message.includes('tx_insufficient_balance')
      ? 'the paying account does not hold enough XLM for the rent — top it up'
      : message;
    return { ...base, outcome: 'error', detail };
  }
}

/** One pass over every contract of the keeper's networks. Never throws. */
export async function runTtlKeeper(
  options: KeeperOptions & { networks?: readonly StellarNetwork[] } = {},
): Promise<TtlResult[]> {
  const results: TtlResult[] = [];
  // Sequential on purpose: the transactions share one source account sequence.
  for (const contract of contractsToKeep(options.networks ?? ttlNetworks())) {
    results.push(await keepContractAlive(contract, options));
  }
  return results;
}

/** Results an operator must hear about: something was needed and did not happen. */
export const ttlProblems = (results: readonly TtlResult[]): TtlResult[] =>
  results.filter((r) => r.outcome === 'error' || r.outcome === 'skipped');
