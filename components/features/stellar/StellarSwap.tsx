'use client';

// Swap-style trade widget for a Stellar RWA asset, mirroring the EVM Swap UI: two
// stacked fields (YOU SEND / YOU RECEIVE) with a circular switch button between
// them. The switch flips direction:
//   buy  — send USDC, receive shares
//   sell — send shares, receive USDC
//
// A trade can execute on the Tokeshare sale contract (fixed price; buyback with
// a fee and a limited float) or on a liquidity pool (Soroswap, Aquarius). Every
// venue is quoted for the amount entered, the best one is preselected, and the
// trader can pick another. An asset without pools keeps the sale only.

import { useState } from 'react';
import Image from 'next/image';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { type StellarAsset, isAssetConfigured } from '@/config/stellar-assets';
import { getNetworkProfile } from '@/config/stellar';
import { useStellarAccount } from '@/context/StellarContext';
import {
  useAddPaymentTrustline,
  useAssetBalance,
  useBuyAsset,
  useBuybackInfo,
  useClassicBalances,
  useIsAllowed,
  usePaymentTrustline,
  useSaleInfo,
  useSellAsset,
} from '@/hooks/useStellarAsset';
import { useDebouncedValue, usePoolReserves, usePoolSwap, useSwapQuotes } from '@/hooks/useStellarSwap';
import { explorerTxUrl, stroopsToUnits, unitsToStroops } from '@/lib/stellar';
import { toReadableStellarError, toReadableSwapError } from '@/lib/stellar-errors';
import {
  DEFAULT_SLIPPAGE_BPS,
  SLIPPAGE_CHOICES_BPS,
  bestQuote,
  effectiveSharePrice,
  minimumReceived,
  poolSharePrice,
  type SwapVenueId,
  type VenueQuote,
} from '@/lib/stellar-swap/quote';
import StellarConnectButton from '@/components/features/stellar/StellarConnectButton';

const CONTACT_HREF = 'mailto:contact@tokeshare.co';
const num = (v?: string) => parseFloat(v ?? '0') || 0;
const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 4 });
/** Base units as a display number. */
const units = (stroops: bigint) => fmt(num(stroopsToUnits(stroops)));
const percent = (bps: number) => `${(bps / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`;

/** How long typing must pause before venues are quoted. */
const QUOTE_DEBOUNCE_MS = 400;
/** Price impact shown as a warning, and the level the trader must confirm, in basis points. */
const IMPACT_WARNING_BPS = 300;
const IMPACT_CONFIRM_BPS = 1_500;

const isPool = (quote?: VenueQuote) => quote !== undefined && quote.venue !== 'sale';

function venueNote(quote: VenueQuote, isSell: boolean): string {
  if (quote.venue !== 'sale') return `Liquidity pool · ${percent(quote.feeBps)} fee`;
  if (!isSell) return 'Primary sale · no fee';
  return `Buyback · ${percent(quote.feeBps)} fee`;
}

const Row = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="flex items-center justify-between gap-3">
    <span className="font-medium text-gray-500">{label}</span>
    <span className="text-right font-semibold tabular-nums text-color4">{children}</span>
  </div>
);

