import type { CctpTransfer } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeCctpMessage } from './encode';
import type { IrisMessage } from './iris';
import { MINTING_STALE_MS } from './relay';
import { CctpRequestError, backoffMs, isDue, registerTransfer, toPublicTransfer, type RegisterDeps } from './transfers';

vi.mock('@/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/lib/clients', () => ({ PUBLIC_CLIENTS: {} }));

const G = 'GCBHFIQNNXYC6AVKCFAC3I6EN3E2ZDNBIQ6RUSZDS2IMYVRXAWZH3OYZ';
const C = 'CC2MTI3REEQUMDJYOLQHK4D6GPGSTGPZOWH3G75SECSOTOH7L7GGLG5O';
const FORWARDER = '72bd20ff2f8281801bb05b7c29179026933256fabafeb13e94efd8ddbcfcf291';
const HASH = '0x968C4C56833D8CC7D46E6454B68AE3BFF989FFED4660ED57364378A8C2AD03AC';
const SENDER = '79b7a97aeec9c04e6b231bb286f45df513808ff4';

const hookFor = (recipient: string) =>
  '00'.repeat(28) + recipient.length.toString(16).padStart(8, '0') + Buffer.from(recipient, 'utf8').toString('hex');

function buildMessage(
  overrides: Partial<{ mintRecipient: string; destinationCaller: string; amount: bigint; recipient: string }> = {},
): `0x${string}` {
  const u32 = (value: number) => value.toString(16).padStart(8, '0');
  const u256 = (value: bigint) => value.toString(16).padStart(64, '0');
  return `0x${[
    u32(1),
    u32(6),
    u32(27),
    '00'.repeat(32),
    '00000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d',
    '09a3773ffd1ff361f8315d629adf17d3e4730fd00a6900715431ed4b142aded2',
    overrides.destinationCaller ?? FORWARDER,
    u32(2000),
    u32(0),
    u32(1),
    '000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    overrides.mintRecipient ?? FORWARDER,
    u256(overrides.amount ?? 25_000_000n),
    SENDER.padStart(64, '0'),
    u256(0n),
    u256(0n),
    u256(0n),
    hookFor(overrides.recipient ?? G),
  ].join('')}`;
}

/** The real, stuck burn of circlefin/stellar-cctp#35: minted to a raw account key, no hook. */
const ISSUE_35 =
  '0x00000001000000060000001b84075ad772f661852fdfa9275d32abcd982cc3153b2d59913065e2e4a7e8750900000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d09a3773ffd1ff361f8315d629adf17d3e4730fd00a6900715431ed4b142aded20000000000000000000000000000000000000000000000000000000000000000000007d0000007d000000001000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda029136af603680aad3c2246074559bbc5dbf3076901e20813f8be48e1dbb5d3edd52a0000000000000000000000000000000000000000000000000000000001312d0000000000000000000000000079b7a97aeec9c04e6b231bb286f45df513808ff4000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';

const row = (data: Partial<CctpTransfer>): CctpTransfer => ({
  id: 'tr_1',
  stellarNetwork: 'mainnet',
  sourceChain: 'base',
  sourceDomain: 6,
  burnTxHash: HASH.toLowerCase(),
  evmSender: `0x${SENDER}`,
  recipient: G,
  amount: 25_000_000n,
  status: 'burned',
  mintTxHash: null,
  lastError: null,
  attempts: 0,
  createdAt: new Date('2026-11-29T12:00:00Z'),
  updatedAt: new Date('2026-11-29T12:00:00Z'),
  ...data,
});

const pending: IrisMessage = {
  status: 'pending_confirmations',
  message: null,
  attestation: null,
  eventNonce: null,
  cctpVersion: 2,
  delayReason: null,
};

const attested = (message: `0x${string}`): IrisMessage => ({
  status: 'complete',
  message,
  attestation: '0xabcdef',
  eventNonce: null,
  cctpVersion: 2,
  delayReason: null,
});

