import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Keypair, SorobanDataBuilder } from '@stellar/stellar-sdk';

// The keeper pays Soroban rent ahead of time so that no investor transaction
// ever lands on a top-up (below 29 days) or a restore (archived contract).

const server = vi.hoisted(() => ({
  getLedgerEntries: vi.fn(),
  getLatestLedger: vi.fn(),
  getAccount: vi.fn(),
  simulateTransaction: vi.fn(),
}));
const submit = vi.hoisted(() => vi.fn());

vi.mock('@/lib/stellar', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getServer: () => server,
  submitSignedXdr: submit,
}));

const {
  CONTRACT_SELF_BUMP_DAYS,
  LEDGERS_PER_DAY,
  contractsToKeep,
  keepContractAlive,
  planTtl,
  ttlNetworks,
  ttlPolicy,
  ttlProblems,
} = await import('./stellar-ttl');
const { Account } = await import('@stellar/stellar-sdk');

const LATEST = 1_000_000;
const inDays = (days: number) => LATEST + days * LEDGERS_PER_DAY;
const POLICY = ttlPolicy({});
const CONTRACT = {
  network: 'mainnet' as const,
  contractId: 'CAFYUWC2U7GX4DNG6JRZLPYDNXDOLJNHP5RWVAMOTOA5QO75N4B56X45',
  label: 'TFW_001 sale',
};

/** getLedgerEntries answers: first call is the instance, second its Wasm code. */
function entries(instanceUntil: number | undefined, codeUntil: number | undefined) {
  const instance = {
    liveUntilLedgerSeq: instanceUntil,
    val: {
      type: 'contractData',
      contractData: {
        val: {
          type: 'scvContractInstance',
          instance: { executable: { type: 'contractExecutableWasm', wasmHash: new Uint8Array(32).fill(7) } },
        },
      },
    },
  };
  server.getLedgerEntries
    .mockResolvedValueOnce({ entries: [instance] })
    .mockResolvedValueOnce({ entries: codeUntil === undefined ? [] : [{ liveUntilLedgerSeq: codeUntil }] });
}

const simulate = (fee: string) =>
  server.simulateTransaction.mockResolvedValue({
    // Shape of an already-parsed successful simulation.
    _parsed: true,
    minResourceFee: fee,
    transactionData: new SorobanDataBuilder(),
    latestLedger: LATEST,
    events: [],
  });

beforeEach(() => {
  vi.resetAllMocks();
  server.getLatestLedger.mockResolvedValue({ sequence: LATEST });
});

describe('ttlPolicy', () => {
  it('defaults to keeping every contract above the 30-day self top-up', () => {
    expect(POLICY.minDays).toBe(35);
    expect(POLICY.targetDays).toBe(65);
    expect(POLICY.minDays).toBeGreaterThan(CONTRACT_SELF_BUMP_DAYS);
  });

  it('never lets the threshold fall to where users would pay the top-up', () => {
    const policy = ttlPolicy({ STELLAR_TTL_MIN_DAYS: '10', STELLAR_TTL_TARGET_DAYS: '5' });
    expect(policy.minDays).toBe(CONTRACT_SELF_BUMP_DAYS + 1);
    expect(policy.targetDays).toBeGreaterThan(policy.minDays);
  });

  it('reads fee caps in XLM and ignores garbage', () => {
    expect(ttlPolicy({ STELLAR_TTL_MAX_FEE_XLM: '2.5' }).maxExtendFee).toBe(25_000_000n);
    expect(ttlPolicy({ STELLAR_TTL_MAX_FEE_XLM: 'abc' }).maxExtendFee).toBe(120_000_000n);
    expect(ttlPolicy({}).maxRestoreFee).toBe(400_000_000n);
  });
});

describe('ttlNetworks', () => {
  it('is mainnet only unless told otherwise', () => {
    expect(ttlNetworks(undefined)).toEqual(['mainnet']);
    expect(ttlNetworks(' testnet , mainnet ')).toEqual(['testnet', 'mainnet']);
  });

  it('refuses an unknown network', () => {
    expect(() => ttlNetworks('pubnet')).toThrow('pubnet');
  });
});

describe('contractsToKeep', () => {
  it('lists the token, the sale and the distributor of mainnet, once each', () => {
    const kept = contractsToKeep(['mainnet']);
    const labels = kept.map((c) => c.label);
    expect(labels).toContain('TFW_001 token');
    expect(labels).toContain('TFW_001 sale');
    expect(new Set(kept.map((c) => c.contractId)).size).toBe(kept.length);
    expect(kept.every((c) => c.network === 'mainnet' && c.contractId)).toBe(true);
  });
});

