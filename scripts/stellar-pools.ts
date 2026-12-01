// Secondary-market pool creation (tranche 3, WS-C) — operator runbook as code.
// See docs/stellar/tranche-3-plan.md § WS-C for the order and the reasons.
//
//   npm run stellar:pools -- status                     read-only: balances, fee, quotes, pool and allowlist state
//   npm run stellar:pools -- withdraw-shares [--shares 2]   sale.withdraw_tres → operator
//   npm run stellar:pools -- claim-aqua                 open the AQUA trustline and claim AQUA sent to the operator before it existed
//   npm run stellar:pools -- buy-aqua [--xlm <budget>]  buy the Aquarius creation fee in AQUA (XLM budget first, USDC for the rest)
//   npm run stellar:pools -- soroswap-add               router.add_liquidity (creates the pair)
//   npm run stellar:pools -- aquarius-init              router.init_standard_pool (pays the AQUA fee, returns the pool address)
//   npm run stellar:pools -- allow <C…>                 token.allow_user (the new Aquarius pool)
//   npm run stellar:pools -- aquarius-deposit           router.deposit
//   npm run stellar:pools -- swap <soroswap|aquarius> <buy|sell> <amount>
//                                                       test swap by the operator: `buy` spends <amount> USDC,
//                                                       `sell` sells <amount> shares
//
// Options:
//   --yes              actually send the transaction. Without it every command only simulates and prints.
//   --operator <G…>    operator account, when no signing key is in the environment (simulation only)
//   --shares <n>       shares per pool (default 1) — `withdraw-shares` defaults to 2
//   --usdc <n>         USDC per pool (default: shares × the sale price)
//
// Environment: STELLAR_DISTRIBUTOR_ADMIN_SECRET (the operator key) is needed
// with --yes only. Mainnet only: the pools are for TFW_001.

import {
  Asset,
  BASE_FEE,
  Contract,
  Horizon,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  contract,
  rpc,
  type xdr,
} from '@stellar/stellar-sdk';
import { getNetworkProfile } from '@/config/stellar';
import { getStellarAsset } from '@/config/stellar-assets';
import { explorerTxUrl, getServer, stroopsToUnits, submitSignedXdr, unitsToStroops } from '@/lib/stellar';

const SOROSWAP_FACTORY = 'CA4HEQTL2WPEUYKYKCDOHCDNIV4QHNJ7EL4J4NQ6VADP7SYHVRYZ7AW2';
const AQUA = new Asset('AQUA', 'GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA');
/** Aquarius standard-pool fee tier, in basis points (0.30 %). */
const AQUARIUS_FEE_BPS = 30;
const INCLUSION_FEE = '100000';
/** Tolerance on DEX quotes when buying AQUA, in basis points. */
const QUOTE_SLIPPAGE_BPS = 200n;

const asset = getStellarAsset('tfw001');
if (!asset) throw new Error('tfw001 is not in the asset registry');
const profile = getNetworkProfile(asset.network);
const server = getServer(profile.rpcUrl);
const horizon = new Horizon.Server(profile.horizonUrl);
const USDC = new Asset(profile.pay.code, profile.pay.issuer);
const soroswap = asset.venues?.find((v) => v.type === 'soroswap');
const aquarius = asset.venues?.find((v) => v.type === 'aquarius');
if (!soroswap || !aquarius) throw new Error('tfw001 needs a soroswap and an aquarius venue in the registry');

// ---- arguments -------------------------------------------------------------

const argv = process.argv.slice(2);
const command = argv[0];
const flag = (name: string) => argv.includes(`--${name}`);
const option = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const SEND = flag('yes');

const signer = process.env.STELLAR_DISTRIBUTOR_ADMIN_SECRET
  ? Keypair.fromSecret(process.env.STELLAR_DISTRIBUTOR_ADMIN_SECRET)
  : null;
const operator = signer?.publicKey() ?? option('operator') ?? '';
if (!StrKey.isValidEd25519PublicKey(operator)) {
  throw new Error('No operator account: set STELLAR_DISTRIBUTOR_ADMIN_SECRET or pass --operator G…');
}
if (SEND && !signer) throw new Error('--yes needs STELLAR_DISTRIBUTOR_ADMIN_SECRET');

