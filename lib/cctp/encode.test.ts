import { describe, expect, it } from 'vitest';
import { StrKey } from '@stellar/stellar-sdk';
import { getCctpConfig } from '@/config/cctp';
import { getNetworkProfile } from '@/config/stellar';
import {
  buildForwarderHookData,
  bytes32ToEvmAddress,
  checkForwarderMessage,
  decodeCctpMessage,
  decodeForwarderHookData,
  forwarderBytes32,
  isValidStellarRecipient,
  prepareDepositForBurn,
  recipientBaseAccount,
  stellarContractToBytes32,
} from './encode';

// Every expected value below was derived OUTSIDE this code base (a standalone
// base32 + CRC16 strkey decoder, and Circle's own reference snippet), or read
// from mainnet. A change that alters one of them alters what a wallet signs.

/** Tokeshare operator account (public). */
const G = 'GCBHFIQNNXYC6AVKCFAC3I6EN3E2ZDNBIQ6RUSZDS2IMYVRXAWZH3OYZ';
/** Muxed form of the same account, id 1234. */
const M = 'MCBHFIQNNXYC6AVKCFAC3I6EN3E2ZDNBIQ6RUSZDS2IMYVRXAWZH2AAAAAAAAAAE2LNDQ';
/** TFW_001 token contract (public). */
const C = 'CC2MTI3REEQUMDJYOLQHK4D6GPGSTGPZOWH3G75SECSOTOH7L7GGLG5O';

const MAINNET_FORWARDER = '0x72bd20ff2f8281801bb05b7c29179026933256fabafeb13e94efd8ddbcfcf291';
const TESTNET_FORWARDER = '0x3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e';

const HOOK_G =
  '0x0000000000000000000000000000000000000000000000000000000000000038' +
  '474342484649514e4e5859433641564b43464143334936454e3345325a444e424951365255535a445332494d5956525841575a48334f595a';
const HOOK_M =
  '0x0000000000000000000000000000000000000000000000000000000000000045' +
  '4d4342484649514e4e5859433641564b43464143334936454e3345325a444e424951365255535a445332494d5956525841575a48324141414141414141414145324c4e4451';
const HOOK_C =
  '0x0000000000000000000000000000000000000000000000000000000000000038' +
  '4343324d54493352454551554d444a594f4c51484b344436475047535447505a4f574833473735534543534f544f48374c3747474c47354f';

/**
 * A well-formed Base → Stellar mainnet message: 1 USDC to G through the
 * forwarder, standard finality. Built by hand from Circle's layout tables.
 */
const MESSAGE_OK =
  '0x' +
  '00000001' + // version
  '00000006' + // source domain: Base
  '0000001b' + // destination domain: Stellar (27)
  'a1'.repeat(32) + // nonce
  '00000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d' + // sender: TokenMessengerV2
  '09a3773ffd1ff361f8315d629adf17d3e4730fd00a6900715431ed4b142aded2' + // recipient: TokenMessengerMinter
  '72bd20ff2f8281801bb05b7c29179026933256fabafeb13e94efd8ddbcfcf291' + // destinationCaller: forwarder
  '000007d0' + // minFinalityThreshold: 2000
  '000007d0' + // finalityThresholdExecuted: 2000
  '00000001' + // body version
  '000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913' + // burnToken: Base USDC
  '72bd20ff2f8281801bb05b7c29179026933256fabafeb13e94efd8ddbcfcf291' + // mintRecipient: forwarder
  '00000000000000000000000000000000000000000000000000000000000f4240' + // amount: 1_000_000
  '0000000000000000000000001111111111111111111111111111111111111111' + // messageSender
  '00'.repeat(32) + // maxFee
  '00'.repeat(32) + // feeExecuted
  '00'.repeat(32) + // expirationBlock
  HOOK_G.slice(2);

