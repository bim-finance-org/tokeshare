import { describe, expect, it } from 'vitest';
import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import { getNetworkProfile } from '@/config/stellar';
import { getStellarAsset } from '@/config/stellar-assets';
import { swapOperation } from './index';
import { MAX_SPONSORED_SWAP_FEE, isSponsorableSwap } from './sponsor';
import { sortTokenIds } from './tokens';

// The relay pays the fees of whatever this predicate accepts, so every way a
// transaction can differ from "a swap on our pool, for its own signer" is
// pinned down here.

const tfw = getStellarAsset('tfw001')!;
const profile = getNetworkProfile('mainnet');
const soroswap = tfw.venues!.find((v) => v.type === 'soroswap')!;
const aquarius = tfw.venues!.find((v) => v.type === 'aquarius')!;
const trader = Keypair.random().publicKey();
const other = Keypair.random().publicKey();
const foreignToken = StrKey.encodeContract(Buffer.alloc(32, 7));
const PAY = profile.pay.sacId;

const addr = (id: string) => new Address(id).toScVal();
const vec = (ids: string[]) => xdr.ScVal.scvVec(ids.map(addr));
const i128 = (v: bigint) => nativeToScVal(v, { type: 'i128' });
const u128 = (v: bigint) => nativeToScVal(v, { type: 'u128' });

/** Builds a transaction and parses it back from XDR, as the relay receives it. */
function tx(operations: xdr.Operation[], options: { fee?: string; source?: string } = {}): Transaction {
  const builder = new TransactionBuilder(new Account(options.source ?? trader, '1'), {
    fee: options.fee ?? '100000',
    networkPassphrase: profile.networkPassphrase,
  });
  operations.forEach((op) => builder.addOperation(op));
  const built = builder.setTimeout(180).build();
  return TransactionBuilder.fromXDR(built.toXDR(), profile.networkPassphrase) as Transaction;
}

const swap = (venue: 'soroswap' | 'aquarius', side: 'buy' | 'sell', user = trader) =>
  swapOperation(tfw, venue, { side, user, amountIn: 5_000_000n, minOut: 90_000n });

const soroswapCall = (path: string[], to = trader) =>
  new Contract(soroswap.routerAddress).call(
    'swap_exact_tokens_for_tokens',
    i128(5_000_000n),
    i128(1n),
    vec(path),
    addr(to),
    nativeToScVal(9_999_999_999n, { type: 'u64' }),
  );

const aquariusCall = (overrides: { tokens?: string[]; tokenIn?: string; tokenOut?: string; index?: Buffer }) =>
  new Contract(aquarius.routerAddress).call(
    'swap',
    addr(trader),
    vec(overrides.tokens ?? sortTokenIds(PAY, tfw.tokenId)),
    addr(overrides.tokenIn ?? PAY),
    addr(overrides.tokenOut ?? tfw.tokenId),
    xdr.ScVal.scvBytes(overrides.index ?? Buffer.from(aquarius.poolIndex!, 'hex')),
    u128(5_000_000n),
    u128(1n),
  );

