// Secondary-market trades, recognised from plain token transfers.
//
// A pool holds two tokens. Within one transaction:
//   - shares leave the pool and USDC enters it  → an investor bought;
//   - shares enter the pool and USDC leaves it  → an investor sold;
//   - both move the same way                    → liquidity was added or
//     removed: not a trade.
// Only SEP-41 `transfer` events are needed, so the rule is the same for every
// protocol, and it cannot mistake a deposit for a sale.
//
// Checked against the mainnet transactions of 2026-12-01 (pool-trades.test.ts).

export interface TransferLeg {
  from: string;
  to: string;
  amount: bigint;
}

export interface PoolTrade {
  /** From the investor's side. */
  kind: 'buy' | 'sell';
  /** The investor: who ends up with the shares, or who sent them. */
  address: string;
  shares: bigint;
  usdc: bigint;
}

/** Net amount the pool received over the legs (negative: it paid out). */
const netInto = (pool: string, legs: TransferLeg[]): bigint =>
  legs.reduce((net, leg) => net + (leg.to === pool ? leg.amount : 0n) - (leg.from === pool ? leg.amount : 0n), 0n);

/**
 * The trade one transaction made on `pool`, or null when it made none.
 *
 * @param shareLegs every transfer of the asset's token in the transaction
 * @param payLegs   every USDC transfer touching the pool in the transaction
 * @param venueAddresses the asset's pools and custodial routers: a router can
 *   stand between the pool and the investor in a multi-hop swap
 */
export function classifyPoolTrade(
  pool: string,
  shareLegs: TransferLeg[],
  payLegs: TransferLeg[],
  venueAddresses: ReadonlySet<string>,
): PoolTrade | null {
  const shares = netInto(pool, shareLegs);
  const pay = netInto(pool, payLegs);
  const bought = shares < 0n && pay > 0n;
  const sold = shares > 0n && pay < 0n;
  if (!bought && !sold) return null;

  // The investor is the other end of the share transfer; when that end is a
  // router, follow the shares one hop further.
  const isVenue = (address: string) => address === pool || venueAddresses.has(address);
  const direct = shareLegs.find((leg) => (bought ? leg.from === pool : leg.to === pool));
  let address = direct ? (bought ? direct.to : direct.from) : undefined;
  if (address && isVenue(address)) {
    const hop = shareLegs.find((leg) =>
      bought ? leg.from === address && !isVenue(leg.to) : leg.to === address && !isVenue(leg.from),
    );
    address = hop ? (bought ? hop.to : hop.from) : undefined;
  }
  if (!address) return null;

  return bought ? { kind: 'buy', address, shares: -shares, usdc: pay } : { kind: 'sell', address, shares, usdc: -pay };
}