const fmt = (stroops: bigint) => stroopsToUnits(stroops);
/** JSON for the console: bigints as decimal strings, byte arrays as hex. */
const show = (value: unknown) =>
  JSON.stringify(value, (_, v) =>
    typeof v === 'bigint'
      ? v.toString()
      : v instanceof Uint8Array
        ? Buffer.from(v).toString('hex')
        : v && v.type === 'Buffer' && Array.isArray(v.data)
          ? Buffer.from(v.data).toString('hex')
          : v,
  );

// ---- contract calls --------------------------------------------------------

const specs = new Map<string, contract.Spec>();
async function specOf(contractId: string): Promise<contract.Spec> {
  let spec = specs.get(contractId);
  if (!spec) {
    spec = await contract.Spec.fromWasm(await server.getContractWasmByContractId(contractId));
    specs.set(contractId, spec);
  }
  return spec;
}

interface Simulated {
  tx: ReturnType<TransactionBuilder['build']>;
  sim: rpc.Api.SimulateTransactionSuccessResponse;
  value: unknown;
}

/** Builds and simulates `contractId.method(args)` with the operator as source. Sends nothing. */
async function simulate(contractId: string, method: string, args: Record<string, unknown>): Promise<Simulated> {
  const spec = await specOf(contractId);
  const scArgs: xdr.ScVal[] = spec.funcArgsToScVals(method, args);
  const account = await server.getAccount(operator);
  const tx = new TransactionBuilder(account, { fee: INCLUSION_FEE, networkPassphrase: profile.networkPassphrase })
    .addOperation(new Contract(contractId).call(method, ...scArgs))
    .setTimeout(180)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method} would fail: ${sim.error}`);
  // Functions declared as Result<T, Error> come back wrapped: a successful simulation always holds the Ok value.
  const decoded: unknown = sim.result ? spec.funcResToNative(method, sim.result.retval) : undefined;
  const value =
    decoded && typeof (decoded as { unwrap?: unknown }).unwrap === 'function'
      ? (decoded as { unwrap(): unknown }).unwrap()
      : decoded;
  return { tx, sim: sim as rpc.Api.SimulateTransactionSuccessResponse, value };
}

const read = async <T>(contractId: string, method: string, args: Record<string, unknown> = {}): Promise<T> =>
  (await simulate(contractId, method, args)).value as T;

/** Simulates the call, prints what it does, and sends it when --yes is given. */
async function execute(label: string, contractId: string, method: string, args: Record<string, unknown>) {
  const { tx, sim, value } = await simulate(contractId, method, args);
  console.log(`\n${label}`);
  console.log(`  call      ${contractId}.${method}`);
  console.log(`  arguments ${show(args)}`);
  console.log(`  result    ${show(value)}`);
  console.log(`  fee       ≈ ${fmt(BigInt(sim.minResourceFee) + BigInt(INCLUSION_FEE))} XLM`);
  if (!SEND || !signer) {
    console.log('  simulated only — add --yes to send');
    return value;
  }
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signer);
  const hash = await submitSignedXdr(profile, prepared.toXDR());
  console.log(`  sent      ${explorerTxUrl(asset!.network, hash)}`);
  return value;
}

// ---- reads -----------------------------------------------------------------

const shareBalance = (holder: string) => read<bigint>(asset!.tokenId, 'balance', { account: holder });
const isAllowed = (address: string) => read<boolean>(asset!.tokenId, 'allowed', { account: address });
const salePrice = () => read<bigint>(asset!.saleId, 'price');
const aquaFee = () => read<bigint>(aquarius!.routerAddress, 'get_standard_pool_payment_amount');

/** Tokens in the order Aquarius requires: ascending contract id. */
const sortedTokens = (): string[] =>
  [profile.pay.sacId, asset!.tokenId].sort((a, b) =>
    Buffer.compare(StrKey.decodeContract(a), StrKey.decodeContract(b)),
  );

async function aquariusPools(): Promise<Array<{ index: Buffer; address: string }>> {
  // Map<BytesN<32>, Address>, decoded by the contract interface as [index, address] pairs.
  const pools = await read<Array<[Uint8Array, string]>>(aquarius!.routerAddress, 'get_pools', {
    tokens: sortedTokens(),
  });
  return (pools ?? []).map(([index, address]) => ({ index: Buffer.from(index), address }));
}

async function soroswapPairExists(): Promise<boolean> {
  return read<boolean>(SOROSWAP_FACTORY, 'pair_exists', { token_a: asset!.tokenId, token_b: profile.pay.sacId });
}

async function classicBalances() {
  const account = await horizon.loadAccount(operator);
  const of = (wanted: Asset) =>
    account.balances.find((b) => 'asset_code' in b && b.asset_code === wanted.code && b.asset_issuer === wanted.issuer);
  const native = account.balances.find((b) => b.asset_type === 'native');
  const aqua = of(AQUA);
  const usdc = of(USDC);
  return {
    account,
    xlm: unitsToStroops(native?.balance ?? '0'),
    usdc: unitsToStroops(usdc?.balance ?? '0'),
    aqua: aqua ? unitsToStroops(aqua.balance ?? '0') : null,
    /** XLM the account must keep: base reserve of the account and its entries. */
    reserve: BigInt(2 + account.subentry_count) * 5_000_000n,
  };
}

// ---- pool amounts ----------------------------------------------------------

async function poolAmounts() {
  const shares = unitsToStroops(option('shares') ?? '1');
  const price = await salePrice();
  const usdc = option('usdc') ? unitsToStroops(option('usdc')!) : (shares * price) / 10_000_000n;
  return { shares, usdc, price };
}

// ---- commands --------------------------------------------------------------

async function status() {
  const [bal, shares, opAllowed, fee, pairExists, pools, pairAllowed, routerAllowed, saleStock, price] =
    await Promise.all([
      classicBalances(),
      shareBalance(operator),
      isAllowed(operator),
      aquaFee(),
      soroswapPairExists(),
      aquariusPools(),
      isAllowed(soroswap!.poolAddress),
      isAllowed(aquarius!.routerAddress),
      shareBalance(asset!.saleId),
      salePrice(),
    ]);
  console.log(`operator ${operator}`);
  console.log(`  XLM   ${fmt(bal.xlm)}  (reserve ${fmt(bal.reserve)})`);
  console.log(`  USDC  ${fmt(bal.usdc)}`);
  console.log(`  AQUA  ${bal.aqua === null ? 'no trustline' : fmt(bal.aqua)}`);
  console.log(`  ${asset!.symbol} ${fmt(shares)}  (allowlisted: ${opAllowed})`);
  console.log(`sale: ${fmt(saleStock)} shares in stock, price ${fmt(price)} USDC`);
  console.log(`Aquarius creation fee: ${fmt(fee)} AQUA`);
  const missing = fee - (bal.aqua ?? 0n);
  // The fee is paid once, when the pool is created.
  if (missing > 0n && pools.length === 0) {
    const [inUsdc, inXlm] = await Promise.all([quoteReceive(USDC, missing), quoteReceive(Asset.native(), missing)]);
    console.log(`  ${fmt(missing)} AQUA to buy: ≈ ${inUsdc.sourceAmount} USDC, or ≈ ${inXlm.sourceAmount} XLM`);
  }
  console.log(`Soroswap pair ${soroswap!.poolAddress}: exists ${pairExists}, allowlisted ${pairAllowed}`);
  if (pairExists) {
    const [created, lp] = await Promise.all([
      read<string>(SOROSWAP_FACTORY, 'get_pair', { token_a: asset!.tokenId, token_b: profile.pay.sacId }),
      shareBalance(soroswap!.poolAddress),
    ]);
    console.log(
      `  factory pair ${created === soroswap!.poolAddress ? 'matches the registry' : `is ${created}: NOT the registry address`}`,
    );
    console.log(`  holds ${fmt(lp)} ${asset!.symbol}`);
  }
  console.log(`Aquarius router ${aquarius!.routerAddress}: allowlisted ${routerAllowed}`);
  if (pools.length === 0) console.log('Aquarius pool: none yet');
  for (const pool of pools) {
    console.log(
      `Aquarius pool ${pool.address} (index ${pool.index.toString('hex')}): allowlisted ${await isAllowed(pool.address)}`,
    );
  }
}

async function withdrawShares() {
  const amount = unitsToStroops(option('shares') ?? '2');
  if (!(await isAllowed(operator))) throw new Error('The operator is not allowlisted on the token: allow it first');
  await execute(`Withdraw ${fmt(amount)} shares from the sale stock to the operator`, asset!.saleId, 'withdraw_tres', {
    to: operator,
    amount,
  });
}

interface PathQuote {
  sourceAmount: string;
  destinationAmount: string;
  path: Asset[];
}

const toAsset = (p: { asset_type: string; asset_code?: string; asset_issuer?: string }): Asset =>
  p.asset_type === 'native' ? Asset.native() : new Asset(p.asset_code!, p.asset_issuer!);

/** Cheapest path to receive exactly `aquaStroops` AQUA paying with `source`. */
async function quoteReceive(source: Asset, aquaStroops: bigint): Promise<PathQuote> {
  const { records } = await horizon.strictReceivePaths([source], AQUA, fmt(aquaStroops)).call();
  if (records.length === 0) throw new Error(`No path from ${source.code} to AQUA for ${fmt(aquaStroops)}`);
  const best = records.reduce((a, b) => (Number(b.source_amount) < Number(a.source_amount) ? b : a));
  return {
    sourceAmount: best.source_amount,
    destinationAmount: best.destination_amount,
    path: best.path.map(toAsset),
  };
}

/** Most AQUA a fixed XLM budget buys. */
async function quoteSendXlm(xlmStroops: bigint): Promise<PathQuote> {
  const { records } = await horizon.strictSendPaths(Asset.native(), fmt(xlmStroops), [AQUA]).call();
  if (records.length === 0) throw new Error('No path from XLM to AQUA');
  const best = records.reduce((a, b) => (Number(b.destination_amount) > Number(a.destination_amount) ? b : a));
  return {
    sourceAmount: best.source_amount,
    destinationAmount: best.destination_amount,
    path: best.path.map(toAsset),
  };
}

/**
 * AQUA sent to the operator before it had a trustline does not arrive: wallets
 * park it in a claimable balance. Opens the trustline and claims every such
 * balance the operator can claim unconditionally, in one transaction.
 */
async function claimAqua() {
  const bal = await classicBalances();
  const { records } = await horizon.claimableBalances().claimant(operator).asset(AQUA).limit(50).call();
  const claimable = records.filter((r) =>
    r.claimants.some((c) => c.destination === operator && 'unconditional' in c.predicate && c.predicate.unconditional),
  );
  if (claimable.length === 0) {
    console.log('No AQUA is waiting for the operator');
    return;
  }
  const total = claimable.reduce((sum, r) => sum + unitsToStroops(r.amount), 0n);
  for (const r of claimable) console.log(`claimable: ${r.amount} AQUA, sent by ${r.sponsor}, balance ${r.id}`);
  console.log(
    `after   : ${fmt((bal.aqua ?? 0n) + total)} AQUA${bal.aqua === null ? ' (opens the trustline, 0.5 XLM reserve)' : ''}`,
  );

  const builder = new TransactionBuilder(bal.account, {
    fee: String(Number(BASE_FEE) * 100),
    networkPassphrase: profile.networkPassphrase,
  });
  if (bal.aqua === null) builder.addOperation(Operation.changeTrust({ asset: AQUA }));
  claimable.forEach((r) => builder.addOperation(Operation.claimClaimableBalance({ balanceId: r.id })));
  const tx = builder.setTimeout(180).build();
  if (!SEND || !signer) {
    console.log('not sent — add --yes to send');
    return;
  }
  tx.sign(signer);
  const result = await horizon.submitTransaction(tx);
  console.log(`sent      ${explorerTxUrl(asset!.network, result.hash)}`);
}

async function buyAqua() {
  const [bal, fee] = await Promise.all([classicBalances(), aquaFee()]);
  const missing = fee - (bal.aqua ?? 0n);
  if (missing <= 0n) {
    console.log(`Nothing to buy: ${fmt(bal.aqua ?? 0n)} AQUA held, ${fmt(fee)} needed`);
    return;
  }
  const xlmBudget = unitsToStroops(option('xlm') ?? '0');
  const operations = [];
  if (bal.aqua === null) operations.push(Operation.changeTrust({ asset: AQUA }));

  // Leg 1: a fixed XLM budget, for slightly less AQUA than quoted so the leg cannot fail on a small move.
  let fromXlm = 0n;
  if (xlmBudget > 0n) {
    const quote = await quoteSendXlm(xlmBudget);
    fromXlm = (unitsToStroops(quote.destinationAmount) * (10_000n - QUOTE_SLIPPAGE_BPS)) / 10_000n;
    if (fromXlm > missing) fromXlm = missing;
    operations.push(
      Operation.pathPaymentStrictReceive({
        sendAsset: Asset.native(),
        sendMax: fmt(xlmBudget),
        destination: operator,
        destAsset: AQUA,
        destAmount: fmt(fromXlm),
        path: quote.path,
      }),
    );
    console.log(`XLM leg : at most ${fmt(xlmBudget)} XLM for ${fmt(fromXlm)} AQUA (quote: ${quote.destinationAmount})`);
  }

  // Leg 2: the rest in USDC.
  const rest = missing - fromXlm;
  let usdcMax = 0n;
  if (rest > 0n) {
    const quote = await quoteReceive(USDC, rest);
    usdcMax = (unitsToStroops(quote.sourceAmount) * (10_000n + QUOTE_SLIPPAGE_BPS)) / 10_000n;
    operations.push(
      Operation.pathPaymentStrictReceive({
        sendAsset: USDC,
        sendMax: fmt(usdcMax),
        destination: operator,
        destAsset: AQUA,
        destAmount: fmt(rest),
        path: quote.path,
      }),
    );
    console.log(`USDC leg: at most ${fmt(usdcMax)} USDC for ${fmt(rest)} AQUA (quote: ${quote.sourceAmount})`);
  }

  const { usdc: poolUsdc } = await poolAmounts();
  console.log(`after   : ≥ ${fmt(bal.xlm - xlmBudget)} XLM, ≥ ${fmt(bal.usdc - usdcMax)} USDC, ${fmt(fee)} AQUA`);
  console.log(`          the two pools then take ${fmt(poolUsdc * 2n)} USDC`);
  if (bal.usdc - usdcMax < poolUsdc * 2n) throw new Error('Not enough USDC left for the two pools');
  if (bal.xlm - xlmBudget < bal.reserve + 20_000_000n) throw new Error('Not enough XLM left for reserves and fees');

  const builder = new TransactionBuilder(bal.account, {
    fee: String(Number(BASE_FEE) * 100),
    networkPassphrase: profile.networkPassphrase,
  });
  operations.forEach((op) => builder.addOperation(op));
  const tx = builder.setTimeout(180).build();
  if (!SEND || !signer) {
    console.log('not sent — add --yes to send');
    return;
  }
  tx.sign(signer);
  const result = await horizon.submitTransaction(tx);
  console.log(`sent      ${explorerTxUrl(asset!.network, result.hash)}`);
}

async function soroswapAdd() {
  const { shares, usdc } = await poolAmounts();
  if (!(await isAllowed(soroswap!.poolAddress))) throw new Error('The Soroswap pair is not allowlisted on the token');
  if (await soroswapPairExists()) throw new Error('The Soroswap pair already exists: this command only creates it');
  const expected = await read<string>(soroswap!.routerAddress, 'router_pair_for', {
    token_a: asset!.tokenId,
    token_b: profile.pay.sacId,
  });
  if (expected !== soroswap!.poolAddress) {
    throw new Error(`The router would create ${expected}, the registry allowlisted ${soroswap!.poolAddress}`);
  }
  await execute(
    `Soroswap: add ${fmt(shares)} share + ${fmt(usdc)} USDC (creates the pair)`,
    soroswap!.routerAddress,
    'add_liquidity',
    {
      token_a: asset!.tokenId,
      token_b: profile.pay.sacId,
      amount_a_desired: shares,
      amount_b_desired: usdc,
      // The pair is empty: the deposit sets the price, so nothing less than the full amounts is acceptable.
      amount_a_min: shares,
      amount_b_min: usdc,
      to: operator,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
    },
  );
}

async function aquariusInit() {
  const pools = await aquariusPools();
  if (pools.length > 0) throw new Error(`An Aquarius pool already exists for the pair: ${pools[0].address}`);
  // Read from Horizon: AQUA is a classic asset, its contract has no Wasm to read an interface from.
  const [fee, bal] = await Promise.all([aquaFee(), classicBalances()]);
  const held = bal.aqua ?? 0n;
  if (held < fee) throw new Error(`The creation fee is ${fmt(fee)} AQUA, the operator holds ${fmt(held)}`);
  const value = await execute(
    `Aquarius: create the standard pool (${AQUARIUS_FEE_BPS / 100} % fee), paying ${fmt(fee)} AQUA`,
    aquarius!.routerAddress,
    'init_standard_pool',
    { user: operator, tokens: sortedTokens(), fee_fraction: AQUARIUS_FEE_BPS },
  );
  const [, poolAddress] = value as [Uint8Array, string];
  console.log(`\npool address: ${poolAddress}`);
  console.log('next: allow it on the token, put it in the venues registry (app and worker), redeploy, then deposit.');
}

async function allow() {
  const address = argv[1];
  if (!address || !StrKey.isValidContract(address)) throw new Error('usage: allow <C…>');
  if (await isAllowed(address)) {
    console.log(`${address} is already allowlisted`);
    return;
  }
  await execute(`Allow ${address} on ${asset!.symbol}`, asset!.tokenId, 'allow_user', { user: address, operator });
}

async function aquariusDeposit() {
  const { shares, usdc } = await poolAmounts();
  const pools = await aquariusPools();
  if (pools.length !== 1) throw new Error(`Expected exactly one Aquarius pool for the pair, found ${pools.length}`);
  const [pool] = pools;
  if (!(await isAllowed(pool.address))) throw new Error(`The pool ${pool.address} is not allowlisted on the token`);
  if (aquarius!.poolAddress !== pool.address) {
    throw new Error(
      `The venues registry does not hold ${pool.address} yet: set it (app and worker) before funding the pool, ` +
        'or the pool would be paid as a holder in the next distribution',
    );
  }
  const tokens = sortedTokens();
  const desired = tokens.map((t) => (t === asset!.tokenId ? shares : usdc));
  const args = { user: operator, tokens, pool_index: pool.index, desired_amounts: desired, min_shares: 0n };
  // First pass reads the LP shares the deposit mints; the real call refuses anything meaningfully lower.
  const [, minted] = (await simulate(aquarius!.routerAddress, 'deposit', args)).value as [bigint[], bigint];
  await execute(`Aquarius: deposit ${fmt(shares)} share + ${fmt(usdc)} USDC`, aquarius!.routerAddress, 'deposit', {
    ...args,
    min_shares: (minted * 99n) / 100n,
  });
}

/**
 * A small swap by the operator, to prove a pool trades in both directions.
 * The first pass reads the output; the real call refuses 1 % less.
 */
async function swap() {
  const [venue, side, amountArg] = argv.slice(1);
  if ((venue !== 'soroswap' && venue !== 'aquarius') || (side !== 'buy' && side !== 'sell') || !amountArg) {
    throw new Error('usage: swap <soroswap|aquarius> <buy|sell> <amount>');
  }
  const amountIn = unitsToStroops(amountArg);
  const [tokenIn, tokenOut] =
    side === 'buy' ? [profile.pay.sacId, asset!.tokenId] : [asset!.tokenId, profile.pay.sacId];
  const [inLabel, outLabel] = side === 'buy' ? ['USDC', asset!.symbol] : [asset!.symbol, 'USDC'];
  const label = (out: bigint) => `${venue}: ${fmt(amountIn)} ${inLabel} → ${fmt(out)} ${outLabel}`;

  if (venue === 'soroswap') {
    const args = {
      amount_in: amountIn,
      amount_out_min: 0n,
      path: [tokenIn, tokenOut],
      to: operator,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
    };
    const amounts = (await simulate(soroswap!.routerAddress, 'swap_exact_tokens_for_tokens', args)).value as bigint[];
    const out = amounts[amounts.length - 1];
    await execute(label(out), soroswap!.routerAddress, 'swap_exact_tokens_for_tokens', {
      ...args,
      amount_out_min: (out * 99n) / 100n,
    });
    return;
  }

  const pools = await aquariusPools();
  if (pools.length !== 1) throw new Error(`Expected exactly one Aquarius pool for the pair, found ${pools.length}`);
  const args = {
    user: operator,
    tokens: sortedTokens(),
    token_in: tokenIn,
    token_out: tokenOut,
    pool_index: pools[0].index,
    in_amount: amountIn,
    out_min: 0n,
  };
  const out = (await simulate(aquarius!.routerAddress, 'swap', args)).value as bigint;
  await execute(label(out), aquarius!.routerAddress, 'swap', { ...args, out_min: (out * 99n) / 100n });
}

const COMMANDS: Record<string, () => Promise<void>> = {
  status,
  'withdraw-shares': withdrawShares,
  'claim-aqua': claimAqua,
  'buy-aqua': buyAqua,
  'soroswap-add': soroswapAdd,
  'aquarius-init': aquariusInit,
  allow,
  'aquarius-deposit': aquariusDeposit,
  swap,
};

async function main(): Promise<void> {
  const run = command ? COMMANDS[command] : undefined;
  if (!run) {
    console.error(`usage: npm run stellar:pools -- ${Object.keys(COMMANDS).join(' | ')} [--yes]`);
    process.exit(1);
  }
  await run();
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