describe('registerTransfer', () => {
  let deps: { [K in keyof RegisterDeps]: ReturnType<typeof vi.fn<RegisterDeps[K]>> };
  const input = { network: 'mainnet', chain: 'base', burnTxHash: HASH, recipient: G } as const;

  beforeEach(() => {
    delete process.env.NEXT_PUBLIC_CCTP_CHAINS;
    deps = {
      fetchMessages: vi.fn<RegisterDeps['fetchMessages']>(async () => [pending]),
      readBurn: vi.fn<RegisterDeps['readBurn']>(async () => [decodeCctpMessage(buildMessage())]),
      find: vi.fn<RegisterDeps['find']>(async () => null),
      create: vi.fn<RegisterDeps['create']>(async (data) => row(data)),
    };
  });

  const refusal = async (promise: Promise<unknown>): Promise<CctpRequestError> => {
    const error = await promise.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(CctpRequestError);
    return error as CctpRequestError;
  };

  it('stores what the burn transaction says, not what the caller says', async () => {
    const { transfer, created } = await registerTransfer(input, deps);
    expect(created).toBe(true);
    expect(deps.readBurn).toHaveBeenCalledWith('mainnet', expect.objectContaining({ key: 'base' }), HASH.toLowerCase());
    expect(deps.create).toHaveBeenCalledWith({
      stellarNetwork: 'mainnet',
      sourceChain: 'base',
      sourceDomain: 6,
      burnTxHash: HASH.toLowerCase(),
      evmSender: expect.stringMatching(new RegExp(`^0x${SENDER}$`, 'i')),
      recipient: G,
      amount: 25_000_000n,
      status: 'burned',
    });
    expect(transfer.status).toBe('burned');
  });

  it('registers straight as attested when Circle already published the message', async () => {
    deps.fetchMessages.mockResolvedValue([attested(buildMessage({ amount: 3_000_000n }))]);
    const { transfer } = await registerTransfer(input, deps);
    expect(transfer.status).toBe('attested');
    expect(transfer.amount).toBe(3_000_000n);
    expect(deps.readBurn).not.toHaveBeenCalled();
  });

  it('still registers from the source chain when Iris is down', async () => {
    deps.fetchMessages.mockRejectedValue(new Error('Iris request failed (503)'));
    const { created } = await registerTransfer(input, deps);
    expect(created).toBe(true);
  });

  it('returns the existing row for a burn already registered', async () => {
    deps.find.mockResolvedValue(row({ status: 'minted' }));
    const { transfer, created } = await registerTransfer(input, deps);
    expect(created).toBe(false);
    expect(transfer.status).toBe('minted');
    expect(deps.fetchMessages).not.toHaveBeenCalled();
    expect(deps.create).not.toHaveBeenCalled();
  });

  it('settles a registration race on the unique key', async () => {
    deps.find.mockResolvedValueOnce(null).mockResolvedValueOnce(row({}));
    deps.create.mockRejectedValue({ code: 'P2002' });
    const { created, transfer } = await registerTransfer(input, deps);
    expect(created).toBe(false);
    expect(transfer.id).toBe('tr_1');
  });

  it('refuses a caller naming a recipient the burn does not pay', async () => {
    const error = await refusal(registerTransfer({ ...input, recipient: C }, deps));
    expect(error.status).toBe(422);
    expect(error.message).toMatch(/forward recipient/);
    expect(deps.create).not.toHaveBeenCalled();

    deps.find.mockResolvedValue(row({}));
    expect((await refusal(registerTransfer({ ...input, recipient: C }, deps))).status).toBe(409);
  });

  it('refuses a burn that does not go through our forwarder', async () => {
    deps.readBurn.mockResolvedValue([decodeCctpMessage(ISSUE_35)]);
    const error = await refusal(registerTransfer(input, deps));
    expect(error.status).toBe(422);
    expect(error.message).toMatch(/mintRecipient is not the CCTP forwarder/);

    deps.readBurn.mockResolvedValue([decodeCctpMessage(buildMessage({ destinationCaller: '00'.repeat(32) }))]);
    expect((await refusal(registerTransfer(input, deps))).message).toMatch(/destinationCaller/);
    expect(deps.create).not.toHaveBeenCalled();
  });

  it('refuses a transfer under the sponsored minimum', async () => {
    deps.readBurn.mockResolvedValue([decodeCctpMessage(buildMessage({ amount: 999_999n }))]);
    const error = await refusal(registerTransfer(input, deps));
    expect(error.status).toBe(422);
    expect(error.message).toMatch(/under 1 USDC/);
  });

  it('asks to retry while the burn is not mined', async () => {
    deps.fetchMessages.mockResolvedValue(null);
    deps.readBurn.mockResolvedValue(null);
    const error = await refusal(registerTransfer(input, deps));
    expect(error).toMatchObject({ status: 404, retryable: true });
  });

  it('asks to retry when the source chain cannot be read', async () => {
    deps.readBurn.mockRejectedValue(new Error('rpc down'));
    expect(await refusal(registerTransfer(input, deps))).toMatchObject({ status: 503, retryable: true });
  });

  it('asks to retry when Circle lists the burn but its message is not readable yet', async () => {
    deps.readBurn.mockResolvedValue([]);
    expect(await refusal(registerTransfer(input, deps))).toMatchObject({ status: 404, retryable: true });
  });

  it('refuses a transaction without any CCTP burn, and a reverted one', async () => {
    deps.fetchMessages.mockResolvedValue(null);
    deps.readBurn.mockResolvedValue([]);
    expect(await refusal(registerTransfer(input, deps))).toMatchObject({ status: 422, retryable: false });

    deps.readBurn.mockRejectedValue(new Error('The burn transaction reverted'));
    expect(await refusal(registerTransfer(input, deps))).toMatchObject({ status: 422, retryable: false });
  });

  it('refuses a chain that is not enabled and malformed input', async () => {
    expect((await refusal(registerTransfer({ ...input, chain: 'polygon' }, deps))).status).toBe(400);
    expect((await refusal(registerTransfer({ ...input, burnTxHash: '0x12' }, deps))).status).toBe(400);
    expect((await refusal(registerTransfer({ ...input, recipient: 'nope' }, deps))).status).toBe(400);
    expect(deps.find).not.toHaveBeenCalled();

    process.env.NEXT_PUBLIC_CCTP_CHAINS = 'base,polygon';
    // Enabled now — and the Polygon domain is what the burn is checked against.
    const error = await refusal(registerTransfer({ ...input, chain: 'polygon' }, deps));
    expect(error.message).toMatch(/source domain 6/);
  });
});

