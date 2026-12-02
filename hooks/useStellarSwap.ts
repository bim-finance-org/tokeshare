'use client';

// React Query hooks of the secondary market: one quote per venue for a trade,
// the reserves of the pools, and the swap on a pool.
//
// A pool swap is built and signed in the browser, then sent to the platform's
// relay, which pays its network fee (app/api/stellar/swap/submit). Trades on
// the primary sale keep their own hooks in useStellarAsset.

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getNetworkProfile } from '@/config/stellar';
import { isAssetConfigured, type StellarAsset, type StellarVenueType } from '@/config/stellar-assets';
import { useStellarAccount } from '@/context/StellarContext';
import { buildSwapXdr, getPoolReserves, getSwapQuotes, liveVenues } from '@/lib/stellar-swap';
import { minimumReceived, type SwapSide } from '@/lib/stellar-swap/quote';

/** The value, once it has stopped changing for `delayMs`. */
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

/** One quote per venue for selling exactly `amountIn` (USDC when buying, shares when selling). */
export function useSwapQuotes(asset: StellarAsset, side: SwapSide, amountIn: bigint) {
  return useQuery({
    queryKey: ['stellar-swap-quotes', asset.slug, side, amountIn.toString()],
    enabled: isAssetConfigured(asset) && amountIn > 0n,
    staleTime: 10_000,
    // Pool prices move with every trade: keep the displayed quote fresh.
    refetchInterval: 20_000,
    queryFn: () => getSwapQuotes(asset, side, amountIn),
  });
}

/** Reserves of the asset's pools, for the market price shown next to the sale price. */
export function usePoolReserves(asset: StellarAsset) {
  return useQuery({
    queryKey: ['stellar-pool-reserves', asset.slug],
    enabled: isAssetConfigured(asset) && liveVenues(asset).length > 0,
    staleTime: 30_000,
    queryFn: () => getPoolReserves(asset),
  });
}

export interface PoolSwapRequest {
  venue: StellarVenueType;
  side: SwapSide;
  /** Exact amount sold, in base units. */
  amountIn: bigint;
  /** Output of the quote the trader saw. */
  expectedOut: bigint;
  /** Accepted shortfall on that output, in basis points. */
  slippageBps: number;
}

/** Swaps on a pool. The transaction reverts if the output falls below the tolerance. */
export function usePoolSwap(asset: StellarAsset) {
  const { address, signTransaction } = useStellarAccount();
  const queryClient = useQueryClient();
  const profile = getNetworkProfile(asset.network);

  return useMutation({
    mutationFn: async (request: PoolSwapRequest): Promise<string> => {
      if (!address) throw new Error('Wallet not connected');
      const xdr = await buildSwapXdr(asset, request.venue, {
        side: request.side,
        user: address,
        amountIn: request.amountIn,
        minOut: minimumReceived(request.expectedOut, request.slippageBps),
      });
      const signedXdr = await signTransaction(xdr, profile.networkPassphrase);
      const response = await fetch('/api/stellar/swap/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ network: asset.network, signedXdr }),
      });
      const payload = (await response.json().catch(() => ({}))) as { hash?: string; error?: string };
      if (!response.ok || !payload.hash) throw new Error(payload.error || 'The swap could not be submitted');
      return payload.hash;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['stellar-swap-quotes', asset.slug] });
      queryClient.invalidateQueries({ queryKey: ['stellar-pool-reserves', asset.slug] });
      queryClient.invalidateQueries({ queryKey: ['stellar-asset-balance', asset.slug] });
      queryClient.invalidateQueries({ queryKey: ['stellar-classic-balances', asset.network] });
    },
  });
}
