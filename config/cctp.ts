// CCTP V2 bridge (Circle): USDC burned on an EVM chain, minted on Stellar.
//
// Client-safe module: public contract addresses, CCTP domains and feature
// flags only. The byte-level encoding lives in lib/cctp/encode.ts and the
// server-side relay in lib/cctp/relay.ts.
//
// A burn towards Stellar MUST name the CctpForwarder contract as both
// `mintRecipient` and `destinationCaller`; the real recipient travels in the
// hook data. Anything else locks the funds forever, so the forwarder address
// is a constant per network here — never an input.

import type { StellarNetwork } from '@/config/stellar';

/** CCTP domain of Stellar (mainnet and testnet). */
export const CCTP_STELLAR_DOMAIN = 27;

/** Standard transfer: hard finality, no fee, the message never expires. */
export const CCTP_STANDARD_FINALITY_THRESHOLD = 2000;
/** Standard transfers towards Stellar are free (GET /v2/burn/USDC/fees/6/27). */
export const CCTP_STANDARD_MAX_FEE = 0n;

/** USDC has 6 decimals on every EVM chain; CCTP message amounts use them too. */
export const CCTP_USDC_DECIMALS = 6;
/** Smallest transfer the panel offers and the relay sponsors: 1 USDC. */
export const CCTP_MIN_AMOUNT = 1_000_000n;

export type CctpChainKey = 'base' | 'polygon';
export const CCTP_CHAIN_KEYS: readonly CctpChainKey[] = ['base', 'polygon'];

export interface CctpSourceChain {
  key: CctpChainKey;
  label: string;
  /** CCTP domain of the source chain. */
  domain: number;
  /** EVM chain id the wallet must be on. */
  chainId: number;
  usdc: `0x${string}`;
  /** TokenMessengerV2: spender of the approval, target of the burn. */
  tokenMessenger: `0x${string}`;
  /** MessageTransmitterV2: emits `MessageSent` in the burn transaction. */
  messageTransmitter: `0x${string}`;
  explorerTxUrl: (hash: string) => string;
  /** Usual wait for a standard-transfer attestation, for display. */
  attestationEta: string;
}

export interface CctpNetworkConfig {
  network: StellarNetwork;
  /** Circle's attestation API (no API key). */
  irisBaseUrl: string;
  stellar: {
    /** `mintRecipient` and `destinationCaller` of every burn; target of `mint_and_forward`. */
    forwarder: string;
    messageTransmitter: string;
    tokenMessengerMinter: string;
  };
  /** Source chains that exist on this network (a chain may be missing on testnet). */
  chains: Partial<Record<CctpChainKey, CctpSourceChain>>;
}

// Same addresses on every EVM mainnet, and on every EVM testnet.
const EVM_MAINNET_TOKEN_MESSENGER = '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d';
const EVM_MAINNET_MESSAGE_TRANSMITTER = '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64';
const EVM_TESTNET_TOKEN_MESSENGER = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA';
const EVM_TESTNET_MESSAGE_TRANSMITTER = '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275';

const MAINNET: CctpNetworkConfig = {
  network: 'mainnet',
  irisBaseUrl: 'https://iris-api.circle.com',
  stellar: {
    forwarder: 'CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T',
    messageTransmitter: 'CACMENFFJPJMSDAJQLX4R7K3SFZIW2LJSE3R2UMLGSWHFHS353FVXAZV',
    tokenMessengerMinter: 'CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL',
  },
  chains: {
    base: {
      key: 'base',
      label: 'Base',
      domain: 6,
      chainId: 8453,
      usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      tokenMessenger: EVM_MAINNET_TOKEN_MESSENGER,
      messageTransmitter: EVM_MAINNET_MESSAGE_TRANSMITTER,
      explorerTxUrl: (hash) => `https://basescan.org/tx/${hash}`,
      attestationEta: 'about 15–19 minutes',
    },
    polygon: {
      key: 'polygon',
      label: 'Polygon',
      domain: 7,
      chainId: 137,
      usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
      tokenMessenger: EVM_MAINNET_TOKEN_MESSENGER,
      messageTransmitter: EVM_MAINNET_MESSAGE_TRANSMITTER,
      explorerTxUrl: (hash) => `https://polygonscan.com/tx/${hash}`,
      attestationEta: 'under a minute',
    },
  },
};

const TESTNET: CctpNetworkConfig = {
  network: 'testnet',
  irisBaseUrl: 'https://iris-api-sandbox.circle.com',
  stellar: {
    forwarder: 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ',
    messageTransmitter: 'CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY',
    tokenMessengerMinter: 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP',
  },
  chains: {
    // Base Sepolia. Polygon has no testnet entry: the rehearsal runs from Base.
    base: {
      key: 'base',
      label: 'Base Sepolia',
      domain: 6,
      chainId: 84532,
      usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      tokenMessenger: EVM_TESTNET_TOKEN_MESSENGER,
      messageTransmitter: EVM_TESTNET_MESSAGE_TRANSMITTER,
      explorerTxUrl: (hash) => `https://sepolia.basescan.org/tx/${hash}`,
      attestationEta: 'about 15–19 minutes',
    },
  },
};

export const CCTP_NETWORKS: Record<StellarNetwork, CctpNetworkConfig> = { mainnet: MAINNET, testnet: TESTNET };

export const getCctpConfig = (network: StellarNetwork): CctpNetworkConfig => CCTP_NETWORKS[network];

/** Shows the bridge panel and opens the API routes. Off unless exactly "true". */
export const CCTP_ENABLED = process.env.NEXT_PUBLIC_CCTP_ENABLED === 'true';

/** Stellar network the app bridges to. Mainnet unless explicitly "testnet". */
export const CCTP_NETWORK: StellarNetwork = process.env.NEXT_PUBLIC_CCTP_NETWORK === 'testnet' ? 'testnet' : 'mainnet';

export const isCctpChainKey = (value: unknown): value is CctpChainKey =>
  typeof value === 'string' && (CCTP_CHAIN_KEYS as readonly string[]).includes(value);

/** Chain keys listed in NEXT_PUBLIC_CCTP_CHAINS (default: Base only). Unknown names are ignored. */
export function parseEnabledChainKeys(raw: string | undefined): CctpChainKey[] {
  const keys = (raw ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(isCctpChainKey);
  const unique = [...new Set(keys)];
  return unique.length > 0 ? unique : ['base'];
}

/** Source chains users may burn from on `network`: listed in the env AND configured there. */
export function enabledCctpChains(
  network: StellarNetwork,
  raw: string | undefined = process.env.NEXT_PUBLIC_CCTP_CHAINS,
): CctpSourceChain[] {
  const config = getCctpConfig(network);
  return parseEnabledChainKeys(raw)
    .map((key) => config.chains[key])
    .filter((chain): chain is CctpSourceChain => !!chain);
}

export const getEnabledCctpChain = (network: StellarNetwork, key: unknown): CctpSourceChain | undefined =>
  enabledCctpChains(network).find((chain) => chain.key === key);