describe('planTtl', () => {
  it('does nothing while both entries are above the threshold', () => {
    expect(planTtl({ instanceLiveUntil: inDays(40), codeLiveUntil: inDays(90) }, LATEST, POLICY)).toEqual({
      action: 'none',
      daysLeft: 40,
    });
  });

  it('extends when the shorter of the two entries is under the threshold', () => {
    const plan = planTtl({ instanceLiveUntil: inDays(120), codeLiveUntil: inDays(28) }, LATEST, POLICY);
    expect(plan).toEqual({ action: 'extend', daysLeft: 28, extendTo: 65 * LEDGERS_PER_DAY });
  });

  it('restores an archived instance or archived code', () => {
    expect(planTtl({ instanceLiveUntil: null, codeLiveUntil: inDays(50) }, LATEST, POLICY)).toEqual({
      action: 'restore',
      archived: ['instance'],
    });
    expect(planTtl({ instanceLiveUntil: inDays(50), codeLiveUntil: LATEST - 1 }, LATEST, POLICY)).toEqual({
      action: 'restore',
      archived: ['code'],
    });
  });

  it('judges a contract without its own code (a Stellar Asset Contract) on its instance alone', () => {
    expect(planTtl({ instanceLiveUntil: inDays(50), codeLiveUntil: undefined }, LATEST, POLICY).action).toBe('none');
    expect(planTtl({ instanceLiveUntil: inDays(20), codeLiveUntil: undefined }, LATEST, POLICY).action).toBe('extend');
  });
});

describe('keepContractAlive', () => {
  const signer = Keypair.random();

  it('reports ok and sends nothing when the contract has time left', async () => {
    entries(inDays(60), inDays(60));
    const result = await keepContractAlive(CONTRACT, { policy: POLICY, signer });
    expect(result).toMatchObject({ outcome: 'ok', daysLeft: 60 });
    expect(server.simulateTransaction).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('extends a contract under the threshold and reports the fee and the hash', async () => {
    entries(inDays(28), inDays(28));
    simulate('46117994');
    server.getAccount.mockResolvedValue(new Account(signer.publicKey(), '1'));
    submit.mockResolvedValue('abc123');

    const result = await keepContractAlive(CONTRACT, { policy: POLICY, signer });

    expect(result).toMatchObject({ outcome: 'extended', daysLeft: 28, feeXlm: '4.6117994', txHash: 'abc123' });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('a dry run simulates and never signs or submits, even without a key', async () => {
    entries(inDays(28), inDays(28));
    simulate('46117994');
    const result = await keepContractAlive(CONTRACT, { policy: POLICY, signer: null, dryRun: true });
    expect(result).toMatchObject({ outcome: 'would_extend', feeXlm: '4.6117994' });
    expect(server.getAccount).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('plans a restore for an archived contract', async () => {
    entries(undefined, undefined);
    simulate('309067887');
    const result = await keepContractAlive(CONTRACT, { policy: POLICY, signer: null, dryRun: true });
    expect(result).toMatchObject({ outcome: 'would_restore', daysLeft: null, feeXlm: '30.9067887' });
  });

  it('skips, without submitting, when the fee is above its cap', async () => {
    entries(inDays(28), inDays(28));
    simulate('500000000'); // 50 XLM for an extension capped at 12
    server.getAccount.mockResolvedValue(new Account(signer.publicKey(), '1'));
    const result = await keepContractAlive(CONTRACT, { policy: POLICY, signer });
    expect(result.outcome).toBe('skipped');
    expect(result.detail).toContain('above the cap');
    expect(submit).not.toHaveBeenCalled();
  });

  it('skips when something is needed but no key is configured', async () => {
    entries(inDays(28), inDays(28));
    simulate('46117994');
    const result = await keepContractAlive(CONTRACT, { policy: POLICY, signer: null });
    expect(result.outcome).toBe('skipped');
    expect(result.detail).toContain('no signing key');
    expect(submit).not.toHaveBeenCalled();
  });

  it('turns an insufficient balance into an actionable message, and never throws', async () => {
    entries(inDays(28), inDays(28));
    simulate('46117994');
    server.getAccount.mockResolvedValue(new Account(signer.publicKey(), '1'));
    submit.mockRejectedValue(new Error('Submission rejected: {"result":"tx_insufficient_balance"}'));

    const result = await keepContractAlive(CONTRACT, { policy: POLICY, signer });
    expect(result.outcome).toBe('error');
    expect(result.detail).toContain('top it up');
  });

  it('reports a failed simulation and a raw RPC error object', async () => {
    entries(inDays(28), inDays(28));
    server.simulateTransaction.mockResolvedValue({ error: 'HostError: boom' });
    expect(await keepContractAlive(CONTRACT, { policy: POLICY, signer })).toMatchObject({ outcome: 'error' });

    server.getLedgerEntries
      .mockReset()
      .mockRejectedValue({ code: -32001, message: 'request exceeded processing limit' });
    const result = await keepContractAlive(CONTRACT, { policy: POLICY, signer });
    expect(result).toMatchObject({ outcome: 'error', detail: expect.stringContaining('processing limit') });
  });
});

describe('ttlProblems', () => {
  it('keeps only what an operator must act on', () => {
    const base = { ...CONTRACT, daysLeft: 10 };
    const results = [
      { ...base, outcome: 'ok' as const },
      { ...base, outcome: 'extended' as const },
      { ...base, outcome: 'skipped' as const },
      { ...base, outcome: 'error' as const },
    ];
    expect(ttlProblems(results).map((r) => r.outcome)).toEqual(['skipped', 'error']);
  });
});
