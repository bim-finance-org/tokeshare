'use client';

// CCTP bridge: USDC on Base (or Polygon) → USDC on Stellar.
//
// The user signs two EVM transactions — the USDC approval, then the burn on
// Circle's TokenMessengerV2 — and nothing on Stellar: once Circle attests the
// burn (about 15–19 minutes from Base), our server submits the mint and pays
// its fee. The burn arguments come from a single tested function
// (lib/cctp/encode.ts → prepareDepositForBurn); nothing here builds or edits
// them, because a wrong one locks the funds for good.
//
// A burn is refused until the recipient can actually be credited: the Stellar
// account must exist and trust USDC (the trustline is opened with the same
// sponsored flow as distribution claims).
//
// After the burn, its hash is registered with our API. The hash is also kept
// in localStorage until the server has it, so a tab closed at the wrong moment
// loses nothing: registration resumes on the next visit, and from then on the
// worker finishes the transfer on its own.

import { useCallback } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { parseUnits } from 'viem';
import { useAccount, useChains, usePublicClient, useReadContract, useSwitchChain, useWriteContract } from 'wagmi';
import { CCTP_MIN_AMOUNT, CCTP_NETWORK, CCTP_USDC_DECIMALS, type CctpSourceChain } from '@/config/cctp';
import { getNetworkProfile } from '@/config/stellar';
import { TOKEN_MESSENGER_V2_ABI } from '@/contracts/abis/cctp_abi';
import { ERC20_ABI } from '@/contracts/abis/erc20_abi';
import { useStellarAccount } from '@/context/StellarContext';
import { prepareDepositForBurn } from '@/lib/cctp/encode';
import { readRecipientReadiness } from '@/lib/cctp/recipient';
import type { PublicCctpTransfer } from '@/lib/cctp/transfers';
import { buildPaymentTrustlineXdr } from '@/lib/stellar-assets';

export type CctpTransferView = PublicCctpTransfer;

const BASE = '/api/stellar/cctp';
const TERMINAL = new Set(['minted', 'failed']);

/** Thrown by the API client; `retryable` means the same call may succeed later. */
class CctpApiError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'CctpApiError';
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, init);
  const body = (await res.json().catch(() => ({}))) as T & { error?: string; retryable?: boolean };
  if (!res.ok) {
    // A throttled call is worth repeating too.
    throw new CctpApiError(
      body.error || `Request failed (${res.status})`,
      body.retryable === true || res.status === 429,
    );
  }
  return body;
}

const post = (payload?: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: payload === undefined ? undefined : JSON.stringify(payload),
});

/** "12.5" → 12_500_000n, or null when it is not a USDC amount (max 6 decimals). */
export function parseUsdcAmount(value: string): bigint | null {
  const trimmed = value.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) return null;
  const amount = parseUnits(trimmed, CCTP_USDC_DECIMALS);
  return amount > 0n ? amount : null;
}

// ---- burns not registered yet (localStorage) --------------------------------

/** A burn that happened on-chain but that our server has not accepted yet. */
export interface PendingBurn {
  chain: string;
  burnTxHash: string;
  recipient: string;
  at: string;
  /** Set when the server refused it for good; kept so the hash is not lost. */
  error?: string;
}

const pendingKey = (recipient: string) => `tokeshare:cctp-pending:${CCTP_NETWORK}:${recipient}`;

function readPending(recipient: string): PendingBurn[] {
  try {
    const raw = window.localStorage.getItem(pendingKey(recipient));
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as PendingBurn[]) : [];
  } catch {
    return [];
  }
}

function writePending(recipient: string, burns: PendingBurn[]): void {
  try {
    if (burns.length === 0) window.localStorage.removeItem(pendingKey(recipient));
    else window.localStorage.setItem(pendingKey(recipient), JSON.stringify(burns));
  } catch {
    // Storage unavailable: the burn is still registered in this session.
  }
}

// ---- queries ----------------------------------------------------------------

/** Transfers towards the connected Stellar address; polls while one is in flight. */
export function useCctpTransfers() {
  const { address } = useStellarAccount();
  return useQuery({
    queryKey: ['cctp-transfers', CCTP_NETWORK, address],
    enabled: !!address,
    staleTime: 10_000,
    refetchInterval: (query) => (query.state.data?.some((transfer) => !TERMINAL.has(transfer.status)) ? 20_000 : false),
    queryFn: async (): Promise<CctpTransferView[]> => {
      const body = await call<{ transfers: CctpTransferView[] }>(`/transfers?address=${address}`);
      return body.transfers;
    },
  });
}

