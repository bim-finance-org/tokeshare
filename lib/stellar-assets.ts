// Parameterized Soroban / Stellar data layer for the multi-asset RWA marketplace.
//
// Every function takes the target asset's StellarNetworkProfile + contract id, so
// the same code serves testnet and mainnet assets side by side.
//
// The RWA token is a custom SEP-41 Soroban token: its balance is read from the
// token contract via simulation (readTokenBalance), NOT from Horizon. The payment
// asset (USDC) and XLM remain classic assets read via Horizon.

import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Memo,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { type StellarNetworkProfile } from '@/config/stellar';
import { getServer } from '@/lib/stellar';

// Inclusion fee (stroops) for write transactions. Well above BASE_FEE (100) so
// txs aren't rejected by the mempool under mainnet load; prepareTransaction adds
// the Soroban resource fee on top. 0.01 XLM is negligible.
const INCLUSION_FEE = '100000';

// ---- generic read-only contract call (via simulation) ----------------------

export async function simulateCall(
  profile: StellarNetworkProfile,
  contractId: string,
  method: string,
  ...args: xdr.ScVal[]
): Promise<unknown> {
  const server = getServer(profile.rpcUrl);
  const source = new Account(Keypair.random().publicKey(), '0');
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: profile.networkPassphrase })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  if (!sim.result) throw new Error(`no result for ${method}`);
  return scValToNative(sim.result.retval);
}

// ---- sale contract views ---------------------------------------------------

/** Fixed price: payment-asset stroops per one whole share. */
export const readSalePrice = (profile: StellarNetworkProfile, saleId: string) =>
  simulateCall(profile, saleId, 'price') as Promise<bigint>;

/** Shares still available in the sale contract (base units). */
export const readSaleAvailable = (profile: StellarNetworkProfile, saleId: string) =>
  simulateCall(profile, saleId, 'available') as Promise<bigint>;

// ---- buyback (Tokeshare re-purchase) views ---------------------------------

/** Buyback price in payment stroops per whole share; 0 means the desk is closed. */
export const readBuybackPrice = (profile: StellarNetworkProfile, saleId: string) =>
  simulateCall(profile, saleId, 'buyback_price') as Promise<bigint>;

/** Shares the contract can currently buy back given its USDC float (base units). */
export const readBuybackAvailable = (profile: StellarNetworkProfile, saleId: string) =>
  simulateCall(profile, saleId, 'buyback_available') as Promise<bigint>;

/** Fee taken on a buyback, in basis points (500 = 5%). */
export const readFeeBps = (profile: StellarNetworkProfile, saleId: string) =>
  simulateCall(profile, saleId, 'fee_bps') as Promise<number>;

/** USDC float currently held by the sale contract (payment stroops). */
export const readPayBalance = (profile: StellarNetworkProfile, saleId: string) =>
  simulateCall(profile, saleId, 'pay_balance') as Promise<bigint>;

/**
 * Net USDC (payment stroops) a seller receives for `shareStroops`, fees already
 * deducted. This is the authoritative figure — the exact amount `sell` pays out,
 * rounding included — so the UI must show it rather than recomputing the fee.
 */
export const quoteSell = (profile: StellarNetworkProfile, saleId: string, shareStroops: bigint) =>
  simulateCall(profile, saleId, 'quote_sell', nativeToScVal(shareStroops, { type: 'i128' })) as Promise<bigint>;

// ---- RWA token supply / balance (custom SEP-41 Soroban token) --------------

/**
 * Tokens actually minted on-chain by the RWA token contract, in base units.
 * This is the issued supply, not the cap: `cap()` is the ceiling declared at
 * deploy time, `total_supply()` is what exists today.
 */
export const readTotalSupply = (profile: StellarNetworkProfile, tokenId: string) =>
  simulateCall(profile, tokenId, 'total_supply') as Promise<bigint>;

/** Balance of `address` in the RWA token contract, in base units. */
export async function readTokenBalance(
  profile: StellarNetworkProfile,
  tokenId: string,
  address: string,
): Promise<bigint> {
  const balance = await simulateCall(profile, tokenId, 'balance', new Address(address).toScVal());
  return balance as bigint;
}

