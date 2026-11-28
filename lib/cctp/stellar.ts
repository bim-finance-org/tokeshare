// Stellar side of the bridge: the two Soroban calls the relay makes.
//
//   MessageTransmitter.is_nonce_used(nonce: BytesN<32>) -> bool   (simulation only)
//   CctpForwarder.mint_and_forward(message: Bytes, attestation: Bytes)
//
// `mint_and_forward` is open to anyone and atomic: it verifies Circle's
// attestation, mints the USDC to the forwarder and pays the recipient named in
// the message's hook data, or reverts entirely. The signer only pays the fee —
// it cannot redirect the funds — which is why the fee sponsor can submit it.
//
// Server-side only (signs with a secret key). Never import from a client component.

import {
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { getCctpConfig } from '@/config/cctp';
import { getNetworkProfile, type StellarNetwork } from '@/config/stellar';
import { errorMessage } from '@/lib/error-message';
import { getServer, submitSignedXdr } from '@/lib/stellar';

/** Inclusion fee in stroops, same as the other server-signed invocations. */
const INCLUSION_FEE = '100000';
/** Refuse to sign when the simulated resource fee is above this (stroops). 2 XLM by default. */
const maxResourceFee = (): bigint => BigInt(process.env.CCTP_MAX_RELAY_FEE_STROOPS || '20000000');

const hexBytes = (hex: string): Buffer => Buffer.from(hex.replace(/^0x/, ''), 'hex');

/** Whether the MessageTransmitter already delivered the message carrying this nonce. */
export async function isNonceUsed(network: StellarNetwork, nonce: string): Promise<boolean> {
  const bytes = hexBytes(nonce);
  if (bytes.length !== 32) throw new Error('CCTP nonce must be 32 bytes');

  const profile = getNetworkProfile(network);
  const server = getServer(profile.rpcUrl);
  // Read-only simulation: any well-formed source account will do.
  const source = new Account(Keypair.random().publicKey(), '0');
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: profile.networkPassphrase })
    .addOperation(
      new Contract(getCctpConfig(network).stellar.messageTransmitter).call('is_nonce_used', xdr.ScVal.scvBytes(bytes)),
    )
    .setTimeout(30)
    .build();

  const simulation = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simulation)) throw new Error(`is_nonce_used failed: ${simulation.error}`);
  if (!simulation.result) throw new Error('is_nonce_used returned no result');
  return scValToNative(simulation.result.retval) === true;
}

export type MintTxStatus = 'success' | 'failed' | 'unknown';

/** Outcome of a transaction we submitted earlier (`unknown` once out of the RPC's retention). */
export async function getMintTxStatus(network: StellarNetwork, hash: string): Promise<MintTxStatus> {
  const result = await getServer(getNetworkProfile(network).rpcUrl).getTransaction(hash);
  if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return 'success';
  if (result.status === rpc.Api.GetTransactionStatus.FAILED) return 'failed';
  return 'unknown';
}

export type MintResult =
  /** Confirmed on-chain. */
  | { kind: 'minted'; hash: string }
  /** Simulation refused the call: nothing was signed or sent, no fee spent. */
  | { kind: 'simulation_failed'; error: string }
  /**
   * Signed and handed to the network, without a confirmed success. `uncertain`
   * means it may still land (or already did): do not send another one before
   * checking the nonce.
   */
  | { kind: 'submit_failed'; hash: string; error: string; uncertain: boolean };

export interface MintAndForwardInput {
  network: StellarNetwork;
  /** Raw CCTP message, 0x hex — from Iris, never from a client. */
  message: string;
  /** Circle's attestation, 0x hex — from Iris, never from a client. */
  attestation: string;
  /** Pays the fee as transaction source. */
  signer: Keypair;
  /** Called with the transaction hash after signing, before sending. */
  onSigned?: (hash: string) => Promise<void>;
}

/** Submission errors that mean the transaction certainly did not succeed. */
const DEFINITE_FAILURE = /Submission rejected|network is busy|failed on-chain/;

/** Builds, simulates, signs and submits `mint_and_forward`, then waits for confirmation. */
export async function mintAndForward(input: MintAndForwardInput): Promise<MintResult> {
  const { network, signer } = input;
  const profile = getNetworkProfile(network);
  const server = getServer(profile.rpcUrl);

  const account = await server.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(account, { fee: INCLUSION_FEE, networkPassphrase: profile.networkPassphrase })
    .addOperation(
      new Contract(getCctpConfig(network).stellar.forwarder).call(
        'mint_and_forward',
        xdr.ScVal.scvBytes(hexBytes(input.message)),
        xdr.ScVal.scvBytes(hexBytes(input.attestation)),
      ),
    )
    .setTimeout(180)
    .build();

  const simulation = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simulation)) return { kind: 'simulation_failed', error: simulation.error };
  if (rpc.Api.isSimulationRestore(simulation)) {
    return { kind: 'simulation_failed', error: 'Archived ledger entries must be restored before this call' };
  }
  const resourceFee = BigInt(simulation.minResourceFee);
  if (resourceFee > maxResourceFee()) {
    return { kind: 'simulation_failed', error: `Resource fee ${resourceFee} stroops is above the relay cap` };
  }

  const prepared = rpc.assembleTransaction(tx, simulation).build();
  prepared.sign(signer);
  const hash = Buffer.from(prepared.hash()).toString('hex');
  await input.onSigned?.(hash);

  try {
    await submitSignedXdr(profile, prepared.toXDR());
    return { kind: 'minted', hash };
  } catch (error) {
    const message = errorMessage(error, 'Submission failed');
    return { kind: 'submit_failed', hash, error: message, uncertain: !DEFINITE_FAILURE.test(message) };
  }
}
