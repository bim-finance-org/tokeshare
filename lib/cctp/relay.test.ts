import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { IrisMessage } from './iris';
import type { MintResult } from './stellar';
import { MAX_RELAY_ATTEMPTS, MINTING_STALE_MS, relayTransfer, type RelayDeps, type RelayTransfer } from './relay';

vi.mock('@/lib/prisma', () => ({ prisma: {} }));

const G = 'GCBHFIQNNXYC6AVKCFAC3I6EN3E2ZDNBIQ6RUSZDS2IMYVRXAWZH3OYZ';
const C = 'CC2MTI3REEQUMDJYOLQHK4D6GPGSTGPZOWH3G75SECSOTOH7L7GGLG5O';
const FORWARDER = '72bd20ff2f8281801bb05b7c29179026933256fabafeb13e94efd8ddbcfcf291';
const HASH = '0x968c4c56833d8cc7d46e6454b68ae3bff989ffed4660ed57364378a8c2ad03ac';
const NOW = new Date('2026-11-29T12:00:00Z');

const hookFor = (recipient: string) =>
  '00'.repeat(28) + recipient.length.toString(16).padStart(8, '0') + Buffer.from(recipient, 'utf8').toString('hex');

/** A Base → Stellar mainnet message; every routing field can be overridden. */
function buildMessage(
  overrides: Partial<{
    sourceDomain: number;
    destinationDomain: number;
    nonce: string;
    destinationCaller: string;
    mintRecipient: string;
    amount: bigint;
    recipient: string;
  }> = {},
): `0x${string}` {
  const u32 = (value: number) => value.toString(16).padStart(8, '0');
  const u256 = (value: bigint) => value.toString(16).padStart(64, '0');
  return `0x${[
    u32(1),
    u32(overrides.sourceDomain ?? 6),
    u32(overrides.destinationDomain ?? 27),
    overrides.nonce ?? 'a1'.repeat(32),
    '00000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d',
    '09a3773ffd1ff361f8315d629adf17d3e4730fd00a6900715431ed4b142aded2',
    overrides.destinationCaller ?? FORWARDER,
    u32(2000),
    u32(2000),
    u32(1),
    '000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    overrides.mintRecipient ?? FORWARDER,
    u256(overrides.amount ?? 1_000_000n),
    '0000000000000000000000001111111111111111111111111111111111111111',
    u256(0n),
    u256(0n),
    u256(0n),
    hookFor(overrides.recipient ?? G),
  ].join('')}`;
}

const attested = (message: `0x${string}` = buildMessage()): IrisMessage => ({
  status: 'complete',
  message,
  attestation: '0xabcdef',
  eventNonce: null,
  cctpVersion: 2,
  delayReason: null,
});

const pendingMessage: IrisMessage = {
  status: 'pending_confirmations',
  message: null,
  attestation: null,
  eventNonce: null,
  cctpVersion: 2,
  delayReason: null,
};

const transfer = (overrides: Partial<RelayTransfer> = {}): RelayTransfer => ({
  id: 'tr_1',
  stellarNetwork: 'mainnet',
  sourceDomain: 6,
  burnTxHash: HASH,
  recipient: G,
  amount: 1_000_000n,
  status: 'burned',
  mintTxHash: null,
  attempts: 0,
  updatedAt: new Date(NOW.getTime() - 60_000),
  ...overrides,
});

const READY = { account: G, exists: true, hasTrustline: true, ready: true };

type MockDeps = { [K in keyof RelayDeps]: Mock<RelayDeps[K]> };

/** Fakes for everything outside the relay's logic; each one records its calls. */
function makeDeps(overrides: Partial<RelayDeps> = {}): MockDeps {
  const implementations: RelayDeps = {
    fetchMessages: async () => [attested()],
    enabledSourceDomains: () => [6],
    readRecipient: async () => READY,
    isNonceUsed: async () => false,
    getMintTxStatus: async () => 'success',
    mint: async (_network, _message, _attestation, onSigned) => {
      await onSigned('stellarhash');
      return { kind: 'minted', hash: 'stellarhash' };
    },
    update: async () => undefined,
    claim: async () => true,
    ...overrides,
  };
  return {
    fetchMessages: vi.fn(implementations.fetchMessages),
    enabledSourceDomains: vi.fn(implementations.enabledSourceDomains),
    readRecipient: vi.fn(implementations.readRecipient),
    isNonceUsed: vi.fn(implementations.isNonceUsed),
    getMintTxStatus: vi.fn(implementations.getMintTxStatus),
    mint: vi.fn(implementations.mint),
    update: vi.fn(implementations.update),
    claim: vi.fn(implementations.claim),
  };
}