/**
 * The real attested message of circlefin/stellar-cctp#35 (Base tx
 * 0x968c4c56…03ac, read from Iris): 20 USDC burned with the recipient's raw
 * account key as `mintRecipient`, no destinationCaller and no hook data. The
 * funds are stuck for good — the exact burn this module must never produce
 * and the relay must never accept.
 */
const MESSAGE_ISSUE_35 =
  '0x00000001000000060000001b84075ad772f661852fdfa9275d32abcd982cc3153b2d59913065e2e4a7e8750900000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d09a3773ffd1ff361f8315d629adf17d3e4730fd00a6900715431ed4b142aded20000000000000000000000000000000000000000000000000000000000000000000007d0000007d000000001000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda029136af603680aad3c2246074559bbc5dbf3076901e20813f8be48e1dbb5d3edd52a0000000000000000000000000000000000000000000000000000000001312d0000000000000000000000000079b7a97aeec9c04e6b231bb286f45df513808ff4000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';

/** Circle's reference implementation, copied from the CCTP Stellar reference page. */
function circleReferenceHookData(forwardRecipientStrkey: string): string {
  const recipientBytes = Buffer.from(forwardRecipientStrkey, 'utf8');
  const hookData = Buffer.alloc(32 + recipientBytes.length);
  hookData.writeUInt32BE(0, 24);
  hookData.writeUInt32BE(recipientBytes.length, 28);
  recipientBytes.copy(hookData, 32);
  return `0x${hookData.toString('hex')}`;
}

describe('stellarContractToBytes32', () => {
  it('decodes the forwarder of each network to its fixed bytes32', () => {
    expect(stellarContractToBytes32('CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T')).toBe(
      MAINNET_FORWARDER,
    );
    expect(stellarContractToBytes32('CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ')).toBe(
      TESTNET_FORWARDER,
    );
    expect(forwarderBytes32('mainnet')).toBe(MAINNET_FORWARDER);
    expect(forwarderBytes32('testnet')).toBe(TESTNET_FORWARDER);
  });

  it('matches the TokenMessengerMinter bytes32 found in a real mainnet message', () => {
    const real = decodeCctpMessage(MESSAGE_ISSUE_35);
    expect(stellarContractToBytes32(getCctpConfig('mainnet').stellar.tokenMessengerMinter)).toBe(real.recipient);
  });

  it('refuses anything that is not a contract id', () => {
    // An account key converted to bytes32 is exactly the mistake of issue #35.
    expect(() => stellarContractToBytes32(G)).toThrow(/Invalid Stellar contract id/);
    expect(() => stellarContractToBytes32(M)).toThrow();
    expect(() => stellarContractToBytes32('')).toThrow();
    expect(() => stellarContractToBytes32(`${C.slice(0, -1)}A`)).toThrow(); // bad checksum
    expect(() => stellarContractToBytes32(undefined as unknown as string)).toThrow();
  });
});

describe('buildForwarderHookData', () => {
  it('produces the fixed bytes for an account, a muxed account and a contract', () => {
    expect(buildForwarderHookData(G)).toBe(HOOK_G);
    expect(buildForwarderHookData(M)).toBe(HOOK_M);
    expect(buildForwarderHookData(C)).toBe(HOOK_C);
  });

  it('lays the fields out as Circle specifies', () => {
    const bytes = Buffer.from(buildForwarderHookData(G).slice(2), 'hex');
    expect(bytes.length).toBe(32 + 56);
    expect(bytes.subarray(0, 24).every((byte) => byte === 0)).toBe(true); // reserved
    expect(bytes.readUInt32BE(24)).toBe(0); // version
    expect(bytes.readUInt32BE(28)).toBe(56); // strkey length
    expect(bytes.subarray(32).toString('utf8')).toBe(G);
  });

  it('matches Circle’s reference implementation byte for byte', () => {
    const random = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7));
    for (const recipient of [G, M, C, random]) {
      expect(buildForwarderHookData(recipient)).toBe(circleReferenceHookData(recipient));
    }
  });

  it('rejects anything that is not a valid G/M/C strkey', () => {
    const invalid = [
      '',
      'not-an-address',
      G.toLowerCase(),
      ` ${G}`,
      `${G} `,
      G.slice(0, -1), // truncated
      `${G.slice(0, -1)}A`, // bad checksum
      `${G}A`,
      'SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHU', // secret-seed shaped
      '0x1111111111111111111111111111111111111111', // EVM address
      MAINNET_FORWARDER, // bytes32 instead of a strkey
    ];
    for (const value of invalid) {
      expect(isValidStellarRecipient(value)).toBe(false);
      expect(() => buildForwarderHookData(value)).toThrow(/Invalid Stellar recipient/);
    }
    expect(() => buildForwarderHookData(undefined as unknown as string)).toThrow();
    expect(() => buildForwarderHookData(null as unknown as string)).toThrow();
  });
});

