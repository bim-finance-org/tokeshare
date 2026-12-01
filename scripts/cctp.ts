// CCTP operator commands: move USDC from Base (or Polygon) to Stellar from the
// command line. Meant for the testnet rehearsal (Base Sepolia → Stellar
// testnet), then the mainnet pilot with 1 USDC — a malformed burn is
// irreversible, so the exact code path of the app is exercised here first.
//
//   npm run cctp -- plan     <amount> <recipient>   print the burn arguments (offline, nothing is sent)
//   npm run cctp -- status   <burnTxHash>           what Circle and Stellar know about a burn (read-only)
//   npm run cctp -- burn     <amount> <recipient>   approve + burn on the source chain
//   npm run cctp -- mint     <burnTxHash>           deliver an attested burn on Stellar
//   npm run cctp -- transfer <amount> <recipient>   burn, wait for the attestation, then mint
//
// Options:
//   --network testnet|mainnet   Stellar network (default: testnet)
//   --chain base|polygon        source chain (default: base; Base Sepolia on testnet)
//   --yes                       actually send transactions (without it, burn/mint/transfer only describe)
//   --large                     allow more than 1 USDC on mainnet
//
// Environment (.env.local):
//   CCTP_EVM_PRIVATE_KEY        0x key of the EVM wallet that burns (holds USDC + gas)
//   CCTP_EVM_RPC_URL            optional RPC override for the source chain
//   STELLAR_FEE_SPONSOR_SECRET  Stellar account that pays the mint fee (same as the relay)
//
// Burn arguments come from lib/cctp/encode.ts (prepareDepositForBurn) and the
// mint goes through lib/cctp/stellar.ts — the same functions the app and the
// worker use. Nothing here builds a routing field on its own.

import { Keypair } from '@stellar/stellar-sdk';
import { createPublicClient, createWalletClient, formatUnits, http, parseUnits, type Chain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, baseSepolia, polygon } from 'viem/chains';
import {
  CCTP_MIN_AMOUNT,
  CCTP_USDC_DECIMALS,
  getCctpConfig,
  isCctpChainKey,
  type CctpChainKey,
  type CctpSourceChain,
} from '@/config/cctp';
import { getNetworkProfile, type StellarNetwork } from '@/config/stellar';
import { TOKEN_MESSENGER_V2_ABI } from '@/contracts/abis/cctp_abi';
import { ERC20_ABI } from '@/contracts/abis/erc20_abi';
import {
  bytes32ToEvmAddress,
  checkForwarderMessage,
  decodeCctpMessage,
  prepareDepositForBurn,
  type DecodedCctpMessage,
  type PreparedDepositForBurn,
} from '@/lib/cctp/encode';
import { BURN_TX_HASH_PATTERN, fetchIrisMessages, isAttested, type AttestedIrisMessage } from '@/lib/cctp/iris';
import { readRecipientReadiness } from '@/lib/cctp/recipient';
import { extractBurnMessages } from '@/lib/cctp/source';
import { isNonceUsed, mintAndForward } from '@/lib/cctp/stellar';
import { errorMessage } from '@/lib/error-message';
import { explorerTxUrl } from '@/lib/stellar';

const USAGE = `usage:
  npm run cctp -- plan     <amount> <recipient> [--network testnet|mainnet] [--chain base|polygon]
  npm run cctp -- status   <burnTxHash>         [--network …] [--chain …]
  npm run cctp -- burn     <amount> <recipient> [--network …] [--chain …] [--yes] [--large]
  npm run cctp -- mint     <burnTxHash>         [--network …] [--chain …] [--yes]
  npm run cctp -- transfer <amount> <recipient> [--network …] [--chain …] [--yes] [--large]

Defaults: --network testnet --chain base. Without --yes nothing is sent.`;

/** Mainnet amounts above this need --large (the pilot is 1 USDC). */
const MAINNET_PILOT_MAX = 1_000_000n;
/** Polling of Iris while waiting for the attestation. */
const ATTESTATION_POLL_MS = 30_000;
const ATTESTATION_TIMEOUT_MS = 45 * 60_000;

class UsageError extends Error {}

// ---- arguments ---------------------------------------------------------------

interface Options {
  network: StellarNetwork;
  chain: CctpSourceChain;
  yes: boolean;
  large: boolean;
}