/** Whether the connected Stellar address can receive USDC (account exists + trustline). */
export function useCctpRecipient() {
  const { address } = useStellarAccount();
  return useQuery({
    queryKey: ['cctp-recipient', CCTP_NETWORK, address],
    enabled: !!address,
    staleTime: 10_000,
    refetchInterval: (query) => (query.state.data?.ready ? false : 15_000),
    queryFn: () => readRecipientReadiness(getNetworkProfile(CCTP_NETWORK), address!),
  });
}

/** Opens the USDC trustline; the network fee is paid by the platform's sponsor. */
export function useOpenUsdcTrustline() {
  const { address, signTransaction } = useStellarAccount();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (): Promise<void> => {
      if (!address) throw new Error('Stellar wallet not connected');
      const profile = getNetworkProfile(CCTP_NETWORK);
      const xdr = await buildPaymentTrustlineXdr(profile, address);
      const signedXdr = await signTransaction(xdr, profile.networkPassphrase);
      const res = await fetch('/api/stellar/claim/submit', post({ network: CCTP_NETWORK, signedXdr }));
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error || 'The trustline could not be opened');
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['cctp-recipient', CCTP_NETWORK, address] });
      queryClient.invalidateQueries({ queryKey: ['stellar-pay-trustline', CCTP_NETWORK] });
    },
  });
}

/** Asks the server to look at one transfer now (same verified relay as the worker). */
export function useRetryCctpTransfer() {
  const { address } = useStellarAccount();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => call<{ transfer: CctpTransferView }>(`/transfers/${id}/relay`, post()),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['cctp-transfers', CCTP_NETWORK, address] }),
  });
}

/**
 * Burns waiting to be registered, and the loop that registers them. Runs
 * whenever the panel is mounted, so a burn left over from a closed tab is
 * picked up again.
 */
export function usePendingBurns() {
  const { address } = useStellarAccount();
  const queryClient = useQueryClient();

  const pending = useQuery({
    queryKey: ['cctp-pending', CCTP_NETWORK, address],
    enabled: !!address,
    staleTime: Infinity,
    queryFn: () => readPending(address!),
  });

  const save = useCallback(
    (update: (burns: PendingBurn[]) => PendingBurn[]) => {
      if (!address) return;
      const next = update(readPending(address));
      writePending(address, next);
      queryClient.setQueryData(['cctp-pending', CCTP_NETWORK, address], next);
    },
    [address, queryClient],
  );

  const add = useCallback(
    (burn: PendingBurn) => save((burns) => [...burns.filter((entry) => entry.burnTxHash !== burn.burnTxHash), burn]),
    [save],
  );

  const dismiss = useCallback(
    (burnTxHash: string) => save((burns) => burns.filter((entry) => entry.burnTxHash !== burnTxHash)),
    [save],
  );

  /** One registration attempt; returns true once the server has the burn. */
  const register = useCallback(
    async (burn: PendingBurn): Promise<boolean> => {
      try {
        await call('/transfers', post({ chain: burn.chain, burnTxHash: burn.burnTxHash, recipient: burn.recipient }));
        save((burns) => burns.filter((entry) => entry.burnTxHash !== burn.burnTxHash));
        await queryClient.invalidateQueries({ queryKey: ['cctp-transfers', CCTP_NETWORK, address] });
        return true;
      } catch (error) {
        const retryable = !(error instanceof CctpApiError) || error.retryable;
        if (!retryable) {
          const message = error instanceof Error ? error.message : 'Registration refused';
          save((burns) =>
            burns.map((entry) => (entry.burnTxHash === burn.burnTxHash ? { ...entry, error: message } : entry)),
          );
        }
        return false;
      }
    },
    [address, queryClient, save],
  );

  const waiting = (pending.data ?? []).filter((burn) => !burn.error);

  // Keeps trying while something is unregistered (the source chain or Circle
  // may need a few seconds to show the burn).
  useQuery({
    queryKey: ['cctp-pending-sync', CCTP_NETWORK, address, waiting.map((burn) => burn.burnTxHash).join(',')],
    enabled: !!address && waiting.length > 0,
    refetchInterval: 10_000,
    retry: false,
    queryFn: async (): Promise<number> => {
      let registered = 0;
      for (const burn of waiting) if (await register(burn)) registered += 1;
      return registered;
    },
  });

  return { pending: pending.data ?? [], add, dismiss, register };
}