describe('decodeForwarderHookData', () => {
  it('round-trips every recipient kind', () => {
    for (const recipient of [G, M, C]) {
      expect(decodeForwarderHookData(buildForwarderHookData(recipient))).toBe(recipient);
    }
  });

  it('ignores trailing integrator bytes after the recipient', () => {
    expect(decodeForwarderHookData(`${HOOK_G}deadbeef`)).toBe(G);
  });

  it('rejects malformed hook data', () => {
    expect(() => decodeForwarderHookData('0x')).toThrow(/too short/);
    expect(() => decodeForwarderHookData(`0x${'00'.repeat(31)}`)).toThrow(/too short/);
    // Declared length longer than the bytes present.
    expect(() => decodeForwarderHookData(HOOK_G.slice(0, -2))).toThrow(/shorter than/);
    // Version 1.
    expect(() => decodeForwarderHookData(`0x${'00'.repeat(27)}01${HOOK_G.slice(58)}`)).toThrow(/version/);
    // Recipient bytes that are not a strkey.
    expect(() => decodeForwarderHookData(`0x${'00'.repeat(31)}04deadbeef`)).toThrow();
    expect(() => decodeForwarderHookData('nope')).toThrow(/not valid hex/);
  });
});

describe('recipientBaseAccount', () => {
  it('returns the account that needs the trustline', () => {
    expect(recipientBaseAccount(G)).toBe(G);
    expect(recipientBaseAccount(M)).toBe(G);
    expect(recipientBaseAccount(C)).toBeNull();
    expect(() => recipientBaseAccount('nope')).toThrow();
  });
});

describe('bytes32ToEvmAddress', () => {
  it('unpads a CCTP address field', () => {
    expect(
      bytes32ToEvmAddress('0x00000000000000000000000079b7a97aeec9c04e6b231bb286f45df513808ff4').toLowerCase(),
    ).toBe('0x79b7a97aeec9c04e6b231bb286f45df513808ff4');
    expect(() => bytes32ToEvmAddress(MAINNET_FORWARDER)).toThrow(/left-padded/);
    expect(() => bytes32ToEvmAddress('0x1234')).toThrow();
  });
});