function parseArgs(argv: string[]): { command: string | undefined; positional: string[]; options: Options } {
  const positional: string[] = [];
  let network: StellarNetwork = 'testnet';
  let chainKey: CctpChainKey = 'base';
  let yes = false;
  let large = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--yes') yes = true;
    else if (arg === '--large') large = true;
    else if (arg === '--network') {
      const value = argv[(index += 1)];
      if (value !== 'testnet' && value !== 'mainnet') throw new UsageError('--network must be testnet or mainnet');
      network = value;
    } else if (arg === '--chain') {
      const value = argv[(index += 1)];
      if (!isCctpChainKey(value)) throw new UsageError('--chain must be base or polygon');
      chainKey = value;
    } else if (arg.startsWith('--')) throw new UsageError(`unknown option ${arg}`);
    else positional.push(arg);
  }

  const chain = getCctpConfig(network).chains[chainKey];
  if (!chain) throw new UsageError(`source chain "${chainKey}" is not configured on ${network}`);
  const [command, ...rest] = positional;
  return { command, positional: rest, options: { network, chain, yes, large } };
}

function parseAmount(value: string | undefined): bigint {
  if (!value || !/^\d+(\.\d{1,6})?$/.test(value)) throw new UsageError('amount must be a USDC amount, e.g. 1 or 2.5');
  const amount = parseUnits(value, CCTP_USDC_DECIMALS);
  if (amount < CCTP_MIN_AMOUNT) throw new UsageError('the minimum is 1 USDC');
  return amount;
}

function parseHash(value: string | undefined): `0x${string}` {
  if (!value || !BURN_TX_HASH_PATTERN.test(value)) throw new UsageError('burnTxHash must be a 0x transaction hash');
  return value.toLowerCase() as `0x${string}`;
}

const usdc = (amount: bigint) => `${formatUnits(amount, CCTP_USDC_DECIMALS)} USDC`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- source chain ------------------------------------------------------------

const VIEM_CHAINS: Record<number, Chain> = { [base.id]: base, [baseSepolia.id]: baseSepolia, [polygon.id]: polygon };

function viemChain(chain: CctpSourceChain): Chain {
  const found = VIEM_CHAINS[chain.chainId];
  if (!found) throw new Error(`No viem chain for chain id ${chain.chainId}`);
  return found;
}

const evmTransport = () => http(process.env.CCTP_EVM_RPC_URL || undefined);

const evmPublicClient = (chain: CctpSourceChain) =>
  createPublicClient({ chain: viemChain(chain), transport: evmTransport() });

function evmAccount() {
  const key = process.env.CCTP_EVM_PRIVATE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('CCTP_EVM_PRIVATE_KEY is not set (0x + 64 hex)');
  return privateKeyToAccount(key as `0x${string}`);
}

// ---- shared steps --------------------------------------------------------------

function describeBurn(prepared: PreparedDepositForBurn, recipient: string, network: StellarNetwork): void {
  console.log(`Burn on ${prepared.chain.label} (chain id ${prepared.chain.chainId}) → Stellar ${network}`);
  console.log(`  TokenMessengerV2      ${prepared.tokenMessenger}`);
  console.log('  depositForBurnWithHook(');
  console.log(`    amount               ${prepared.amount}  (${usdc(prepared.amount)})`);
  console.log(`    destinationDomain    ${prepared.destinationDomain}`);
  console.log(`    mintRecipient        ${prepared.mintRecipient}  (CctpForwarder)`);
  console.log(`    burnToken            ${prepared.burnToken}`);
  console.log(`    destinationCaller    ${prepared.destinationCaller}  (CctpForwarder)`);
  console.log(`    maxFee               ${prepared.maxFee}`);
  console.log(`    minFinalityThreshold ${prepared.minFinalityThreshold}  (standard)`);
  console.log(`    hookData             ${prepared.hookData}`);
  console.log('  )');
  console.log(`  forwarder            ${getCctpConfig(network).stellar.forwarder}`);
  console.log(`  recipient            ${recipient}`);
  console.log(`  minted on Stellar    ${prepared.amount * 10n} stroops (${usdc(prepared.amount)})`);
}

/** The recipient must be creditable BEFORE anything is burned. */
async function requireReadyRecipient(network: StellarNetwork, recipient: string): Promise<void> {
  const readiness = await readRecipientReadiness(getNetworkProfile(network), recipient);
  if (!readiness.exists) throw new Error(`Stellar account ${readiness.account} does not exist on ${network}`);
  if (!readiness.hasTrustline) throw new Error(`Stellar account ${readiness.account} has no USDC trustline`);
}