// ---- the bridge -------------------------------------------------------------

/** Wallet state and the two EVM actions (approve, burn) for one source chain. */
export function useCctpBridge(chain: CctpSourceChain) {
  const { address: recipient } = useStellarAccount();
  const { address: evmAddress, isConnected: isEvmConnected, chainId: walletChainId } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  const publicClient = usePublicClient({ chainId: chain.chainId });
  const queryClient = useQueryClient();
  const { add, dismiss, register } = usePendingBurns();
  // The app's wallet config lists mainnets only: a testnet source chain
  // (Base Sepolia) is bridged with `npm run cctp`, not from this panel.
  const isChainAvailable = useChains().some((configured) => configured.id === chain.chainId);

  // Read on the source chain whatever network the wallet currently shows.
  const balance = useReadContract({
    address: chain.usdc,
    abi: ERC20_ABI,
    functionName: 'balanceOf',
    args: evmAddress ? [evmAddress] : undefined,
    chainId: chain.chainId,
    query: { enabled: !!evmAddress && isChainAvailable },
  });
  const allowance = useReadContract({
    address: chain.usdc,
    abi: ERC20_ABI,
    functionName: 'allowance',
    args: evmAddress ? [evmAddress, chain.tokenMessenger] : undefined,
    chainId: chain.chainId,
    query: { enabled: !!evmAddress && isChainAvailable },
  });

  const ensureChain = useCallback(async () => {
    if (walletChainId !== chain.chainId) await switchChainAsync({ chainId: chain.chainId });
  }, [walletChainId, chain.chainId, switchChainAsync]);

  const approve = useMutation({
    mutationFn: async (amount: bigint): Promise<void> => {
      if (!evmAddress || !publicClient) throw new Error('EVM wallet not connected');
      await ensureChain();
      // Exactly the amount about to be burned — never an unlimited approval.
      const hash = await writeContractAsync({
        address: chain.usdc,
        abi: ERC20_ABI,
        functionName: 'approve',
        args: [chain.tokenMessenger, amount],
        chainId: chain.chainId,
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error('The approval transaction failed');
    },
    onSettled: () => allowance.refetch(),
  });

  const burn = useMutation({
    mutationFn: async (amount: bigint): Promise<{ burnTxHash: string; registered: boolean }> => {
      if (!evmAddress || !publicClient) throw new Error('EVM wallet not connected');
      if (!recipient) throw new Error('Stellar wallet not connected');
      if (amount < CCTP_MIN_AMOUNT) throw new Error('The minimum is 1 USDC');

      // Re-checked at the last moment: burning towards an account that cannot
      // be credited would leave the USDC waiting on a trustline.
      const readiness = await readRecipientReadiness(getNetworkProfile(CCTP_NETWORK), recipient);
      if (!readiness.ready) {
        await queryClient.invalidateQueries({ queryKey: ['cctp-recipient', CCTP_NETWORK, recipient] });
        throw new Error('Your Stellar account cannot receive USDC yet — enable USDC first');
      }

      // The only place the burn arguments come from.
      const prepared = prepareDepositForBurn({ amount, recipient, network: CCTP_NETWORK, chain: chain.key });

      await ensureChain();
      const burnTxHash = await writeContractAsync({
        address: prepared.tokenMessenger,
        abi: TOKEN_MESSENGER_V2_ABI,
        functionName: 'depositForBurnWithHook',
        args: prepared.args,
        chainId: prepared.chain.chainId,
      });

      // Remember the hash before anything else can go wrong.
      const pendingBurn: PendingBurn = { chain: chain.key, burnTxHash, recipient, at: new Date().toISOString() };
      add(pendingBurn);

      const receipt = await publicClient.waitForTransactionReceipt({ hash: burnTxHash });
      if (receipt.status !== 'success') {
        dismiss(burnTxHash);
        throw new Error('The burn transaction failed — no USDC left your wallet');
      }

      const registered = await register(pendingBurn);
      return { burnTxHash, registered };
    },
    onSettled: () => {
      balance.refetch();
      allowance.refetch();
    },
  });

  return {
    recipient,
    evmAddress,
    isEvmConnected,
    isChainAvailable,
    isOnChain: walletChainId === chain.chainId,
    switchChain: ensureChain,
    balance: balance.data as bigint | undefined,
    allowance: allowance.data as bigint | undefined,
    approve,
    burn,
  };
}
