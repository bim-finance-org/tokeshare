import { describe, expect, it, vi } from 'vitest';
import {
  encodeAbiParameters,
  encodeEventTopics,
  TransactionReceiptNotFoundError,
  type Log,
  type TransactionReceipt,
} from 'viem';
import { getCctpConfig } from '@/config/cctp';
import { MESSAGE_TRANSMITTER_V2_ABI } from '@/contracts/abis/cctp_abi';
import { prepareDepositForBurn } from './encode';
import { extractBurnMessages, readBurnMessages } from './source';

vi.mock('@/lib/clients', () => ({ PUBLIC_CLIENTS: {} }));

const G = 'GCBHFIQNNXYC6AVKCFAC3I6EN3E2ZDNBIQ6RUSZDS2IMYVRXAWZH3OYZ';
const HASH = '0x968c4c56833d8cc7d46e6454b68ae3bff989ffed4660ed57364378a8c2ad03ac';
const base = getCctpConfig('mainnet').chains.base!;

/**
 * The message a burn emits on the source chain: same layout as the attested
 * one, with an empty nonce and no executed finality (Circle fills both).
 */
function emittedMessage(amount: bigint, recipient: string): `0x${string}` {
  const burn = prepareDepositForBurn({ amount, recipient, network: 'mainnet', chain: 'base' });
  const u32 = (value: number) => value.toString(16).padStart(8, '0');
  const u256 = (value: bigint) => value.toString(16).padStart(64, '0');
  return `0x${[
    u32(1),
    u32(base.domain),
    u32(burn.destinationDomain),
    '00'.repeat(32), // nonce: empty on-chain
    base.tokenMessenger.slice(2).toLowerCase().padStart(64, '0'),
    '09a3773ffd1ff361f8315d629adf17d3e4730fd00a6900715431ed4b142aded2',
    burn.destinationCaller.slice(2),
    u32(burn.minFinalityThreshold),
    u32(0), // finalityThresholdExecuted: empty on-chain
    u32(1),
    burn.burnToken.slice(2).toLowerCase().padStart(64, '0'),
    burn.mintRecipient.slice(2),
    u256(burn.amount),
    '0000000000000000000000001111111111111111111111111111111111111111',
    u256(burn.maxFee),
    u256(0n),
    u256(0n),
    burn.hookData.slice(2),
  ].join('')}`;
}

const messageSent = (message: `0x${string}`, address: string = base.messageTransmitter): Log =>
  ({
    address,
    topics: encodeEventTopics({ abi: MESSAGE_TRANSMITTER_V2_ABI, eventName: 'MessageSent' }),
    data: encodeAbiParameters([{ type: 'bytes' }], [message]),
    blockHash: `0x${'11'.repeat(32)}`,
    blockNumber: 1n,
    logIndex: 0,
    transactionHash: HASH,
    transactionIndex: 0,
    removed: false,
  }) as Log;

describe('extractBurnMessages', () => {
  it('decodes the burn emitted by the MessageTransmitter', () => {
    const [message, ...rest] = extractBurnMessages([messageSent(emittedMessage(2_000_000n, G))], base);
    expect(rest).toHaveLength(0);
    expect(message).toMatchObject({
      sourceDomain: 6,
      destinationDomain: 27,
      nonce: `0x${'00'.repeat(32)}`,
      forwardRecipient: G,
    });
    expect(message!.body.amount).toBe(2_000_000n);
    expect(message!.body.mintRecipient).toBe(message!.destinationCaller);
  });

  it('ignores a look-alike event emitted by another contract', () => {
    const fake = messageSent(emittedMessage(2_000_000n, G), '0x000000000000000000000000000000000000dEaD');
    expect(extractBurnMessages([fake], base)).toEqual([]);
  });

  it('ignores other events and messages that are not burns', () => {
    const transfer = {
      ...messageSent('0x'),
      address: base.usdc,
      topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'],
      data: '0x',
    } as Log;
    const generic = messageSent('0x0000000100000006');
    expect(extractBurnMessages([transfer, generic], base)).toEqual([]);
  });

  it('returns every burn of a transaction, in log order', () => {
    const logs = [messageSent(emittedMessage(1_000_000n, G)), messageSent(emittedMessage(3_000_000n, G))];
    expect(extractBurnMessages(logs, base).map((message) => message.body.amount)).toEqual([1_000_000n, 3_000_000n]);
  });
});

describe('readBurnMessages', () => {
  const receipt = (status: 'success' | 'reverted', logs: Log[]) => ({ status, logs }) as unknown as TransactionReceipt;

  it('reads the messages of a mined burn', async () => {
    const read = vi.fn(async () => receipt('success', [messageSent(emittedMessage(1_000_000n, G))]));
    const messages = await readBurnMessages('mainnet', base, HASH, read);
    expect(read).toHaveBeenCalledWith(HASH);
    expect(messages).toHaveLength(1);
  });

  it('returns null while the transaction is not mined', async () => {
    const read = vi.fn(async () => {
      throw new TransactionReceiptNotFoundError({ hash: HASH });
    });
    expect(await readBurnMessages('mainnet', base, HASH, read)).toBeNull();
  });

  it('refuses a reverted transaction', async () => {
    const read = vi.fn(async () => receipt('reverted', []));
    await expect(readBurnMessages('mainnet', base, HASH, read)).rejects.toThrow(/reverted/);
  });

  it('lets an RPC failure surface', async () => {
    const read = vi.fn(async () => {
      throw new Error('rpc down');
    });
    await expect(readBurnMessages('mainnet', base, HASH, read)).rejects.toThrow('rpc down');
  });
});