describe('toPublicTransfer', () => {
  it('exposes addresses, hashes and amounts only', () => {
    const shown = toPublicTransfer(row({ lastError: 'internal detail', attempts: 3, amount: 12_500_000n }));
    expect(shown).toEqual({
      id: 'tr_1',
      network: 'mainnet',
      sourceChain: 'base',
      burnTxHash: HASH.toLowerCase(),
      evmSender: `0x${SENDER}`,
      recipient: G,
      amount: '12500000',
      amountUsdc: '12.5',
      status: 'burned',
      mintTxHash: null,
      createdAt: '2026-11-29T12:00:00.000Z',
      updatedAt: '2026-11-29T12:00:00.000Z',
    });
    expect(JSON.stringify(shown)).not.toContain('internal detail');
  });
});

describe('worker pacing', () => {
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const now = new Date('2026-11-29T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const due = (status: string, age: number, idle: number, attempts = 0) =>
    isDue({ status, attempts, createdAt: ago(age), updatedAt: ago(idle) }, now);

  it('backs off exponentially, capped at one hour', () => {
    expect([0, 1, 2, 3, 4].map(backoffMs)).toEqual([0, MINUTE, 2 * MINUTE, 4 * MINUTE, 8 * MINUTE]);
    expect(backoffMs(20)).toBe(HOUR);
  });

  it('polls a fresh burn on every pass, then every ten minutes, then never', () => {
    expect(due('burned', 30_000, 30_000)).toBe(true);
    expect(due('burned', 2 * HOUR, 5 * MINUTE)).toBe(false);
    expect(due('burned', 2 * HOUR, 11 * MINUTE)).toBe(true);
    expect(due('burned', 8 * 24 * HOUR, 24 * HOUR)).toBe(false);
  });

  it('waits out the back-off after failed attempts', () => {
    expect(due('attested', HOUR, 30_000, 0)).toBe(true);
    expect(due('attested', HOUR, 3 * MINUTE, 3)).toBe(false);
    expect(due('attested', HOUR, 5 * MINUTE, 3)).toBe(true);
  });

  it('checks a missing trustline every two minutes, hourly after a day, not after thirty', () => {
    expect(due('needs_trustline', 10 * MINUTE, MINUTE)).toBe(false);
    expect(due('needs_trustline', 10 * MINUTE, 3 * MINUTE)).toBe(true);
    expect(due('needs_trustline', 2 * 24 * HOUR, 30 * MINUTE)).toBe(false);
    expect(due('needs_trustline', 2 * 24 * HOUR, 61 * MINUTE)).toBe(true);
    expect(due('needs_trustline', 31 * 24 * HOUR, 24 * HOUR)).toBe(false);
  });

  it('only revisits a minting row once its transaction has expired', () => {
    expect(due('minting', HOUR, MINTING_STALE_MS - 1000)).toBe(false);
    expect(due('minting', HOUR, MINTING_STALE_MS + 1000)).toBe(true);
  });

  it('never revisits a finished transfer', () => {
    expect(due('minted', HOUR, HOUR)).toBe(false);
    expect(due('failed', HOUR, HOUR)).toBe(false);
  });
});