function Field({
  label,
  value,
  onChange,
  symbol,
  balance,
  max,
  readOnly,
  loading,
}: {
  label: string;
  value: string;
  onChange?: (v: string) => void;
  symbol: string;
  balance?: string;
  /** When set (>0) and editable, shows a MAX button that fills this amount. */
  max?: string;
  readOnly?: boolean;
  loading?: boolean;
}) {
  const showMax = !readOnly && max != null && num(max) > 0;
  return (
    <div className="rounded-2xl bg-color1 p-4 ring-1 ring-inset ring-black/5">
      <div className="flex items-center justify-between gap-2">
        <label className="text-[11px] font-semibold uppercase tracking-wider text-gray-400">{label}</label>
        <div className="flex items-center gap-2">
          {showMax && (
            <button
              type="button"
              onClick={() => onChange?.(max!)}
              className="rounded-lg bg-color4 px-2.5 py-1 text-[11px] font-semibold tracking-wide text-white transition-all hover:bg-color2 active:scale-95"
            >
              MAX
            </button>
          )}
          {balance != null && <span className="text-xs text-gray-500">Balance: {fmt(num(balance))}</span>}
        </div>
      </div>
      <div className="mt-1 flex items-center justify-between gap-3">
        {readOnly ? (
          <p className="min-w-0 flex-1 truncate text-2xl font-titleSemibold text-color4">
            {loading ? <Loader2 className="h-5 w-5 animate-spin text-gray-400" /> : fmt(num(value))}
          </p>
        ) : (
          <input
            type="text"
            inputMode="decimal"
            value={value}
            onChange={(e) => {
              const v = e.target.value;
              if (v === '' || /^\d*\.?\d*$/.test(v)) onChange?.(v);
            }}
            placeholder="0"
            className="min-w-0 flex-1 bg-transparent text-2xl font-titleSemibold text-color4 outline-none"
          />
        )}
        <span className="shrink-0 rounded-full bg-white px-3 py-2 text-sm font-semibold text-color4 ring-1 ring-inset ring-black/5">
          {symbol}
        </span>
      </div>
    </div>
  );
}