describe('prepareDepositForBurn', () => {
  it('builds the exact burn arguments for Base → Stellar mainnet', () => {
    const prepared = prepareDepositForBurn({ amount: 1_000_000n, recipient: G, network: 'mainnet', chain: 'base' });
    expect(prepared.tokenMessenger).toBe('0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d');
    expect(prepared.chain.chainId).toBe(8453);
    expect(prepared.args).toEqual([
      1_000_000n,
      27,
      MAINNET_FORWARDER,
      '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      MAINNET_FORWARDER,
      0n,
      2000,
      HOOK_G,
    ]);
    // Named fields and positional args are the same values.
    expect([
      prepared.amount,
      prepared.destinationDomain,
      prepared.mintRecipient,
      prepared.burnToken,
      prepared.destinationCaller,
      prepared.maxFee,
      prepared.minFinalityThreshold,
      prepared.hookData,
    ]).toEqual([...prepared.args]);
  });

  it('builds the exact burn arguments for Base Sepolia → Stellar testnet', () => {
    const prepared = prepareDepositForBurn({ amount: 2_500_000n, recipient: G, network: 'testnet', chain: 'base' });
    expect(prepared.tokenMessenger).toBe('0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA');
    expect(prepared.chain.chainId).toBe(84532);
    expect(prepared.args).toEqual([
      2_500_000n,
      27,
      TESTNET_FORWARDER,
      '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      TESTNET_FORWARDER,
      0n,
      2000,
      HOOK_G,
    ]);
  });

  it('builds Polygon burns with the Polygon USDC and domain-independent fields', () => {
    const prepared = prepareDepositForBurn({ amount: 1_000_000n, recipient: C, network: 'mainnet', chain: 'polygon' });
    expect(prepared.chain.domain).toBe(7);
    expect(prepared.chain.chainId).toBe(137);
    expect(prepared.burnToken).toBe('0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359');
    expect(prepared.hookData).toBe(HOOK_C);
  });

  it('always sets mintRecipient === destinationCaller === the forwarder, on both networks', () => {
    const expected = { mainnet: MAINNET_FORWARDER, testnet: TESTNET_FORWARDER } as const;
    for (const network of ['mainnet', 'testnet'] as const) {
      for (const recipient of [G, M, C]) {
        const prepared = prepareDepositForBurn({ amount: 1n, recipient, network, chain: 'base' });
        expect(prepared.mintRecipient).toBe(expected[network]);
        expect(prepared.destinationCaller).toBe(expected[network]);
        expect(prepared.mintRecipient).toBe(prepared.destinationCaller);
        expect(prepared.mintRecipient).toBe(stellarContractToBytes32(getCctpConfig(network).stellar.forwarder));
        // The recipient never leaks into the two address fields (issue #35).
        expect(prepared.args[2]).toBe(expected[network]);
        expect(prepared.args[4]).toBe(expected[network]);
        expect(prepared.destinationDomain).toBe(27);
        expect(prepared.minFinalityThreshold).toBe(2000);
        expect(prepared.maxFee).toBe(0n);
      }
    }
  });

  it('rejects invalid input', () => {
    const base = { amount: 1_000_000n, recipient: G, network: 'mainnet', chain: 'base' } as const;
    expect(() => prepareDepositForBurn({ ...base, amount: 0n })).toThrow(/positive/);
    expect(() => prepareDepositForBurn({ ...base, amount: -1n })).toThrow(/positive/);
    expect(() => prepareDepositForBurn({ ...base, amount: 1 as unknown as bigint })).toThrow(/positive/);
    expect(() => prepareDepositForBurn({ ...base, amount: 1n << 256n })).toThrow(/uint256/);
    expect(() => prepareDepositForBurn({ ...base, recipient: '' })).toThrow(/Invalid Stellar recipient/);
    expect(() => prepareDepositForBurn({ ...base, recipient: G.slice(0, -1) })).toThrow(/Invalid Stellar recipient/);
    expect(() => prepareDepositForBurn({ ...base, recipient: '0x1111111111111111111111111111111111111111' })).toThrow();
    expect(() => prepareDepositForBurn({ ...base, chain: 'ethereum' as never })).toThrow(/not configured/);
    expect(() => prepareDepositForBurn({ ...base, network: 'futurenet' as never })).toThrow(/Unknown Stellar network/);
    // Polygon has no testnet entry.
    expect(() => prepareDepositForBurn({ ...base, network: 'testnet', chain: 'polygon' })).toThrow(/not configured/);
  });

  it('refuses recipients the forwarder can never pay', () => {
    for (const network of ['mainnet', 'testnet'] as const) {
      const forwarder = getCctpConfig(network).stellar.forwarder;
      const usdc = getNetworkProfile(network).pay.sacId;
      for (const recipient of [forwarder, usdc]) {
        expect(() => prepareDepositForBurn({ amount: 1n, recipient, network, chain: 'base' })).toThrow(
          /cannot be the CCTP forwarder/,
        );
      }
    }
  });
});