// ---- compliance (allowlist) ------------------------------------------------

/**
 * Whether `address` is allowlisted on the RWA token, i.e. may receive/hold it.
 * Read-only view (`allowed(account) -> bool`); a non-allowlisted buyer's purchase
 * is rejected on-chain (Error #113), so we check this before enabling the buy.
 */
export async function readIsAllowed(
  profile: StellarNetworkProfile,
  tokenId: string,
  address: string,
): Promise<boolean> {
  const allowed = await simulateCall(profile, tokenId, 'allowed', new Address(address).toScVal());
  return Boolean(allowed);
}

// ---- distributor views -----------------------------------------------------

/** Cycles ever created on the distributor — the next cycle id (dense from 0). */
export const readDistributorCycleCount = (profile: StellarNetworkProfile, distributorId: string) =>
  simulateCall(profile, distributorId, 'cycle_count') as Promise<number>;

/**
 * Builds the `claim` invocation on the distributor: the holder collects one
 * payout line, proving it against the cycle's Merkle root. The holder signs;
 * the platform may fee-bump the signed result (the signature stays valid — a
 * fee bump wraps the inner transaction without altering it).
 */
export async function buildClaimXdr(
  profile: StellarNetworkProfile,
  distributorId: string,
  holder: string,
  cycleId: number,
  amountStroops: bigint,
  proofHex: string[],
): Promise<string> {
  const server = getServer(profile.rpcUrl);
  const account = await server.getAccount(holder);
  const contract = new Contract(distributorId);
  const op = contract.call(
    'claim',
    nativeToScVal(cycleId, { type: 'u32' }),
    new Address(holder).toScVal(),
    nativeToScVal(amountStroops, { type: 'i128' }),
    xdr.ScVal.scvVec(proofHex.map((h) => xdr.ScVal.scvBytes(Buffer.from(h, 'hex')))),
  );
  const tx = new TransactionBuilder(account, { fee: INCLUSION_FEE, networkPassphrase: profile.networkPassphrase })
    .addOperation(op)
    .setTimeout(180)
    .build();
  const prepared = await server.prepareTransaction(tx);
  return prepared.toXDR();
}

// ---- payment-asset + XLM balances (classic, via Horizon) -------------------

export type ClassicBalances = { usdc: string; xlm: string };

export async function getClassicBalances(profile: StellarNetworkProfile, address: string): Promise<ClassicBalances> {
  const res = await fetch(`${profile.horizonUrl}/accounts/${address}`);
  if (res.status === 404) return { usdc: '0', xlm: '0' }; // unfunded account
  if (!res.ok) throw new Error('failed to load account');
  const data = await res.json();
  const balances: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string; balance: string }> =
    data.balances ?? [];
  const usdc =
    balances.find((b) => b.asset_code === profile.pay.code && b.asset_issuer === profile.pay.issuer)?.balance ?? '0';
  const xlm = balances.find((b) => b.asset_type === 'native')?.balance ?? '0';
  return { usdc, xlm };
}

// ---- classic-asset trustlines (changeTrust) --------------------------------

/** True if `address` already trusts the given classic asset. */
export async function hasTrustline(
  profile: StellarNetworkProfile,
  address: string,
  code: string,
  issuer: string,
): Promise<boolean> {
  if (!issuer) return true; // native asset — no trustline required
  const res = await fetch(`${profile.horizonUrl}/accounts/${address}`);
  if (res.status === 404) return false; // unfunded account has no trustlines
  if (!res.ok) throw new Error('failed to load account');
  const data = await res.json();
  return (data.balances ?? []).some(
    (b: { asset_code?: string; asset_issuer?: string }) => b.asset_code === code && b.asset_issuer === issuer,
  );
}

/** Builds the classic changeTrust XDR so `address` can hold/receive the asset. */
export async function buildTrustlineXdr(
  profile: StellarNetworkProfile,
  address: string,
  code: string,
  issuer: string,
): Promise<string> {
  const server = getServer(profile.rpcUrl);
  const account = await server.getAccount(address);
  const tx = new TransactionBuilder(account, { fee: INCLUSION_FEE, networkPassphrase: profile.networkPassphrase })
    .addOperation(Operation.changeTrust({ asset: new Asset(code, issuer) }))
    .setTimeout(180)
    .build();
  return tx.toXDR();
}

