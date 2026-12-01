// CCTP V2 byte-level encoding for the Stellar route. Pure functions, no I/O.
//
// THE HIGHEST-RISK CODE OF THE BRIDGE. A burn towards Stellar must set BOTH
// `mintRecipient` and `destinationCaller` to the CctpForwarder contract, and
// carry the real recipient in the hook data. A wrong value in either field
// locks the USDC forever (circlefin/stellar-cctp#35). Everything that builds a
// burn goes through prepareDepositForBurn, and everything that reads a message
// goes through decodeCctpMessage — both are pinned by fixed byte vectors in
// encode.test.ts.
//
// Layouts follow Circle's references byte for byte:
//   https://developers.circle.com/cctp/references/stellar (hook data)
//   https://developers.circle.com/cctp/references/technical-guide (message, burn message)
//
// Client-safe: used by the browser hook, the API routes, the worker and the CLI.

import { StrKey } from '@stellar/stellar-sdk';
import { bytesToHex, getAddress, hexToBytes, isHex, type Hex } from 'viem';
import {
  CCTP_STANDARD_FINALITY_THRESHOLD,
  CCTP_STANDARD_MAX_FEE,
  CCTP_STELLAR_DOMAIN,
  getCctpConfig,
  type CctpChainKey,
  type CctpSourceChain,
} from '@/config/cctp';
import { getNetworkProfile, type StellarNetwork } from '@/config/stellar';

// ---- hook data layout ------------------------------------------------------

/** Bytes 0–23: Circle-reserved magic, all zero. Bytes 24–27: version. */
const HOOK_VERSION_OFFSET = 24;
/** Bytes 28–31: length of the recipient strkey. */
const HOOK_LENGTH_OFFSET = 28;
/** Bytes 32+: the recipient strkey, UTF-8. */
const HOOK_RECIPIENT_OFFSET = 32;
const HOOK_VERSION = 0;

// ---- message layout (header, then burn message body) -----------------------

const MSG_VERSION = 0;
const MSG_SOURCE_DOMAIN = 4;
const MSG_DESTINATION_DOMAIN = 8;
const MSG_NONCE = 12;
const MSG_SENDER = 44;
const MSG_RECIPIENT = 76;
const MSG_DESTINATION_CALLER = 108;
const MSG_MIN_FINALITY = 140;
const MSG_FINALITY_EXECUTED = 144;
const MSG_BODY = 148;

const BODY_VERSION = 0;
const BODY_BURN_TOKEN = 4;
const BODY_MINT_RECIPIENT = 36;
const BODY_AMOUNT = 68;
const BODY_MESSAGE_SENDER = 100;
const BODY_MAX_FEE = 132;
const BODY_FEE_EXECUTED = 164;
const BODY_EXPIRATION_BLOCK = 196;
const BODY_HOOK_DATA = 228;

const UINT256_MAX = (1n << 256n) - 1n;

const INVALID_RECIPIENT = 'Invalid Stellar recipient (expected a G…, M… or C… address)';

// ---- small byte helpers ----------------------------------------------------

const readUint32 = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;