const run = (row: RelayTransfer, deps: ReturnType<typeof makeDeps>, manual = false) =>
  relayTransfer(row, { now: NOW, manual, deps });

/** Last write of each column, as the row would end up. */
const written = (deps: ReturnType<typeof makeDeps>) =>
  Object.assign({}, ...deps.update.mock.calls.map(([, data]) => data)) as Record<string, unknown>;

describe('relayTransfer', () => {
  let deps: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    deps = makeDeps();
  });

  it('mints an attested, verified transfer and records the Stellar hash', async () => {
    const outcome = await run(transfer(), deps);

    expect(outcome).toMatchObject({ status: 'minted', detail: 'minted', mintTxHash: 'stellarhash' });
    expect(deps.fetchMessages).toHaveBeenCalledWith('mainnet', 6, HASH);
    expect(deps.claim).toHaveBeenCalledTimes(1);
    // Exactly the bytes Iris returned are submitted.
    expect(deps.mint).toHaveBeenCalledWith('mainnet', buildMessage(), '0xabcdef', expect.any(Function));
    expect(written(deps)).toEqual({ status: 'minted', mintTxHash: 'stellarhash', lastError: null });
  });

  it('persists the hash before the submission is confirmed', async () => {
    const order: string[] = [];
    deps = makeDeps({
      update: vi.fn(async (_id, data) => {
        order.push(`update:${JSON.stringify(data)}`);
      }),
      mint: vi.fn(async (_n, _m, _a, onSigned): Promise<MintResult> => {
        await onSigned('h1');
        order.push('sent');
        return { kind: 'minted', hash: 'h1' };
      }),
    });
    await run(transfer(), deps);
    expect(order[0]).toBe('update:{"mintTxHash":"h1"}');
    expect(order[1]).toBe('sent');
  });

  describe('waiting for Circle', () => {
    it('does nothing while Iris does not know the burn', async () => {
      deps = makeDeps({ fetchMessages: vi.fn(async () => null) });
      const outcome = await run(transfer(), deps);
      expect(outcome).toEqual({ status: 'burned', detail: 'waiting_attestation' });
      expect(deps.update).not.toHaveBeenCalled();
      expect(deps.mint).not.toHaveBeenCalled();
    });

    it('does nothing while the attestation is pending', async () => {
      deps = makeDeps({ fetchMessages: vi.fn(async () => [pendingMessage]) });
      const outcome = await run(transfer(), deps);
      expect(outcome).toEqual({ status: 'burned', detail: 'waiting_attestation' });
      expect(deps.update).not.toHaveBeenCalled();
      expect(deps.claim).not.toHaveBeenCalled();
    });

    it('keeps waiting when the only attested message of the transaction is not ours yet', async () => {
      const other = attested(buildMessage({ recipient: C, nonce: 'b2'.repeat(32) }));
      deps = makeDeps({ fetchMessages: vi.fn(async () => [other, pendingMessage]) });
      expect(await run(transfer(), deps)).toEqual({ status: 'burned', detail: 'waiting_attestation' });
      expect(deps.update).not.toHaveBeenCalled();
    });
  });

  describe('verification', () => {
    const rejected = async (message: `0x${string}`, reason: RegExp, row = transfer()) => {
      deps = makeDeps({ fetchMessages: vi.fn(async () => [attested(message)]) });
      const outcome = await run(row, deps);
      expect(outcome.status).toBe('failed');
      expect(outcome.detail).toBe('rejected');
      expect(outcome.error).toMatch(reason);
      expect(written(deps).status).toBe('failed');
      // Never spends anything on a message that failed a check.
      expect(deps.isNonceUsed).not.toHaveBeenCalled();
      expect(deps.claim).not.toHaveBeenCalled();
      expect(deps.mint).not.toHaveBeenCalled();
    };

    it('rejects a message not bound for Stellar', () =>
      rejected(buildMessage({ destinationDomain: 0 }), /destination domain/));

    it('rejects a mintRecipient that is not our forwarder', () =>
      rejected(buildMessage({ mintRecipient: 'cd'.repeat(32) }), /mintRecipient/));

    it('rejects a destinationCaller that is not our forwarder', async () => {
      await rejected(buildMessage({ destinationCaller: '00'.repeat(32) }), /destinationCaller/);
      await rejected(buildMessage({ destinationCaller: 'cd'.repeat(32) }), /destinationCaller/);
    });

    it('rejects the forwarder of the other network', () =>
      rejected(buildMessage(), /mintRecipient/, transfer({ stellarNetwork: 'testnet' })));

    it('rejects a source domain that differs from the registered one', () =>
      rejected(buildMessage({ sourceDomain: 7 }), /source domain 7/));

    it('holds, without failing it, a transfer whose source chain is not enabled on this process', async () => {
      deps = makeDeps({ enabledSourceDomains: vi.fn(() => [7]) });
      const outcome = await run(transfer(), deps);
      expect(outcome).toMatchObject({ status: 'burned', detail: 'error' });
      expect(outcome.error).toMatch(/Source domain 6 is not enabled/);
      expect(written(deps)).toEqual({ lastError: expect.stringMatching(/not enabled/) });
      expect(deps.isNonceUsed).not.toHaveBeenCalled();
      expect(deps.mint).not.toHaveBeenCalled();
    });

    it('rejects a forward recipient that differs from the registered one', () =>
      rejected(buildMessage({ recipient: C }), /forward recipient/));

    it('rejects an amount that differs from the registered one', () =>
      rejected(buildMessage({ amount: 5_000_000n }), /amount/));

    it('rejects bytes that are not a burn message', () => rejected('0x00000001', /too short/));

    it('picks the message of this transfer among several in one transaction', async () => {
      const other = attested(buildMessage({ recipient: C, nonce: 'b2'.repeat(32) }));
      const mine = attested(buildMessage({ nonce: 'c3'.repeat(32) }));
      deps = makeDeps({ fetchMessages: vi.fn(async () => [other, mine]) });
      const outcome = await run(transfer(), deps);
      expect(outcome.status).toBe('minted');
      expect(deps.isNonceUsed).toHaveBeenCalledWith('mainnet', `0x${'c3'.repeat(32)}`);
      expect(deps.mint).toHaveBeenCalledWith('mainnet', mine.message, mine.attestation, expect.any(Function));
    });
  });

  describe('trustline', () => {
    it('parks the transfer without submitting when the recipient cannot be credited', async () => {
      deps = makeDeps({
        readRecipient: vi.fn(async () => ({ account: G, exists: true, hasTrustline: false, ready: false })),
      });
      const outcome = await run(transfer(), deps);
      expect(outcome).toEqual({ status: 'needs_trustline', detail: 'needs_trustline' });
      expect(written(deps)).toEqual({ status: 'needs_trustline', lastError: null });
      expect(deps.claim).not.toHaveBeenCalled();
      expect(deps.mint).not.toHaveBeenCalled();
    });

    it('treats an unfunded account the same way', async () => {
      deps = makeDeps({
        readRecipient: vi.fn(async () => ({ account: G, exists: false, hasTrustline: false, ready: false })),
      });
      expect((await run(transfer(), deps)).status).toBe('needs_trustline');
      expect(deps.mint).not.toHaveBeenCalled();
    });

    it('mints once the trustline exists', async () => {
      const outcome = await run(transfer({ status: 'needs_trustline' }), deps);
      expect(outcome.status).toBe('minted');
      expect(deps.claim).toHaveBeenCalledWith('tr_1', ['burned', 'attested', 'needs_trustline'], expect.any(Date));
    });

    it('parks the transfer when the simulation itself reports the missing trustline', async () => {
      deps = makeDeps({
        mint: vi.fn(
          async (): Promise<MintResult> => ({
            kind: 'simulation_failed',
            error: 'HostError: Error(Contract, #13) trustline entry is missing for account',
          }),
        ),
      });
      const outcome = await run(transfer(), deps);
      expect(outcome.status).toBe('needs_trustline');
      expect(written(deps)).toEqual({ status: 'needs_trustline', lastError: null });
    });
  });

  describe('idempotency', () => {
    it('reconciles a message already delivered without signing anything', async () => {
      deps = makeDeps({ isNonceUsed: vi.fn(async () => true) });
      const outcome = await run(transfer(), deps);
      expect(outcome).toEqual({ status: 'minted', detail: 'reconciled', mintTxHash: null });
      expect(written(deps)).toEqual({ status: 'minted', mintTxHash: null, lastError: null });
      expect(deps.claim).not.toHaveBeenCalled();
      expect(deps.mint).not.toHaveBeenCalled();
    });

    it('keeps our hash when our own earlier submission is the one that landed', async () => {
      deps = makeDeps({ isNonceUsed: vi.fn(async () => true) });
      const stale = new Date(NOW.getTime() - MINTING_STALE_MS - 1000);
      const outcome = await run(transfer({ status: 'minting', mintTxHash: 'ours', updatedAt: stale }), deps);
      expect(outcome).toEqual({ status: 'minted', detail: 'reconciled', mintTxHash: 'ours' });
      expect(deps.getMintTxStatus).toHaveBeenCalledWith('mainnet', 'ours');
      expect(deps.mint).not.toHaveBeenCalled();
    });

    it('drops our hash when our submission failed and somebody else delivered the message', async () => {
      deps = makeDeps({ isNonceUsed: vi.fn(async () => true), getMintTxStatus: vi.fn(async () => 'failed' as const) });
      const stale = new Date(NOW.getTime() - MINTING_STALE_MS - 1000);
      const outcome = await run(transfer({ status: 'minting', mintTxHash: 'ours', updatedAt: stale }), deps);
      expect(outcome).toEqual({ status: 'minted', detail: 'reconciled', mintTxHash: null });
    });

    it('never touches a transfer already minted', async () => {
      const outcome = await run(transfer({ status: 'minted', mintTxHash: 'done' }), deps);
      expect(outcome).toEqual({ status: 'minted', detail: 'already_minted', mintTxHash: 'done' });
      expect(deps.fetchMessages).not.toHaveBeenCalled();
      expect(deps.update).not.toHaveBeenCalled();
    });

    it('leaves a submission in flight alone', async () => {
      const fresh = new Date(NOW.getTime() - 30_000);
      const outcome = await run(transfer({ status: 'minting', mintTxHash: 'h', updatedAt: fresh }), deps, true);
      expect(outcome).toEqual({ status: 'minting', detail: 'in_progress' });
      expect(deps.fetchMessages).not.toHaveBeenCalled();
      expect(deps.mint).not.toHaveBeenCalled();
    });

    it('does not sign when another relay holds the claim', async () => {
      deps = makeDeps({ claim: vi.fn(async () => false) });
      const outcome = await run(transfer(), deps);
      expect(outcome).toEqual({ status: 'minting', detail: 'in_progress' });
      expect(deps.mint).not.toHaveBeenCalled();
      expect(deps.update).not.toHaveBeenCalled();
    });

    it('reconciles when the simulation fails because the nonce was just used', async () => {
      deps = makeDeps({
        mint: vi.fn(
          async (): Promise<MintResult> => ({ kind: 'simulation_failed', error: 'HostError: Error(Contract, #6908)' }),
        ),
      });
      const outcome = await run(transfer(), deps);
      expect(outcome).toEqual({ status: 'minted', detail: 'reconciled', mintTxHash: null });
      expect(written(deps).status).toBe('minted');
    });

    it('reconciles when a failed submission turns out to be delivered', async () => {
      const isNonceUsed = vi.fn<RelayDeps['isNonceUsed']>().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      deps = makeDeps({
        isNonceUsed,
        mint: vi.fn(
          async (): Promise<MintResult> => ({
            kind: 'submit_failed',
            hash: 'h2',
            error: 'Transaction h2 was not confirmed in time',
            uncertain: true,
          }),
        ),
      });
      const outcome = await run(transfer(), deps);
      expect(outcome).toEqual({ status: 'minted', detail: 'reconciled', mintTxHash: 'h2' });
    });

    it('keeps an unconfirmed submission as minting, with its hash, instead of resending', async () => {
      deps = makeDeps({
        mint: vi.fn(
          async (): Promise<MintResult> => ({
            kind: 'submit_failed',
            hash: 'h3',
            error: 'Transaction h3 was not confirmed in time',
            uncertain: true,
          }),
        ),
      });
      const outcome = await run(transfer(), deps);
      expect(outcome).toMatchObject({ status: 'minting', detail: 'unconfirmed', mintTxHash: 'h3' });
      expect(written(deps)).toMatchObject({ status: 'minting', mintTxHash: 'h3', attempts: 1 });
      expect(deps.mint).toHaveBeenCalledTimes(1);
    });

    it('resubmits an abandoned minting row only after confirming the nonce is unused', async () => {
      const stale = new Date(NOW.getTime() - MINTING_STALE_MS - 1000);
      const outcome = await run(transfer({ status: 'minting', mintTxHash: 'old', updatedAt: stale }), deps);
      expect(deps.isNonceUsed).toHaveBeenCalled();
      expect(deps.isNonceUsed.mock.invocationCallOrder[0]!).toBeLessThan(deps.mint.mock.invocationCallOrder[0]!);
      expect(deps.claim).toHaveBeenCalledWith(
        'tr_1',
        ['burned', 'attested', 'needs_trustline'],
        new Date(NOW.getTime() - MINTING_STALE_MS),
      );
      expect(outcome).toMatchObject({ status: 'minted', mintTxHash: 'stellarhash' });
    });
  });

  describe('failures', () => {
    const simulationFailure = () =>
      vi.fn(
        async (): Promise<MintResult> => ({ kind: 'simulation_failed', error: 'HostError: Error(Contract, #1000)' }),
      );

    it('counts a failed simulation and leaves the transfer retryable', async () => {
      deps = makeDeps({ mint: simulationFailure() });
      const outcome = await run(transfer({ attempts: 2 }), deps);
      expect(outcome).toMatchObject({ status: 'attested', detail: 'retry_later' });
      expect(written(deps)).toEqual({
        status: 'attested',
        attempts: 3,
        lastError: 'HostError: Error(Contract, #1000)',
      });
    });

    it('counts a rejected submission the same way', async () => {
      deps = makeDeps({
        mint: vi.fn(
          async (): Promise<MintResult> => ({
            kind: 'submit_failed',
            hash: 'h4',
            error: 'Transaction failed on-chain (status: FAILED).',
            uncertain: false,
          }),
        ),
      });
      const outcome = await run(transfer(), deps);
      expect(outcome).toMatchObject({ status: 'attested', detail: 'retry_later' });
      expect(written(deps)).toMatchObject({ status: 'attested', attempts: 1 });
    });

    it('gives up after the attempt cap', async () => {
      deps = makeDeps({ mint: simulationFailure() });
      const outcome = await run(transfer({ attempts: MAX_RELAY_ATTEMPTS - 1 }), deps);
      expect(outcome).toMatchObject({ status: 'failed', detail: 'gave_up' });
      expect(written(deps)).toMatchObject({ status: 'failed', attempts: MAX_RELAY_ATTEMPTS });
    });

    it('stops resubmitting an abandoned row that used all its attempts', async () => {
      const stale = new Date(NOW.getTime() - MINTING_STALE_MS - 1000);
      const row = transfer({ status: 'minting', mintTxHash: 'old', attempts: MAX_RELAY_ATTEMPTS, updatedAt: stale });
      const outcome = await run(row, deps);
      expect(outcome).toEqual({ status: 'failed', detail: 'gave_up' });
      expect(deps.mint).not.toHaveBeenCalled();
    });

    it('leaves a failed transfer alone unless a person asks', async () => {
      const row = transfer({ status: 'failed', attempts: MAX_RELAY_ATTEMPTS });
      expect(await run(row, deps)).toEqual({ status: 'failed', detail: 'gave_up' });
      expect(deps.fetchMessages).not.toHaveBeenCalled();

      const outcome = await run(row, deps, true);
      expect(outcome.status).toBe('minted');
      expect(deps.claim).toHaveBeenCalledWith(
        'tr_1',
        ['burned', 'attested', 'needs_trustline', 'failed'],
        expect.any(Date),
      );
    });

    it('releases the claim without counting an attempt when nothing could be signed', async () => {
      deps = makeDeps({
        mint: vi.fn(async (): Promise<MintResult> => {
          throw new Error('STELLAR_FEE_SPONSOR_SECRET is not set: the CCTP relay cannot submit');
        }),
      });
      const outcome = await run(transfer(), deps);
      expect(outcome).toMatchObject({ status: 'attested', detail: 'error' });
      expect(written(deps)).toEqual({
        status: 'attested',
        lastError: 'STELLAR_FEE_SPONSOR_SECRET is not set: the CCTP relay cannot submit',
      });
    });

    it('records an Iris outage without changing status or attempts', async () => {
      deps = makeDeps({
        fetchMessages: vi.fn(async () => {
          throw new Error('Iris request failed (503)');
        }),
      });
      const outcome = await run(transfer(), deps);
      expect(outcome).toEqual({ status: 'burned', detail: 'error', error: 'Iris request failed (503)' });
      expect(written(deps)).toEqual({ lastError: 'Iris request failed (503)' });
      expect(deps.mint).not.toHaveBeenCalled();
    });

    it('reads the raw error objects the Stellar SDK throws', async () => {
      deps = makeDeps({
        isNonceUsed: vi.fn(async () => {
          throw { code: -32600, message: 'rpc unavailable' };
        }),
      });
      const outcome = await run(transfer(), deps);
      expect(outcome).toMatchObject({ status: 'burned', detail: 'error', error: '[-32600] rpc unavailable' });
      expect(deps.mint).not.toHaveBeenCalled();
    });

    it('refuses a row with an unknown network', async () => {
      const outcome = await run(transfer({ stellarNetwork: 'futurenet' }), deps);
      expect(outcome).toMatchObject({ detail: 'error' });
      expect(deps.fetchMessages).not.toHaveBeenCalled();
    });
  });
});