export default function StellarSwap({ asset }: { asset: StellarAsset }) {
  const PAY = getNetworkProfile(asset.network).pay.code;
  const { isConnected } = useStellarAccount();

  const [isSell, setIsSell] = useState(false);
  const [input, setInput] = useState('');
  /** Venue picked by hand; null follows the best quote. */
  const [pickedVenue, setPickedVenue] = useState<SwapVenueId | null>(null);
  const [slippageBps, setSlippageBps] = useState<number>(DEFAULT_SLIPPAGE_BPS);
  const [impactConfirmed, setImpactConfirmed] = useState(false);
  /** Venue and direction of the last trade sent, to show its result. */
  const [submitted, setSubmitted] = useState<{ venue: SwapVenueId; isSell: boolean } | null>(null);

  const side = isSell ? 'sell' : 'buy';
  const settledInput = useDebouncedValue(input, QUOTE_DEBOUNCE_MS);
  const isTyping = input !== settledInput;
  const amountIn = unitsToStroops(settledInput || '0');

  const { data: saleInfo, isLoading: isSaleLoading } = useSaleInfo(asset);
  const { data: holdings } = useAssetBalance(asset);
  const { data: balances } = useClassicBalances(asset);
  const { data: hasTrustline } = usePaymentTrustline(asset);
  const { data: buyback } = useBuybackInfo(asset);
  const { data: allowed } = useIsAllowed(asset);
  const { data: pools } = usePoolReserves(asset);
  const { data: quotes, isFetching: isQuoting } = useSwapQuotes(asset, side, amountIn);
  const addTrustline = useAddPaymentTrustline(asset);
  const buy = useBuyAsset(asset);
  const sell = useSellAsset(asset);
  const poolSwap = usePoolSwap(asset);

  const configured = isAssetConfigured(asset);
  const hasPools = (pools?.length ?? 0) > 0 || (quotes?.length ?? 0) > 1;
  const salePriceUnits = saleInfo ? num(saleInfo.priceUnits) : (asset.priceHintUsdc ?? 0);
  const saleAvailable = saleInfo ? num(saleInfo.availableUnits) : 0;
  const buybackAvailable = buyback ? num(buyback.availableUnits) : 0;
  const heldStroops = holdings?.stroops ?? 0n;
  const usdcStroops = unitsToStroops(balances?.usdc ?? '0');

  // ---- venue selection ----
  const best = quotes ? bestQuote(quotes) : undefined;
  const picked = quotes?.find((quote) => quote.venue === pickedVenue && quote.amountOut !== null);
  const selected = picked ?? best;
  const amountOut = selected?.amountOut ?? 0n;
  const minOut = isPool(selected) ? minimumReceived(amountOut, slippageBps) : amountOut;
  const impactBps = selected?.priceImpactBps ?? 0;
  const tradePrice = amountIn > 0n && amountOut > 0n ? effectiveSharePrice(side, amountIn, amountOut) : null;

  const sendSymbol = isSell ? asset.symbol : PAY;
  const receiveSymbol = isSell ? PAY : asset.symbol;
  const sendBalance = isSell ? holdings?.units : balances?.usdc;
  const receiveBalance = isSell ? balances?.usdc : holdings?.units;
  const outputValue = amountOut > 0n ? stroopsToUnits(amountOut) : '0';

  // MAX = what you can actually send: all USDC to buy; all shares to sell when a
  // pool can absorb them, otherwise what the buyback float covers.
  const maxSend = isSell
    ? hasPools
      ? num(holdings?.units)
      : Math.min(num(holdings?.units), buybackAvailable)
    : num(balances?.usdc);
  const maxSendStr = maxSend > 0 ? String(maxSend) : undefined;

  const resetTrade = () => {
    setPickedVenue(null);
    setImpactConfirmed(false);
  };
  const handleInput = (value: string) => {
    setInput(value);
    resetTrade();
  };
  const handleSwitch = () => {
    setInput(amountOut > 0n ? stroopsToUnits(amountOut) : '');
    setIsSell((s) => !s);
    resetTrade();
  };

  // ---- gating ----
  const hasAmount = amountIn > 0n;
  const needsTrustline = isConnected && hasTrustline === false;
  // The sale allowlists a buyer on their first purchase; a pool only delivers
  // shares to an address that is already allowlisted, and nobody removed from
  // the allowlist can send shares anywhere.
  const notAllowed = isConnected && allowed === false && (isSell || isPool(selected));
  const insufficientBalance = isConnected && hasAmount && amountIn > (isSell ? heldStroops : usdcStroops);
  const needsImpactConfirmation = isPool(selected) && impactBps >= IMPACT_CONFIRM_BPS && !impactConfirmed;
  const noVenue = hasAmount && !isTyping && !isQuoting && quotes !== undefined && !selected;
  const isLoadingQuote = hasAmount ? isTyping || (isQuoting && !selected) : isTyping && num(input) > 0;

  const isPending = buy.isPending || sell.isPending || poolSwap.isPending;
  const isInvalid =
    !hasAmount ||
    isTyping ||
    !selected ||
    needsTrustline ||
    notAllowed ||
    insufficientBalance ||
    needsImpactConfirmation;

  const label = isPending
    ? 'Processing…'
    : !hasAmount && !isTyping
      ? 'Enter an amount'
      : needsTrustline
        ? `Enable ${PAY} first`
        : isLoadingQuote
          ? 'Fetching price…'
          : noVenue
            ? 'No venue can take this trade'
            : notAllowed
              ? 'Address not authorized'
              : insufficientBalance
                ? isSell
                  ? 'More than you hold'
                  : `Not enough ${PAY}`
                : needsImpactConfirmation
                  ? 'Confirm the price impact'
                  : `${isSell ? 'Sell' : 'Buy'} ${asset.symbol}${isPool(selected) ? ` on ${selected!.label}` : ''}`;

  const handleAction = () => {
    if (isInvalid || !selected || selected.amountOut === null) return;
    setSubmitted({ venue: selected.venue, isSell });
    if (selected.venue !== 'sale') {
      poolSwap.mutate({ venue: selected.venue, side, amountIn, expectedOut: selected.amountOut, slippageBps });
    } else if (isSell) {
      sell.mutate(stroopsToUnits(amountIn));
    } else {
      buy.mutate(stroopsToUnits(selected.amountOut));
    }
  };

  const active = submitted === null ? null : submitted.venue !== 'sale' ? poolSwap : submitted.isSell ? sell : buy;
  const activeError = active?.isError
    ? submitted?.venue !== 'sale'
      ? toReadableSwapError(active.error, asset.tokenId)
      : toReadableStellarError(active.error)
    : null;

  return (
    <section className="mx-auto w-full max-w-md overflow-hidden rounded-3xl bg-white ring-1 ring-black/5 shadow-[0_24px_60px_-24px_rgba(20,20,45,0.28)] sm:max-w-lg">
      <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-4 pb-3 pt-4 sm:px-6 sm:pt-5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-base font-titleSemibold text-color4 sm:text-lg">Swap {asset.name}</span>
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-color2" />
        </div>
        <span className="shrink-0 text-[11px] font-medium tracking-wide text-gray-400 sm:text-xs">
          Instant · On-chain
        </span>
      </div>

      <div className="p-4 sm:p-6">
        {!configured && (
          <div className="mb-4 rounded-xl border border-amber-400 bg-amber-50 p-4 text-sm text-amber-800">
            This asset is not on-chain yet.
          </div>
        )}

        {/* Swap fields with the centered switch */}
        <div className="relative flex flex-col gap-4">
          <Field
            label="You send"
            value={input}
            onChange={handleInput}
            symbol={sendSymbol}
            balance={isConnected ? sendBalance : undefined}
            max={isConnected ? maxSendStr : undefined}
          />

          <div className="absolute left-1/2 top-1/2 z-10 -translate-x-1/2 -translate-y-1/2">
            <button
              type="button"
              onClick={handleSwitch}
              aria-label="Switch direction"
              className="flex h-14 w-14 items-center justify-center rounded-full bg-white shadow-md ring-1 ring-black/10 transition-transform duration-300 hover:rotate-180 hover:scale-110 active:scale-95"
            >
              <span className="relative h-7 w-7">
                <Image src="/images/switch.png" alt="Switch" fill sizes="28px" className="object-contain" />
              </span>
            </button>
          </div>

          <Field
            label="You receive"
            value={outputValue}
            symbol={receiveSymbol}
            balance={isConnected ? receiveBalance : undefined}
            readOnly
            loading={isLoadingQuote}
          />
        </div>

        {/* Venues: one quote each, best preselected */}
        {hasPools && hasAmount && quotes && quotes.length > 1 && (
          <fieldset className="mt-4">
            <legend className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-gray-400">
              Where to trade
            </legend>
            <div className="space-y-2">
              {quotes.map((quote) => {
                const isSelected = selected?.venue === quote.venue;
                const isAvailable = quote.amountOut !== null;
                return (
                  <label
                    key={quote.venue}
                    className={`flex items-center justify-between gap-3 rounded-2xl px-3.5 py-2.5 text-sm ring-1 ring-inset transition-colors ${
                      isSelected ? 'bg-white ring-2 ring-color2' : 'bg-color1 ring-black/5'
                    } ${isAvailable ? 'cursor-pointer hover:bg-white' : 'cursor-not-allowed opacity-60'}`}
                  >
                    <span className="flex min-w-0 items-center gap-3">
                      <input
                        type="radio"
                        name={`venue-${asset.slug}`}
                        className="h-4 w-4 shrink-0 accent-color2"
                        checked={isSelected}
                        disabled={!isAvailable}
                        onChange={() => {
                          setPickedVenue(quote.venue);
                          setImpactConfirmed(false);
                        }}
                      />
                      <span className="min-w-0">
                        <span className="flex items-center gap-2 font-semibold text-color4">
                          {quote.label}
                          {best?.venue === quote.venue && (
                            <span className="rounded-full bg-color2 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white">
                              Best
                            </span>
                          )}
                        </span>
                        <span className="block text-xs text-gray-500">{venueNote(quote, isSell)}</span>
                      </span>
                    </span>
                    <span className="shrink-0 text-right">
                      {quote.amountOut !== null ? (
                        <span className="font-semibold tabular-nums text-color4">
                          {units(quote.amountOut)} {receiveSymbol}
                        </span>
                      ) : (
                        <span className="block max-w-[11rem] text-xs text-gray-500">{quote.unavailable}</span>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        )}

        {/* Enable USDC (fresh wallet): needed to pay with it and to be paid in it */}
        {needsTrustline && (
          <div className="mt-4 space-y-2 rounded-xl border border-blue-300 bg-blue-50 p-4 text-sm text-blue-900">
            <p>
              Your wallet doesn&apos;t trust {PAY} yet. Enable it once to send and receive {PAY}.
            </p>
            <button
              type="button"
              onClick={() => addTrustline.mutate()}
              disabled={addTrustline.isPending}
              className="rounded-lg bg-color4 px-3 py-1.5 text-white disabled:opacity-50"
            >
              {addTrustline.isPending ? 'Enabling…' : `Enable ${PAY}`}
            </button>
          </div>
        )}

        {/* Info panel */}
        <div className="mt-4 space-y-2.5 rounded-2xl bg-color1 px-3.5 py-3 text-sm ring-1 ring-inset ring-black/5">
          <Row label="Price">
            {tradePrice !== null
              ? `1 ${asset.symbol} = ${units(tradePrice)} ${PAY}`
              : isSaleLoading
                ? '…'
                : `1 ${asset.symbol} = ${saleInfo ? saleInfo.priceUnits : salePriceUnits} ${PAY}`}
          </Row>
          {selected && (
            <Row label={selected.venue === 'sale' && isSell ? 'Buyback fee' : 'Fee'}>{percent(selected.feeBps)}</Row>
          )}
          {isPool(selected) && (
            <>
              <Row label="Price impact">
                <span
                  className={
                    impactBps >= IMPACT_CONFIRM_BPS
                      ? 'text-red-600'
                      : impactBps >= IMPACT_WARNING_BPS
                        ? 'text-amber-600'
                        : undefined
                  }
                >
                  {percent(impactBps)}
                </span>
              </Row>
              <Row label="Minimum received">
                {units(minOut)} {receiveSymbol}
              </Row>
              <div className="flex items-center justify-between gap-3">
                <span className="font-medium text-gray-500">Slippage tolerance</span>
                <span className="flex gap-1">
                  {SLIPPAGE_CHOICES_BPS.map((choice) => (
                    <button
                      key={choice}
                      type="button"
                      onClick={() => setSlippageBps(choice)}
                      aria-pressed={slippageBps === choice}
                      className={`rounded-lg px-2 py-1 text-xs font-semibold tabular-nums transition-colors ${
                        slippageBps === choice
                          ? 'bg-color4 text-white'
                          : 'bg-white text-color4 ring-1 ring-inset ring-black/10 hover:bg-gray-50'
                      }`}
                    >
                      {percent(choice)}
                    </button>
                  ))}
                </span>
              </div>
            </>
          )}
          {!isPool(selected) &&
            (isSell ? (
              <Row label="Buyback capacity">{buyback ? `${fmt(buybackAvailable)} ${asset.symbol}` : '—'}</Row>
            ) : (
              <Row label="Available">
                {isSaleLoading ? '…' : saleInfo ? `${fmt(saleAvailable)} ${asset.symbol}` : '—'}
              </Row>
            ))}
        </div>

        {/* Market: what each pool holds, and the price that follows from it */}
        {pools && pools.length > 0 && (
          <div className="mt-3 space-y-1.5 px-1 text-xs text-gray-500">
            {pools.map((pool) => {
              const price = poolSharePrice(pool.reserves);
              return (
                <div key={pool.venue} className="flex items-center justify-between gap-3">
                  <span>
                    {pool.label} pool · {units(pool.reserves.shares)} {asset.symbol} + {units(pool.reserves.pay)} {PAY}
                  </span>
                  <span className="shrink-0 tabular-nums">{price !== null ? `${units(price)} ${PAY}` : '—'}</span>
                </div>
              );
            })}
          </div>
        )}

        {/* A large trade against a small pool: say what it costs before it is signed */}
        {isPool(selected) && impactBps >= IMPACT_WARNING_BPS && (
          <div
            className={`mt-3 rounded-xl border p-4 text-sm ${
              impactBps >= IMPACT_CONFIRM_BPS
                ? 'border-red-400 bg-red-50 text-red-800'
                : 'border-amber-400 bg-amber-50 text-amber-800'
            }`}
          >
            <p className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                This trade is large for the {selected!.label} pool: you get a price {percent(impactBps)} worse than the
                pool&apos;s current price. A smaller amount gets a better price.
              </span>
            </p>
            {impactBps >= IMPACT_CONFIRM_BPS && (
              <label className="mt-3 flex cursor-pointer items-center gap-2 font-semibold">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-red-600"
                  checked={impactConfirmed}
                  onChange={(e) => setImpactConfirmed(e.target.checked)}
                />
                I understand and want to trade at this price
              </label>
            )}
          </div>
        )}

        {/* Not allowlisted: say what to do about it */}
        {notAllowed && hasAmount && (
          <p className="mt-3 text-sm text-amber-700">
            {isSell
              ? 'This address is no longer authorized to transfer this asset.'
              : `A pool can only deliver ${asset.symbol} to an authorized address. Your first purchase on the Tokeshare sale authorizes yours.`}{' '}
            <a href={CONTACT_HREF} className="font-semibold underline">
              Contact us
            </a>{' '}
            if you need help.
          </p>
        )}

        {/* Nothing can take the trade: the venue list says why when there are pools */}
        {noVenue && (
          <p className="mt-3 text-sm text-amber-700">
            {quotes?.length === 1 && quotes[0].unavailable ? `${quotes[0].unavailable}. ` : ''}
            <a href={CONTACT_HREF} className="font-semibold underline">
              Contact us
            </a>{' '}
            to arrange this trade.
          </p>
        )}

        {/* Action */}
        <div className="mt-4">
          {isConnected ? (
            <button
              type="button"
              onClick={handleAction}
              disabled={!configured || isInvalid || isPending}
              className="flex w-full items-center justify-center gap-2 rounded-2xl bg-color4 py-3.5 font-titleSemibold tracking-wide text-white shadow-md transition-all hover:bg-color2 hover:shadow-lg disabled:cursor-not-allowed disabled:bg-gray-200 disabled:text-gray-400 disabled:shadow-none"
            >
              {isPending && <Loader2 className="h-4 w-4 animate-spin" />}
              {label}
            </button>
          ) : (
            <StellarConnectButton
              label="Connect to trade"
              className="flex w-full items-center justify-center gap-2 rounded-2xl bg-color4 py-3.5 font-titleSemibold text-white shadow-md transition-all hover:bg-color2"
            />
          )}
        </div>

        {activeError && (
          <div className="mt-3 rounded-xl border border-red-400 bg-red-50 p-4 text-sm text-red-800">
            <p className="font-semibold">{submitted?.isSell ? 'Sale' : 'Purchase'} failed</p>
            <p className="break-words">{activeError}</p>
          </div>
        )}

        {active?.isSuccess && active.data && (
          <div className="mt-3 rounded-xl border border-green-500 bg-green-50 p-4 text-sm text-green-800">
            <p className="font-semibold">{submitted?.isSell ? 'Sale' : 'Purchase'} confirmed</p>
            <a
              href={explorerTxUrl(asset.network, active.data)}
              target="_blank"
              rel="noopener noreferrer"
              className="break-all underline"
            >
              View transaction on Stellar Expert
            </a>
          </div>
        )}
      </div>
    </section>
  );
}