/** True if `address` already trusts the payment asset (USDC). Native XLM never needs one. */
export const hasPaymentTrustline = (profile: StellarNetworkProfile, address: string): Promise<boolean> =>
  hasTrustline(profile, address, profile.pay.code, profile.pay.issuer);

/** Builds the classic changeTrust XDR so `address` can hold/receive the payment asset. */
export const buildPaymentTrustlineXdr = (profile: StellarNetworkProfile, address: string): Promise<string> =>
  buildTrustlineXdr(profile, address, profile.pay.code, profile.pay.issuer);

// ---- classic payment (SEP-24 withdrawals send USDC to the anchor) ----------

export interface ClassicPaymentOptions {
  from: string;
  to: string;
  code: string;
  issuer: string;
  /** Decimal amount, e.g. "25.5" (classic payments take decimal strings). */
  amount: string;
  /** SEP-24 withdrawal memo — routes the payment to the anchor transaction. */
  memo?: { type: 'text' | 'id' | 'hash'; value: string } | null;
}

/** Builds a classic payment XDR (used to send USDC to an anchor's account). */
export async function buildClassicPaymentXdr(
  profile: StellarNetworkProfile,
  options: ClassicPaymentOptions,
): Promise<string> {
  const server = getServer(profile.rpcUrl);
  const account = await server.getAccount(options.from);
  const builder = new TransactionBuilder(account, {
    fee: INCLUSION_FEE,
    networkPassphrase: profile.networkPassphrase,
  })
    .addOperation(
      Operation.payment({
        destination: options.to,
        asset: new Asset(options.code, options.issuer),
        amount: options.amount,
      }),
    )
    .setTimeout(180);

  if (options.memo) {
    if (options.memo.type === 'text') builder.addMemo(Memo.text(options.memo.value));
    else if (options.memo.type === 'id') builder.addMemo(Memo.id(options.memo.value));
    // Anchors send hash memos as base64.
    else builder.addMemo(new Memo('hash', Buffer.from(options.memo.value, 'base64')));
  }

  return builder.build().toXDR();
}

// ---- buy (Soroban invoke on the sale contract) -----------------------------

export async function buildBuyXdr(
  profile: StellarNetworkProfile,
  saleId: string,
  buyer: string,
  shareStroops: bigint,
): Promise<string> {
  const server = getServer(profile.rpcUrl);
  const account = await server.getAccount(buyer);
  const contract = new Contract(saleId);
  const op = contract.call('buy', new Address(buyer).toScVal(), nativeToScVal(shareStroops, { type: 'i128' }));
  const tx = new TransactionBuilder(account, { fee: INCLUSION_FEE, networkPassphrase: profile.networkPassphrase })
    .addOperation(op)
    .setTimeout(180)
    .build();
  // prepareTransaction simulates, then attaches the Soroban footprint, auth and
  // resource fees the network requires.
  const prepared = await server.prepareTransaction(tx);
  return prepared.toXDR();
}

/**
 * Builds the `sell` (buyback) invocation: the seller returns `shareStroops`
 * shares and receives net USDC (fee deducted) from the contract's float.
 */
export async function buildSellXdr(
  profile: StellarNetworkProfile,
  saleId: string,
  seller: string,
  shareStroops: bigint,
): Promise<string> {
  const server = getServer(profile.rpcUrl);
  const account = await server.getAccount(seller);
  const contract = new Contract(saleId);
  const op = contract.call('sell', new Address(seller).toScVal(), nativeToScVal(shareStroops, { type: 'i128' }));
  const tx = new TransactionBuilder(account, { fee: INCLUSION_FEE, networkPassphrase: profile.networkPassphrase })
    .addOperation(op)
    .setTimeout(180)
    .build();
  const prepared = await server.prepareTransaction(tx);
  return prepared.toXDR();
}