describe('decodeCctpMessage', () => {
  it('decodes every field of a forwarder message', () => {
    const decoded = decodeCctpMessage(MESSAGE_OK);
    expect(decoded).toEqual({
      version: 1,
      sourceDomain: 6,
      destinationDomain: 27,
      nonce: `0x${'a1'.repeat(32)}`,
      sender: '0x00000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d',
      recipient: '0x09a3773ffd1ff361f8315d629adf17d3e4730fd00a6900715431ed4b142aded2',
      destinationCaller: MAINNET_FORWARDER,
      minFinalityThreshold: 2000,
      finalityThresholdExecuted: 2000,
      body: {
        version: 1,
        burnToken: '0x000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        mintRecipient: MAINNET_FORWARDER,
        amount: 1_000_000n,
        messageSender: '0x0000000000000000000000001111111111111111111111111111111111111111',
        maxFee: 0n,
        feeExecuted: 0n,
        expirationBlock: 0n,
        hookData: HOOK_G,
      },
      forwardRecipient: G,
    });
  });

  it('round-trips prepareDepositForBurn through a message', () => {
    for (const recipient of [G, M, C]) {
      const prepared = prepareDepositForBurn({ amount: 123_456_789n, recipient, network: 'mainnet', chain: 'base' });
      const message =
        MESSAGE_OK.slice(0, 2 + 2 * (148 + 36)) +
        prepared.mintRecipient.slice(2) +
        prepared.amount.toString(16).padStart(64, '0') +
        MESSAGE_OK.slice(2 + 2 * (148 + 100), 2 + 2 * (148 + 228)) +
        prepared.hookData.slice(2);
      const decoded = decodeCctpMessage(message);
      expect(decoded.destinationDomain).toBe(prepared.destinationDomain);
      expect(decoded.destinationCaller).toBe(prepared.destinationCaller);
      expect(decoded.body.mintRecipient).toBe(prepared.mintRecipient);
      expect(decoded.body.amount).toBe(prepared.amount);
      expect(decoded.body.hookData).toBe(prepared.hookData);
      expect(decoded.forwardRecipient).toBe(recipient);
    }
  });

  it('decodes the real message of issue #35 as Iris reports it', () => {
    const decoded = decodeCctpMessage(MESSAGE_ISSUE_35);
    // Fields Iris does decode — they must agree with ours.
    expect(decoded.sourceDomain).toBe(6);
    expect(decoded.destinationDomain).toBe(27);
    expect(decoded.nonce).toBe('0x84075ad772f661852fdfa9275d32abcd982cc3153b2d59913065e2e4a7e87509');
    expect(bytes32ToEvmAddress(decoded.sender).toLowerCase()).toBe('0x28b5a0e9c621a5badaa536219b3a228c8168cf5d');
    expect(decoded.minFinalityThreshold).toBe(2000);
    expect(decoded.finalityThresholdExecuted).toBe(2000);
    expect(bytes32ToEvmAddress(decoded.body.burnToken).toLowerCase()).toBe(
      '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    );
    expect(decoded.body.amount).toBe(20_000_000n);
    expect(bytes32ToEvmAddress(decoded.body.messageSender).toLowerCase()).toBe(
      '0x79b7a97aeec9c04e6b231bb286f45df513808ff4',
    );
    expect(decoded.body.maxFee).toBe(0n);
    expect(decoded.body.feeExecuted).toBe(0n);
    expect(decoded.body.expirationBlock).toBe(0n);
    // Fields Iris returns as null: the mistake itself.
    expect(decoded.body.mintRecipient).toBe(
      `0x${Buffer.from(StrKey.decodeEd25519PublicKey('GBVPMA3IBKWTYISGA5CVTO6F3PZQO2IB4IEBH6F6JDQ5XNOT5XKSVAU4')).toString('hex')}`,
    );
    expect(decoded.destinationCaller).toBe(`0x${'00'.repeat(32)}`);
    expect(decoded.body.hookData).toBe('0x');
    expect(decoded.forwardRecipient).toBeNull();
  });

  it('rejects bytes that cannot be a burn message', () => {
    expect(() => decodeCctpMessage('0x')).toThrow(/too short/);
    expect(() => decodeCctpMessage(MESSAGE_OK.slice(0, 2 + 2 * 375))).toThrow(/too short/);
    expect(() => decodeCctpMessage('PENDING')).toThrow(/not valid hex/);
    expect(() => decodeCctpMessage(`${MESSAGE_OK}0`)).toThrow(/not valid hex/);
  });
});

describe('checkForwarderMessage', () => {
  const expected = { network: 'mainnet', sourceDomains: [6], recipient: G, amount: 1_000_000n } as const;
  /** Replaces `length` bytes at byte `offset` of MESSAGE_OK. */
  const patch = (offset: number, hex: string) =>
    decodeCctpMessage(MESSAGE_OK.slice(0, 2 + 2 * offset) + hex + MESSAGE_OK.slice(2 + 2 * offset + hex.length));

  it('accepts a message minted to and deliverable by our forwarder', () => {
    expect(checkForwarderMessage(decodeCctpMessage(MESSAGE_OK), expected)).toEqual({ ok: true, recipient: G });
  });

  it('rejects the burn of issue #35', () => {
    const check = checkForwarderMessage(decodeCctpMessage(MESSAGE_ISSUE_35), {
      network: 'mainnet',
      sourceDomains: [6],
    });
    expect(check).toEqual({ ok: false, reason: 'mintRecipient is not the CCTP forwarder' });
  });

  it('rejects a wrong destination domain', () => {
    expect(checkForwarderMessage(patch(8, '00000000'), expected)).toMatchObject({
      ok: false,
      reason: /destination domain/,
    });
  });

  it('rejects a source chain we do not serve', () => {
    expect(checkForwarderMessage(patch(4, '00000007'), expected)).toMatchObject({
      ok: false,
      reason: /source domain 7/,
    });
    expect(checkForwarderMessage(patch(4, '00000007'), { ...expected, sourceDomains: [6, 7] })).toMatchObject({
      ok: true,
    });
  });

  it('rejects a mintRecipient or destinationCaller that is not our forwarder', () => {
    const other = TESTNET_FORWARDER.slice(2);
    expect(checkForwarderMessage(patch(148 + 36, other), expected)).toMatchObject({
      ok: false,
      reason: /mintRecipient/,
    });
    expect(checkForwarderMessage(patch(108, other), expected)).toMatchObject({
      ok: false,
      reason: /destinationCaller/,
    });
    expect(checkForwarderMessage(patch(108, '00'.repeat(32)), expected)).toMatchObject({
      ok: false,
      reason: /destinationCaller/,
    });
    // The mainnet message is not valid for the testnet forwarder either.
    expect(checkForwarderMessage(decodeCctpMessage(MESSAGE_OK), { ...expected, network: 'testnet' })).toMatchObject({
      ok: false,
    });
  });

  it('rejects a recipient or amount that differs from the registered one', () => {
    const message = decodeCctpMessage(MESSAGE_OK);
    expect(checkForwarderMessage(message, { ...expected, recipient: C })).toMatchObject({
      ok: false,
      reason: /forward recipient/,
    });
    expect(checkForwarderMessage(message, { ...expected, amount: 2_000_000n })).toMatchObject({
      ok: false,
      reason: /amount/,
    });
  });

  it('rejects missing hook data and a zero amount', () => {
    const noHook = decodeCctpMessage(MESSAGE_OK.slice(0, 2 + 2 * (148 + 228)));
    expect(checkForwarderMessage(noHook, { network: 'mainnet', sourceDomains: [6] })).toMatchObject({
      ok: false,
      reason: /hook data/,
    });
    expect(
      checkForwarderMessage(patch(148 + 68, '00'.repeat(32)), { network: 'mainnet', sourceDomains: [6] }),
    ).toMatchObject({ ok: false, reason: /zero/ });
  });
});