function writeUint32(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

const readBytes32 = (bytes: Uint8Array, offset: number): Hex => bytesToHex(bytes.subarray(offset, offset + 32));

const readUint256 = (bytes: Uint8Array, offset: number): bigint => BigInt(readBytes32(bytes, offset));

function toBytes(hex: unknown, what: string): Uint8Array {
  if (typeof hex !== 'string' || !isHex(hex, { strict: true }) || hex.length % 2 !== 0) {
    throw new Error(`${what} is not valid hex`);
  }
  return hexToBytes(hex);
}

// ---- Stellar addresses -----------------------------------------------------

/** True for the three address kinds the forwarder can pay: account (G…), muxed account (M…), contract (C…). */
export function isValidStellarRecipient(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return (
    StrKey.isValidEd25519PublicKey(value) || StrKey.isValidMed25519PublicKey(value) || StrKey.isValidContract(value)
  );
}

/**
 * The classic account behind a recipient, i.e. the one that needs a USDC
 * trustline: the account itself (G…), the base account of a muxed address
 * (M…), or null for a contract (C…), which holds USDC without a trustline.
 */
export function recipientBaseAccount(recipient: string): string | null {
  if (StrKey.isValidEd25519PublicKey(recipient)) return recipient;
  if (StrKey.isValidMed25519PublicKey(recipient)) {
    // A muxed payload is the 32-byte ed25519 key followed by the 8-byte id.
    const payload = StrKey.decodeMed25519PublicKey(recipient);
    return StrKey.encodeEd25519PublicKey(payload.subarray(0, 32));
  }
  if (StrKey.isValidContract(recipient)) return null;
  throw new Error(INVALID_RECIPIENT);
}

/** Stellar contract id (C…) → 0x-prefixed bytes32, as CCTP message fields store it. */
export function stellarContractToBytes32(contractId: string): Hex {
  if (typeof contractId !== 'string' || !StrKey.isValidContract(contractId)) {
    throw new Error(`Invalid Stellar contract id: ${String(contractId)}`);
  }
  return bytesToHex(new Uint8Array(StrKey.decodeContract(contractId)));
}

/** bytes32 of the CctpForwarder of `network`: the only valid mintRecipient / destinationCaller. */
export const forwarderBytes32 = (network: StellarNetwork): Hex =>
  stellarContractToBytes32(getCctpConfig(network).stellar.forwarder);

/** Left-padded bytes32 → checksummed EVM address (how CCTP stores EVM addresses). */
export function bytes32ToEvmAddress(value: string): `0x${string}` {
  const bytes = toBytes(value, 'bytes32');
  if (bytes.length !== 32) throw new Error('bytes32 must be 32 bytes long');
  if (bytes.subarray(0, 12).some((byte) => byte !== 0)) throw new Error('bytes32 is not a left-padded EVM address');
  return getAddress(bytesToHex(bytes.subarray(12)));
}

// ---- hook data -------------------------------------------------------------

/**
 * Hook data telling the CctpForwarder who receives the USDC:
 *   bytes  0–23  zero (Circle-reserved)
 *   bytes 24–27  version, uint32 BE = 0
 *   bytes 28–31  L = length of the recipient strkey, uint32 BE
 *   bytes 32+    the recipient strkey (G…/M…/C…) as UTF-8
 */
export function buildForwarderHookData(recipient: string): Hex {
  if (!isValidStellarRecipient(recipient)) throw new Error(INVALID_RECIPIENT);
  const strkey = new TextEncoder().encode(recipient);
  const hook = new Uint8Array(HOOK_RECIPIENT_OFFSET + strkey.length);
  writeUint32(hook, HOOK_VERSION_OFFSET, HOOK_VERSION);
  writeUint32(hook, HOOK_LENGTH_OFFSET, strkey.length);
  hook.set(strkey, HOOK_RECIPIENT_OFFSET);
  return bytesToHex(hook);
}

/**
 * Reads the forward recipient back out of hook data, with the same checks as
 * the on-chain forwarder (header present, version 0, full strkey present,
 * valid strkey). Throws when the hook data is not a forwarder hook.
 */
export function decodeForwarderHookData(hookData: string): string {
  const bytes = toBytes(hookData, 'Hook data');
  if (bytes.length < HOOK_RECIPIENT_OFFSET) throw new Error('Hook data is too short');
  const version = readUint32(bytes, HOOK_VERSION_OFFSET);
  if (version !== HOOK_VERSION) throw new Error(`Unsupported hook data version ${version}`);
  const length = readUint32(bytes, HOOK_LENGTH_OFFSET);
  if (bytes.length < HOOK_RECIPIENT_OFFSET + length) throw new Error('Hook data is shorter than its recipient length');
  const strkeyBytes = bytes.subarray(HOOK_RECIPIENT_OFFSET, HOOK_RECIPIENT_OFFSET + length);
  // Strkeys are plain ASCII; refuse anything else instead of decoding it loosely.
  if (strkeyBytes.some((byte) => byte < 0x20 || byte > 0x7e)) throw new Error('Hook data recipient is not ASCII');
  const recipient = String.fromCharCode(...strkeyBytes);
  if (!isValidStellarRecipient(recipient)) throw new Error('Hook data recipient is not a valid Stellar address');
  return recipient;
}

// ---- the burn --------------------------------------------------------------

export interface PrepareDepositForBurnInput {
  /** USDC to burn, in 6-decimals units (1 USDC = 1_000_000n). */
  amount: bigint;
  /** Final Stellar recipient: account (G…), muxed account (M…) or contract (C…). */
  recipient: string;
  /** Stellar network the USDC is minted on; selects the forwarder and the EVM side. */
  network: StellarNetwork;
  /** Source chain the burn happens on. */
  chain: CctpChainKey;
}

/** Positional arguments of TokenMessengerV2.depositForBurnWithHook. */
export type DepositForBurnWithHookArgs = readonly [
  amount: bigint,
  destinationDomain: number,
  mintRecipient: Hex,
  burnToken: `0x${string}`,
  destinationCaller: Hex,
  maxFee: bigint,
  minFinalityThreshold: number,
  hookData: Hex,
];

export interface PreparedDepositForBurn {
  /** Source chain the call must be sent on. */
  chain: CctpSourceChain;
  /** TokenMessengerV2 — target of the call and spender of the USDC approval. */
  tokenMessenger: `0x${string}`;
  amount: bigint;
  destinationDomain: number;
  mintRecipient: Hex;
  burnToken: `0x${string}`;
  destinationCaller: Hex;
  maxFee: bigint;
  minFinalityThreshold: number;
  hookData: Hex;
  /** The same values, in call order. */
  args: DepositForBurnWithHookArgs;
}

/**
 * Builds the exact arguments of the EVM burn for a transfer to Stellar. The
 * single place where `mintRecipient`, `destinationCaller` and `hookData` are
 * produced: the forwarder comes from config/cctp.ts, never from the caller.
 * Standard transfer only (finality 2000, no fee).
 */
export function prepareDepositForBurn(input: PrepareDepositForBurnInput): PreparedDepositForBurn {
  const { amount, recipient, network, chain: chainKey } = input;

  if (network !== 'mainnet' && network !== 'testnet') throw new Error(`Unknown Stellar network: ${String(network)}`);
  const config = getCctpConfig(network);
  const chain = config.chains[chainKey];
  if (!chain) throw new Error(`CCTP source chain "${String(chainKey)}" is not configured on ${network}`);

  if (typeof amount !== 'bigint' || amount <= 0n) throw new Error('Amount must be a positive integer');
  if (amount > UINT256_MAX) throw new Error('Amount does not fit in a uint256');

  if (!isValidStellarRecipient(recipient)) throw new Error(INVALID_RECIPIENT);
  // The forwarder refuses to pay itself or the USDC contract: such a burn
  // could never be finalised.
  if (recipient === config.stellar.forwarder || recipient === getNetworkProfile(network).pay.sacId) {
    throw new Error('The recipient cannot be the CCTP forwarder or the USDC contract');
  }

  const forwarder = stellarContractToBytes32(config.stellar.forwarder);
  const hookData = buildForwarderHookData(recipient);

  const prepared: PreparedDepositForBurn = {
    chain,
    tokenMessenger: chain.tokenMessenger,
    amount,
    destinationDomain: CCTP_STELLAR_DOMAIN,
    mintRecipient: forwarder,
    burnToken: chain.usdc,
    destinationCaller: forwarder,
    maxFee: CCTP_STANDARD_MAX_FEE,
    minFinalityThreshold: CCTP_STANDARD_FINALITY_THRESHOLD,
    hookData,
    args: [
      amount,
      CCTP_STELLAR_DOMAIN,
      forwarder,
      chain.usdc,
      forwarder,
      CCTP_STANDARD_MAX_FEE,
      CCTP_STANDARD_FINALITY_THRESHOLD,
      hookData,
    ],
  };

  // Last line of defence before a wallet signs: re-read what was just built.
  if (
    prepared.mintRecipient !== prepared.destinationCaller ||
    prepared.mintRecipient !== forwarderBytes32(network) ||
    prepared.mintRecipient.length !== 66 ||
    decodeForwarderHookData(prepared.hookData) !== recipient
  ) {
    throw new Error('CCTP burn arguments failed their self-check — refusing to build the burn');
  }
  return prepared;
}

// ---- reading a message -----------------------------------------------------

export interface DecodedCctpMessage {
  version: number;
  sourceDomain: number;
  destinationDomain: number;
  /** bytes32; all zero in the on-chain event, assigned by Circle in the attested message. */
  nonce: Hex;
  /** Source-chain contract that sent the message (TokenMessengerV2), bytes32. */
  sender: Hex;
  /** Destination contract handling the body (TokenMessengerMinter on Stellar), bytes32. */
  recipient: Hex;
  /** Only address allowed to deliver the message on the destination, bytes32. */
  destinationCaller: Hex;
  minFinalityThreshold: number;
  finalityThresholdExecuted: number;
  body: {
    version: number;
    burnToken: Hex;
    mintRecipient: Hex;
    /** Burned amount, 6-decimals units. Stellar mints ×10 (7 decimals). */
    amount: bigint;
    /** Caller of depositForBurnWithHook on the source chain, bytes32. */
    messageSender: Hex;
    maxFee: bigint;
    feeExecuted: bigint;
    expirationBlock: bigint;
    hookData: Hex;
  };
  /** Recipient strkey read from the hook data; null when it is not a valid forwarder hook. */
  forwardRecipient: string | null;
}

/**
 * Parses a raw CCTP V2 message carrying a burn message. Needed because Iris
 * returns every address field as `null` when Stellar is involved. Throws when
 * the bytes are too short to hold the fixed-size fields.
 */
export function decodeCctpMessage(message: string): DecodedCctpMessage {
  const bytes = toBytes(message, 'CCTP message');
  if (bytes.length < MSG_BODY + BODY_HOOK_DATA) throw new Error('CCTP message is too short to be a burn message');

  const body = bytes.subarray(MSG_BODY);
  const hookData = bytesToHex(body.subarray(BODY_HOOK_DATA));

  let forwardRecipient: string | null = null;
  try {
    forwardRecipient = decodeForwarderHookData(hookData);
  } catch {
    forwardRecipient = null;
  }

  return {
    version: readUint32(bytes, MSG_VERSION),
    sourceDomain: readUint32(bytes, MSG_SOURCE_DOMAIN),
    destinationDomain: readUint32(bytes, MSG_DESTINATION_DOMAIN),
    nonce: readBytes32(bytes, MSG_NONCE),
    sender: readBytes32(bytes, MSG_SENDER),
    recipient: readBytes32(bytes, MSG_RECIPIENT),
    destinationCaller: readBytes32(bytes, MSG_DESTINATION_CALLER),
    minFinalityThreshold: readUint32(bytes, MSG_MIN_FINALITY),
    finalityThresholdExecuted: readUint32(bytes, MSG_FINALITY_EXECUTED),
    body: {
      version: readUint32(body, BODY_VERSION),
      burnToken: readBytes32(body, BODY_BURN_TOKEN),
      mintRecipient: readBytes32(body, BODY_MINT_RECIPIENT),
      amount: readUint256(body, BODY_AMOUNT),
      messageSender: readBytes32(body, BODY_MESSAGE_SENDER),
      maxFee: readUint256(body, BODY_MAX_FEE),
      feeExecuted: readUint256(body, BODY_FEE_EXECUTED),
      expirationBlock: readUint256(body, BODY_EXPIRATION_BLOCK),
      hookData,
    },
    forwardRecipient,
  };
}

// ---- checking a message before acting on it --------------------------------

export interface ForwarderMessageExpectation {
  network: StellarNetwork;
  /** CCTP domains of the source chains we accept burns from. */
  sourceDomains: readonly number[];
  /** When set, the forward recipient must be exactly this strkey. */
  recipient?: string;
  /** When set, the burned amount must be exactly this many 6-decimals units. */
  amount?: bigint;
}

export type MessageCheck = { ok: true; recipient: string } | { ok: false; reason: string };

/**
 * The checks every message must pass before we store it or spend sponsor XLM
 * on it: bound for Stellar, minted to and deliverable by OUR forwarder only,
 * burned on one of our source chains, and paying a valid recipient.
 */
export function checkForwarderMessage(
  message: DecodedCctpMessage,
  expected: ForwarderMessageExpectation,
): MessageCheck {
  const forwarder = forwarderBytes32(expected.network);

  if (message.destinationDomain !== CCTP_STELLAR_DOMAIN) {
    return { ok: false, reason: `destination domain is ${message.destinationDomain}, not Stellar (27)` };
  }
  if (!expected.sourceDomains.includes(message.sourceDomain)) {
    return { ok: false, reason: `source domain ${message.sourceDomain} is not an enabled source chain` };
  }
  if (message.body.mintRecipient.toLowerCase() !== forwarder) {
    return { ok: false, reason: 'mintRecipient is not the CCTP forwarder' };
  }
  if (message.destinationCaller.toLowerCase() !== forwarder) {
    return { ok: false, reason: 'destinationCaller is not the CCTP forwarder' };
  }
  if (!message.forwardRecipient) {
    return { ok: false, reason: 'hook data does not name a valid Stellar recipient' };
  }
  if (expected.recipient !== undefined && message.forwardRecipient !== expected.recipient) {
    return { ok: false, reason: 'forward recipient differs from the registered recipient' };
  }
  if (message.body.amount <= 0n) {
    return { ok: false, reason: 'burned amount is zero' };
  }
  if (expected.amount !== undefined && message.body.amount !== expected.amount) {
    return { ok: false, reason: 'burned amount differs from the registered amount' };
  }
  return { ok: true, recipient: message.forwardRecipient };
}