/** The attested message of a burn that passes every relay check, or the reason there is none. */
async function readAttested(
  options: Options,
  burnTxHash: string,
): Promise<{ entry: AttestedIrisMessage; decoded: DecodedCctpMessage } | { waiting: true } | { rejected: string }> {
  const messages = await fetchIrisMessages(options.network, options.chain.domain, burnTxHash);
  if (!messages || messages.length === 0) return { waiting: true };

  let rejected = '';
  for (const entry of messages.filter(isAttested)) {
    const decoded = decodeCctpMessage(entry.message);
    const check = checkForwarderMessage(decoded, { network: options.network, sourceDomains: [options.chain.domain] });
    if (check.ok) return { entry, decoded };
    rejected = check.reason;
  }
  if (messages.some((entry) => !isAttested(entry))) return { waiting: true };
  return { rejected: rejected || 'no attested burn message in this transaction' };
}

// ---- commands ------------------------------------------------------------------

function plan(amount: bigint, recipient: string, options: Options): PreparedDepositForBurn {
  const prepared = prepareDepositForBurn({ amount, recipient, network: options.network, chain: options.chain.key });
  describeBurn(prepared, recipient, options.network);
  return prepared;
}

async function status(burnTxHash: string, options: Options): Promise<void> {
  console.log(`Burn ${burnTxHash} on ${options.chain.label} → Stellar ${options.network}`);
  const result = await readAttested(options, burnTxHash);
  if ('waiting' in result) {
    console.log('Circle has not attested this burn yet.');
    return;
  }
  if ('rejected' in result) {
    console.log(`Attested, but NOT relayable: ${result.rejected}`);
    return;
  }
  const { decoded } = result;
  console.log(`  amount     ${usdc(decoded.body.amount)}`);
  console.log(`  sender     ${bytes32ToEvmAddress(decoded.body.messageSender)}`);
  console.log(`  recipient  ${decoded.forwardRecipient}`);
  console.log(`  nonce      ${decoded.nonce}`);
  const delivered = await isNonceUsed(options.network, decoded.nonce);
  console.log(delivered ? 'Already delivered on Stellar.' : 'Attested, not delivered yet: run `mint`.');
}

async function burn(amount: bigint, recipient: string, options: Options): Promise<`0x${string}` | null> {
  const { network, chain } = options;
  const prepared = plan(amount, recipient, options);

  if (network === 'mainnet' && amount > MAINNET_PILOT_MAX && !options.large) {
    throw new UsageError(`more than ${usdc(MAINNET_PILOT_MAX)} on mainnet needs --large`);
  }
  if (!options.yes) {
    console.log('\nDry run: nothing was sent. Add --yes to burn.');
    return null;
  }

  await requireReadyRecipient(network, recipient);

  const account = evmAccount();
  const publicClient = evmPublicClient(chain);
  const wallet = createWalletClient({ account, chain: viemChain(chain), transport: evmTransport() });

  const balance = await publicClient.readContract({
    address: chain.usdc,
    abi: ERC20_ABI,
    functionName: 'balanceOf',
    args: [account.address],
  });
  if ((balance as bigint) < amount) {
    throw new Error(`${account.address} holds ${usdc(balance as bigint)} on ${chain.label}, less than ${usdc(amount)}`);
  }

  const allowance = await publicClient.readContract({
    address: chain.usdc,
    abi: ERC20_ABI,
    functionName: 'allowance',
    args: [account.address, prepared.tokenMessenger],
  });
  if ((allowance as bigint) < amount) {
    console.log(`\nApproving ${usdc(amount)} for the TokenMessenger…`);
    const approveHash = await wallet.writeContract({
      address: chain.usdc,
      abi: ERC20_ABI,
      functionName: 'approve',
      args: [prepared.tokenMessenger, amount],
    });
    const approval = await publicClient.waitForTransactionReceipt({ hash: approveHash });
    if (approval.status !== 'success') throw new Error(`Approval ${approveHash} reverted`);
    console.log(`  ${chain.explorerTxUrl(approveHash)}`);
  }

  // Simulated first: a revert is caught before any gas is spent.
  const { request } = await publicClient.simulateContract({
    account,
    address: prepared.tokenMessenger,
    abi: TOKEN_MESSENGER_V2_ABI,
    functionName: 'depositForBurnWithHook',
    args: prepared.args,
  });
  console.log('\nBurning…');
  const burnTxHash = await wallet.writeContract(request);
  const receipt = await publicClient.waitForTransactionReceipt({ hash: burnTxHash });
  if (receipt.status !== 'success') throw new Error(`Burn ${burnTxHash} reverted`);
  console.log(`  ${chain.explorerTxUrl(burnTxHash)}`);

  // Read the emitted message back and run the relay's checks on it.
  const emitted = extractBurnMessages(receipt.logs, chain);
  const ok = emitted.some(
    (message) => checkForwarderMessage(message, { network, sourceDomains: [chain.domain], recipient, amount }).ok,
  );
  console.log(
    ok
      ? 'The emitted message passes the relay checks.'
      : 'WARNING: no emitted message passes the relay checks — do not go further, investigate this transaction.',
  );
  console.log(`\nAttestation expected in ${chain.attestationEta}. Then: npm run cctp -- mint ${burnTxHash}`);
  return burnTxHash;
}