describe('isSponsorableSwap', () => {
  it('accepts a swap on each pool, in each direction', () => {
    for (const venue of ['soroswap', 'aquarius'] as const) {
      for (const side of ['buy', 'sell'] as const) {
        expect(isSponsorableSwap(tx([swap(venue, side)]), 'mainnet'), `${venue} ${side}`).toBe(true);
      }
    }
  });

  it('refuses the same swap on a network where the asset does not exist', () => {
    expect(isSponsorableSwap(tx([swap('soroswap', 'buy')]), 'testnet')).toBe(false);
  });

  it('refuses a swap whose proceeds go to another account', () => {
    expect(isSponsorableSwap(tx([swap('soroswap', 'buy', other)]), 'mainnet')).toBe(false);
    expect(isSponsorableSwap(tx([swap('aquarius', 'buy', other)]), 'mainnet')).toBe(false);
    expect(isSponsorableSwap(tx([soroswapCall([PAY, tfw.tokenId], other)]), 'mainnet')).toBe(false);
  });

  it('refuses a Soroswap path that is not exactly our pair', () => {
    expect(isSponsorableSwap(tx([soroswapCall([PAY, tfw.tokenId])]), 'mainnet')).toBe(true);
    expect(isSponsorableSwap(tx([soroswapCall([PAY, foreignToken])]), 'mainnet')).toBe(false);
    expect(isSponsorableSwap(tx([soroswapCall([foreignToken, PAY, tfw.tokenId])]), 'mainnet')).toBe(false);
    expect(isSponsorableSwap(tx([soroswapCall([PAY, PAY])]), 'mainnet')).toBe(false);
    expect(isSponsorableSwap(tx([soroswapCall([PAY])]), 'mainnet')).toBe(false);
  });

  it('refuses an Aquarius swap on another pool, another pair or with unsorted tokens', () => {
    expect(isSponsorableSwap(tx([aquariusCall({})]), 'mainnet')).toBe(true);
    expect(isSponsorableSwap(tx([aquariusCall({ index: Buffer.alloc(32, 1) })]), 'mainnet')).toBe(false);
    const [first, second] = sortTokenIds(PAY, tfw.tokenId);
    expect(isSponsorableSwap(tx([aquariusCall({ tokens: [second, first] })]), 'mainnet')).toBe(false);
    expect(isSponsorableSwap(tx([aquariusCall({ tokens: sortTokenIds(PAY, foreignToken) })]), 'mainnet')).toBe(false);
    expect(isSponsorableSwap(tx([aquariusCall({ tokenOut: foreignToken })]), 'mainnet')).toBe(false);
    expect(isSponsorableSwap(tx([aquariusCall({ tokenIn: PAY, tokenOut: PAY })]), 'mainnet')).toBe(false);
  });

  it('refuses any other call on the routers, and any call on another contract', () => {
    const addLiquidity = new Contract(soroswap.routerAddress).call('add_liquidity', addr(PAY), addr(tfw.tokenId));
    const saleBuy = new Contract(tfw.saleId).call('buy', addr(trader), i128(100_000n));
    const lookalike = new Contract(foreignToken).call(
      'swap_exact_tokens_for_tokens',
      i128(1n),
      i128(1n),
      vec([PAY, tfw.tokenId]),
      addr(trader),
      nativeToScVal(1n, { type: 'u64' }),
    );
    expect(isSponsorableSwap(tx([addLiquidity]), 'mainnet')).toBe(false);
    expect(isSponsorableSwap(tx([saleBuy]), 'mainnet')).toBe(false);
    expect(isSponsorableSwap(tx([lookalike]), 'mainnet')).toBe(false);
  });

  it('refuses classic operations and transactions with more than one operation', () => {
    const trust = Operation.changeTrust({ asset: new Asset(profile.pay.code, profile.pay.issuer) });
    const payment = Operation.payment({ destination: other, asset: Asset.native(), amount: '1' });
    expect(isSponsorableSwap(tx([trust]), 'mainnet')).toBe(false);
    expect(isSponsorableSwap(tx([payment]), 'mainnet')).toBe(false);
    expect(isSponsorableSwap(tx([payment, payment]), 'mainnet')).toBe(false);
  });

  it('refuses an operation whose source is not the transaction source', () => {
    const body = swap('soroswap', 'buy').body;
    if (body.type !== 'invokeHostFunction') throw new Error('expected a contract call');
    const foreignSource = Operation.invokeHostFunction({
      func: body.invokeHostFunctionOp.hostFunction,
      auth: [],
      source: other,
    });
    expect(isSponsorableSwap(tx([foreignSource]), 'mainnet')).toBe(false);
  });

  it('caps the fee the sponsor matches', () => {
    const atCap = tx([swap('soroswap', 'buy')], { fee: MAX_SPONSORED_SWAP_FEE.toString() });
    const aboveCap = tx([swap('soroswap', 'buy')], { fee: (MAX_SPONSORED_SWAP_FEE + 1n).toString() });
    expect(isSponsorableSwap(atCap, 'mainnet')).toBe(true);
    expect(isSponsorableSwap(aboveCap, 'mainnet')).toBe(false);
  });
});
