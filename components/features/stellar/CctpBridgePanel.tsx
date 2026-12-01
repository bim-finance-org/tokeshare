'use client';

// Bridge panel: bring USDC from Base (or Polygon) to the connected Stellar
// wallet with Circle's CCTP.
//
// A short checklist — the Stellar account can receive USDC, an EVM wallet is
// connected — then two EVM signatures: the approval and the burn. Nothing is
// signed on Stellar: once Circle has attested the burn, our server delivers
// the USDC and pays the fee, even if this page was closed in the meantime.
//
// The recipient is always the connected Stellar wallet and is shown read-only;
// the routing fields of the burn are not inputs (lib/cctp/encode.ts).

import React, { useState } from 'react';
import { useAppKit } from '@reown/appkit/react';
import { formatUnits } from 'viem';
import { ArrowLeftRight, Loader2, RefreshCw, ShieldCheck, Wallet } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  CCTP_ENABLED,
  CCTP_MIN_AMOUNT,
  CCTP_NETWORK,
  CCTP_USDC_DECIMALS,
  enabledCctpChains,
  getCctpConfig,
  isCctpChainKey,
  type CctpSourceChain,
} from '@/config/cctp';
import type { StellarNetwork } from '@/config/stellar';
import { useStellarAccount } from '@/context/StellarContext';
import {
  parseUsdcAmount,
  useCctpBridge,
  useCctpRecipient,
  useCctpTransfers,
  useOpenUsdcTrustline,
  usePendingBurns,
  useRetryCctpTransfer,
  type CctpTransferView,
} from '@/hooks/useCctpBridge';
import { notify } from '@/lib/notify';
import { explorerTxUrl } from '@/lib/stellar';

const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;

const sourceChainOf = (key: string): CctpSourceChain | undefined =>
  isCctpChainKey(key) ? getCctpConfig(CCTP_NETWORK).chains[key] : undefined;