async function mint(burnTxHash: string, options: Options): Promise<void> {
  const { network } = options;
  const result = await readAttested(options, burnTxHash);
  if ('waiting' in result) throw new Error('Circle has not attested this burn yet — try again later');
  if ('rejected' in result) throw new Error(`This burn cannot be relayed: ${result.rejected}`);
  const { entry, decoded } = result;
  const recipient = decoded.forwardRecipient!;

  console.log(`Mint ${usdc(decoded.body.amount)} to ${recipient} on Stellar ${network}`);
  if (await isNonceUsed(network, decoded.nonce)) {
    console.log('Already delivered on Stellar: nothing to do.');
    return;
  }
  await requireReadyRecipient(network, recipient);

  if (!options.yes) {
    console.log('Dry run: nothing was sent. Add --yes to submit mint_and_forward.');
    return;
  }

  const secret = process.env.STELLAR_FEE_SPONSOR_SECRET;
  if (!secret) throw new Error('STELLAR_FEE_SPONSOR_SECRET is not set');
  const outcome = await mintAndForward({
    network,
    message: entry.message,
    attestation: entry.attestation,
    signer: Keypair.fromSecret(secret),
    onSigned: async (hash) => console.log(`  submitting ${hash}…`),
  });

  if (outcome.kind === 'minted') {
    console.log(`Delivered: ${explorerTxUrl(network, outcome.hash)}`);
    return;
  }
  if (outcome.kind === 'simulation_failed') {
    throw new Error(`Simulation refused the mint (nothing was sent): ${outcome.error}`);
  }
  throw new Error(
    `Submission ${outcome.hash} did not confirm${outcome.uncertain ? ' (it may still land — run `status` before retrying)' : ''}: ${outcome.error}`,
  );
}

async function transfer(amount: bigint, recipient: string, options: Options): Promise<void> {
  const burnTxHash = await burn(amount, recipient, options);
  if (!burnTxHash) return;

  console.log('\nWaiting for the attestation (Ctrl-C is safe: finish later with `mint`)…');
  const deadline = Date.now() + ATTESTATION_TIMEOUT_MS;
  for (;;) {
    const result = await readAttested(options, burnTxHash).catch((error): { waiting: true } => {
      console.log(`  Iris: ${errorMessage(error)}`);
      return { waiting: true };
    });
    if (!('waiting' in result)) break;
    if (Date.now() > deadline)
      throw new Error(`No attestation after 45 minutes — finish later with: mint ${burnTxHash}`);
    await sleep(ATTESTATION_POLL_MS);
  }
  await mint(burnTxHash, options);
}

async function main(): Promise<void> {
  const { command, positional, options } = parseArgs(process.argv.slice(2));
  const [first, second] = positional;

  switch (command) {
    case 'plan':
      if (!second) throw new UsageError('plan needs <amount> <recipient>');
      plan(parseAmount(first), second, options);
      return;
    case 'status':
      return status(parseHash(first), options);
    case 'burn':
      if (!second) throw new UsageError('burn needs <amount> <recipient>');
      await burn(parseAmount(first), second, options);
      return;
    case 'mint':
      return mint(parseHash(first), options);
    case 'transfer':
      if (!second) throw new UsageError('transfer needs <amount> <recipient>');
      return transfer(parseAmount(first), second, options);
    default:
      throw new UsageError(command ? `unknown command ${command}` : 'missing command');
  }
}

main().catch((error) => {
  if (error instanceof UsageError) console.error(`${error.message}\n\n${USAGE}`);
  else console.error(errorMessage(error));
  process.exit(1);
});
