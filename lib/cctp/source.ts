// Source-chain side of the bridge: read a burn straight from its transaction.
//
// Iris publishes a message's bytes only once it is attested (15–19 minutes
// after a burn on Base). To register a transfer right away without trusting
// the browser, the server reads the burn transaction itself: the CCTP message
// is the payload of the `MessageSent` event the MessageTransmitterV2 emits in
// it. That copy has an empty nonce (Circle assigns it at attestation) but the
// amount, recipient and routing fields are final.
//
// Read-only. Server-side (uses the server's RPC clients).

import {
  createPublicClient,
  http,
  parseEventLogs,
  TransactionReceiptNotFoundError,
  type Log,
  type TransactionReceipt,
} from 'viem';
import { baseSepolia } from 'viem/chains';
import type { CctpSourceChain } from '@/config/cctp';
import type { StellarNetwork } from '@/config/stellar';
import { MESSAGE_TRANSMITTER_V2_ABI } from '@/contracts/abis/cctp_abi';
import { Blockchain } from '@/enums/Blockchain';
import { PUBLIC_CLIENTS } from '@/lib/clients';
import { decodeCctpMessage, type DecodedCctpMessage } from './encode';

/**
 * CCTP burn messages found in a transaction's logs. Only events emitted by the
 * chain's real MessageTransmitterV2 count: any contract can emit a look-alike
 * `MessageSent`.
 */
export function extractBurnMessages(logs: readonly Log[], chain: CctpSourceChain): DecodedCctpMessage[] {
  const transmitter = chain.messageTransmitter.toLowerCase();
  const ours = logs.filter((log) => log.address.toLowerCase() === transmitter);
  const events = parseEventLogs({ abi: MESSAGE_TRANSMITTER_V2_ABI, eventName: 'MessageSent', logs: [...ours] });

  const messages: DecodedCctpMessage[] = [];
  for (const event of events) {
    try {
      messages.push(decodeCctpMessage(event.args.message));
    } catch {
      // Not a burn message (a generic CCTP message): nothing to bridge.
    }
  }
  return messages;
}

type ReceiptReader = (hash: `0x${string}`) => Promise<TransactionReceipt>;

function receiptReader(network: StellarNetwork, chain: CctpSourceChain): ReceiptReader {
  if (network === 'mainnet') {
    const client = PUBLIC_CLIENTS[chain.key === 'polygon' ? Blockchain.Polygon : Blockchain.Base];
    return (hash) => client.getTransactionReceipt({ hash });
  }
  if (chain.chainId !== baseSepolia.id) throw new Error(`No RPC client for chain ${chain.chainId}`);
  const client = createPublicClient({
    chain: baseSepolia,
    transport: http(process.env.CCTP_BASE_SEPOLIA_RPC_URL || undefined),
  });
  return (hash) => client.getTransactionReceipt({ hash });
}

/**
 * Burn messages of a source-chain transaction, or `null` when the transaction
 * is not mined yet (or unknown to the RPC). Throws when it reverted.
 */
export async function readBurnMessages(
  network: StellarNetwork,
  chain: CctpSourceChain,
  burnTxHash: string,
  read: ReceiptReader = receiptReader(network, chain),
): Promise<DecodedCctpMessage[] | null> {
  let receipt: TransactionReceipt;
  try {
    receipt = await read(burnTxHash as `0x${string}`);
  } catch (error) {
    if (error instanceof TransactionReceiptNotFoundError) return null;
    throw error;
  }
  if (receipt.status !== 'success') throw new Error('The burn transaction reverted');
  return extractBurnMessages(receipt.logs, chain);
}