/** One line of the checklist. */
const Step = ({ done, title, children }: { done: boolean; title: string; children?: React.ReactNode }) => (
  <div className="flex gap-3 py-3">
    <span
      className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${
        done ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-100 text-gray-400'
      }`}
    >
      {done ? '✓' : '•'}
    </span>
    <div className="min-w-0 flex-1">
      <p className="text-sm font-semibold text-color4">{title}</p>
      {children}
    </div>
  </div>
);

function statusLabel(transfer: CctpTransferView): string {
  switch (transfer.status) {
    case 'burned': {
      const eta = sourceChainOf(transfer.sourceChain)?.attestationEta;
      return `Waiting for Circle to confirm the burn${eta ? ` (${eta})` : ''}`;
    }
    case 'attested':
      return 'Confirmed by Circle — delivering to Stellar';
    case 'needs_trustline':
      return 'Waiting for USDC to be enabled on your Stellar account';
    case 'minting':
      return 'Delivering to Stellar…';
    case 'minted':
      return 'USDC received';
    default:
      return 'Delayed — your USDC is safe, we are looking into it';
  }
}

/** Statuses where asking the server to look again can change something. */
const CAN_CHECK = new Set(['burned', 'attested', 'needs_trustline', 'failed']);

const TxLink = ({ href, children }: { href: string; children: React.ReactNode }) => (
  <a className="text-xs text-gray-400 underline hover:text-color4" href={href} target="_blank" rel="noreferrer">
    {children}
  </a>
);

/** Transfers of the connected wallet, plus burns the server has not accepted yet. */
const Transfers = () => {
  const { data: transfers } = useCctpTransfers();
  const { pending, dismiss } = usePendingBurns();
  const retry = useRetryCctpTransfer();

  if (pending.length === 0 && (!transfers || transfers.length === 0)) return null;

  return (
    <div className="py-3">
      <p className="text-xs font-medium uppercase tracking-wide text-gray-400">Transfers</p>
      <ul className="mt-2 divide-y divide-gray-100">
        {pending.map((burn) => {
          const chain = sourceChainOf(burn.chain);
          return (
            <li key={burn.burnTxHash} className="flex items-center justify-between gap-3 py-2 text-sm">
              <span className="min-w-0 text-gray-600">
                {burn.error ? `Could not be registered: ${burn.error}` : 'Registering your transfer…'}
                <span className="ml-2 text-xs text-gray-400">{new Date(burn.at).toLocaleString()}</span>
              </span>
              <span className="flex shrink-0 items-center gap-3">
                {chain && <TxLink href={chain.explorerTxUrl(burn.burnTxHash)}>burn tx</TxLink>}
                {burn.error && (
                  <button
                    type="button"
                    className="text-xs text-gray-400 underline hover:text-color4"
                    onClick={() => dismiss(burn.burnTxHash)}
                  >
                    dismiss
                  </button>
                )}
              </span>
            </li>
          );
        })}

        {(transfers ?? []).map((transfer) => {
          const chain = sourceChainOf(transfer.sourceChain);
          const checking = retry.isPending && retry.variables === transfer.id;
          return (
            <li key={transfer.id} className="flex items-center justify-between gap-3 py-2 text-sm">
              <span className="min-w-0 text-gray-600">
                {statusLabel(transfer)}
                <span className="ml-2 text-xs text-gray-400">
                  {chain?.label ?? transfer.sourceChain} · {new Date(transfer.createdAt).toLocaleString()}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-3">
                <span
                  className={`font-semibold tabular-nums ${transfer.status === 'minted' ? 'text-color4' : 'text-gray-400'}`}
                >
                  {transfer.status === 'minted' ? '+' : ''}
                  {transfer.amountUsdc} USDC
                </span>
                {chain && <TxLink href={chain.explorerTxUrl(transfer.burnTxHash)}>burn</TxLink>}
                {transfer.mintTxHash && (
                  <TxLink href={explorerTxUrl(CCTP_NETWORK, transfer.mintTxHash)}>receipt</TxLink>
                )}
                {CAN_CHECK.has(transfer.status) && (
                  <button
                    type="button"
                    aria-label="Check this transfer now"
                    title="Check now"
                    disabled={retry.isPending}
                    className="text-gray-400 transition-colors hover:text-color4 disabled:opacity-50"
                    onClick={() => retry.mutateAsync(transfer.id).catch((err) => notify.error(err))}
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} />
                  </button>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
};

const BridgeForm = ({ chain }: { chain: CctpSourceChain }) => {
  const { open: openAppKit } = useAppKit();
  const bridge = useCctpBridge(chain);
  const recipient = useCctpRecipient();
  const trustline = useOpenUsdcTrustline();
  const [amount, setAmount] = useState('');

  const readiness = recipient.data;
  const parsed = parseUsdcAmount(amount);
  const balance = bridge.balance;

  const belowMinimum = parsed !== null && parsed < CCTP_MIN_AMOUNT;
  const aboveBalance = parsed !== null && balance !== undefined && parsed > balance;
  const amountOk = parsed !== null && !belowMinimum && !aboveBalance;
  const needsApproval = amountOk && (bridge.allowance === undefined || bridge.allowance < parsed);
  const busy = bridge.approve.isPending || bridge.burn.isPending;
  const canAct = amountOk && !!readiness?.ready && bridge.isEvmConnected && bridge.isChainAvailable && !busy;

  const handleApprove = () => {
    if (parsed === null) return;
    bridge.approve
      .mutateAsync(parsed)
      .then(() => notify.success('USDC approved — you can now bridge'))
      .catch((err) => notify.error(err));
  };

  const handleBurn = () => {
    if (parsed === null) return;
    bridge.burn
      .mutateAsync(parsed)
      .then(() => {
        setAmount('');
        notify.success(
          'Transfer started',
          `Your USDC will arrive on Stellar in ${chain.attestationEta}. You can close this page.`,
        );
      })
      .catch((err) => notify.error(err));
  };

  return (
    <div className="divide-y divide-gray-100">
      <Step done={!!readiness?.ready} title="Stellar account ready to receive USDC">
        {bridge.recipient && (
          <p className="text-xs text-gray-500">
            Destination: <span className="font-mono">{short(bridge.recipient)}</span> — your connected Stellar wallet
          </p>
        )}
        {recipient.isLoading && <Loader2 className="mt-1 h-4 w-4 animate-spin text-gray-400" />}
        {recipient.isError && (
          <p className="mt-1 text-xs text-red-600">Your Stellar account could not be checked. Retrying…</p>
        )}
        {readiness && !readiness.exists && (
          <p className="mt-1 text-xs text-gray-500">
            This Stellar account is not active yet: it needs a small XLM balance before it can hold USDC.
          </p>
        )}
        {readiness?.exists && !readiness.hasTrustline && (
          <>
            <p className="mt-1 text-xs text-gray-500">
              Your account must accept USDC before any is sent to it. One signature, no fee for you.
            </p>
            <Button
              size="sm"
              variant="outline"
              className="mt-2"
              disabled={trustline.isPending}
              onClick={() =>
                trustline
                  .mutateAsync()
                  .then(() => notify.success('USDC enabled on your Stellar account'))
                  .catch((err) => notify.error(err))
              }
            >
              <ShieldCheck className="mr-1.5 h-4 w-4" />
              {trustline.isPending ? 'Enabling…' : 'Enable USDC'}
            </Button>
          </>
        )}
      </Step>

      <Step done={bridge.isEvmConnected} title={`${chain.label} wallet`}>
        {bridge.isEvmConnected && bridge.evmAddress ? (
          <p className="text-xs text-gray-500">
            <span className="font-mono">{short(bridge.evmAddress)}</span>
            {balance !== undefined && (
              <>
                {' '}
                · <span className="tabular-nums">{formatUnits(balance, CCTP_USDC_DECIMALS)}</span> USDC on {chain.label}
              </>
            )}
          </p>
        ) : (
          <Button size="sm" variant="outline" className="mt-2" onClick={() => openAppKit({ view: 'Connect' })}>
            <Wallet className="mr-1.5 h-4 w-4" />
            Connect an EVM wallet
          </Button>
        )}
        {bridge.isEvmConnected && !bridge.isChainAvailable && (
          <p className="mt-1 text-xs text-gray-500">{chain.label} is not available in this app&apos;s wallet setup.</p>
        )}
      </Step>

      <Step done={false} title={`Send USDC from ${chain.label} to Stellar`}>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Input
            inputMode="decimal"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
            placeholder="USDC amount"
            aria-label="USDC amount"
            className="h-9 max-w-[10rem]"
            disabled={busy}
          />
          {balance !== undefined && balance > 0n && (
            <button
              type="button"
              className="text-xs text-gray-400 underline hover:text-color4"
              onClick={() => setAmount(formatUnits(balance, CCTP_USDC_DECIMALS))}
            >
              max
            </button>
          )}
          {needsApproval ? (
            <Button size="sm" disabled={!canAct} onClick={handleApprove}>
              {bridge.approve.isPending ? 'Approving…' : '1. Approve USDC'}
            </Button>
          ) : (
            <Button size="sm" disabled={!canAct} onClick={handleBurn}>
              <ArrowLeftRight className="mr-1.5 h-4 w-4" />
              {bridge.burn.isPending ? 'Sending…' : 'Bridge to Stellar'}
            </Button>
          )}
        </div>

        {belowMinimum && (
          <p className="mt-1 text-xs text-red-600">
            The minimum is {formatUnits(CCTP_MIN_AMOUNT, CCTP_USDC_DECIMALS)} USDC.
          </p>
        )}
        {aboveBalance && <p className="mt-1 text-xs text-red-600">Not enough USDC on {chain.label}.</p>}
        {amount !== '' && parsed === null && (
          <p className="mt-1 text-xs text-red-600">Enter an amount with at most 6 decimals.</p>
        )}
        {bridge.isEvmConnected && bridge.isChainAvailable && !bridge.isOnChain && (
          <p className="mt-1 text-xs text-gray-400">Your wallet will be asked to switch to {chain.label}.</p>
        )}

        <p className="mt-2 text-xs text-gray-400">
          Arrives in {chain.attestationEta}: Circle waits for {chain.label} to finalize the burn. No bridge fee, and the
          Stellar network fee is paid by Tokeshare. You receive the same amount of USDC, and you can close this page
          while you wait.
        </p>
      </Step>

      <Transfers />
    </div>
  );
};

type CctpBridgePanelProps = {
  /** On an asset page: the asset's network. The panel hides when the bridge targets another one. */
  network?: StellarNetwork;
};

const CctpBridgePanel = ({ network }: CctpBridgePanelProps) => {
  const { isConnected } = useStellarAccount();
  const [active, setActive] = useState(0);
  const chains = enabledCctpChains(CCTP_NETWORK);

  if (!CCTP_ENABLED || !isConnected || chains.length === 0) return null;
  if (network && network !== CCTP_NETWORK) return null;
  const chain = chains[Math.min(active, chains.length - 1)]!;

  return (
    <div className="rounded-2xl bg-white p-6 shadow-sm ring-1 ring-black/5">
      <div className="flex items-center gap-2">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-color1 text-color4">
          <ArrowLeftRight className="h-4 w-4" />
        </span>
        <div>
          <h2 className="font-titleSemibold text-lg text-color4">Bring USDC from {chain.label}</h2>
          <p className="text-xs text-gray-500">via Circle CCTP · USDC arrives on your Stellar wallet</p>
        </div>
      </div>

      {chains.length > 1 && (
        <div className="mt-4 flex gap-2">
          {chains.map((option, index) => (
            <button
              key={option.key}
              type="button"
              onClick={() => setActive(index)}
              className={`rounded-full px-3 py-1 text-xs ${
                index === active ? 'bg-color4 text-white' : 'bg-color1 text-gray-600'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}

      <div className="mt-2">
        <BridgeForm key={chain.key} chain={chain} />
      </div>
    </div>
  );
};

export default CctpBridgePanel;
