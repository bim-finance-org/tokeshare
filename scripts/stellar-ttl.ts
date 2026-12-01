// Contract rent (TTL) operator command — see lib/stellar-ttl.ts.
//
//   npm run stellar:ttl -- check [mainnet|testnet]   read-only: TTLs, what a pass would do, its cost
//   npm run stellar:ttl -- run [mainnet|testnet] --yes   pays the rent now, like the worker's daily pass
//
// `check` needs no key. `run` signs with STELLAR_TTL_KEEPER_SECRET, else
// STELLAR_FEE_SPONSOR_SECRET, else STELLAR_DISTRIBUTOR_ADMIN_SECRET.

import { runTtlKeeper, ttlNetworks, ttlPolicy, ttlSigner, type TtlResult } from '@/lib/stellar-ttl';
import type { StellarNetwork } from '@/config/stellar';

const print = (r: TtlResult) =>
  console.log(
    `${r.network.padEnd(8)}${r.label.padEnd(18)}${String(r.daysLeft ?? 'archived').padStart(9)} days  ${r.outcome.padEnd(14)}` +
      `${r.feeXlm ? `${r.feeXlm} XLM  ` : ''}${r.detail ?? ''}${r.txHash ? `  tx ${r.txHash}` : ''}`,
  );

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const named = rest.find((a) => a === 'mainnet' || a === 'testnet') as StellarNetwork | undefined;
  const networks = named ? [named] : ttlNetworks();
  const policy = ttlPolicy();
  console.log(
    `policy: extend below ${policy.minDays} days, up to ${policy.targetDays} days — networks: ${networks.join(', ')}`,
  );

  if (command === 'check') {
    (await runTtlKeeper({ networks, policy, dryRun: true })).forEach(print);
    return;
  }
  if (command === 'run') {
    if (!rest.includes('--yes')) throw new Error('`run` sends real transactions and spends XLM: add --yes to confirm');
    const signer = ttlSigner();
    if (!signer) throw new Error('No signing key in the environment');
    console.log(`paying account: ${signer.publicKey()}`);
    (await runTtlKeeper({ networks, policy, signer })).forEach(print);
    return;
  }
  console.error('usage: npm run stellar:ttl -- check [network] | run [network] --yes');
  process.exit(1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
