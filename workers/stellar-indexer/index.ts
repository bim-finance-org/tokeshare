// Stellar indexer worker — long-running process, deployed on Coolify as its
// own app (no public domain), sharing the main Postgres.
//
//   npm run indexer
//
// Polls every STELLAR_INDEXER_POLL_MINUTES (default 30) — the real constraint
// is the RPC's ~24h event retention: a worker down longer than that loses
// events permanently, and a missed transfer means an address the payout
// snapshot cannot see. The /health endpoint reports per-network lag so Coolify
// restarts a stuck worker long before that cliff.
//
// It also follows SDP distribution rounds: every SDP_SYNC_SECONDS (default
// 60) it pulls the payment states of rounds still in flight from the SDP
// (lib/stellar-rounds.ts → syncActiveRounds). An SDP outage is reported on
// /health but never fails it — restarting the indexer would not help.
//
// And it finishes CCTP transfers (USDC bridged from Base/Polygon): every
// CCTP_SYNC_SECONDS (default 30; 0 disables) it advances the transfers still
// in flight (lib/cctp/transfers.ts → advanceCctpTransfers), so a transfer
// completes even when the investor closed the browser during Circle's
// attestation delay. Needs STELLAR_FEE_SPONSOR_SECRET and the same
// NEXT_PUBLIC_CCTP_CHAINS as the app. Reported on /health, never fails it.

import { createServer } from 'node:http';
import { advanceCctpTransfers, type CctpSyncResult } from '@/lib/cctp/transfers';
import { prisma } from '@/lib/prisma';
import { recordDailyMetrics } from '@/lib/stellar-metrics';
import { syncActiveRounds } from '@/lib/stellar-rounds';
import { buildWatched, pollNetwork, type PollStats } from './ingest';
import { isTtlKeeperEnabled, runTtlPass, TTL_CHECK_MS, type TtlKeeperState } from './ttl-keeper';
import { errorMessage } from '@/lib/error-message';

const POLL_MS = (Number(process.env.STELLAR_INDEXER_POLL_MINUTES) || 30) * 60_000;
const PORT = Number(process.env.PORT) || 8080;
/** Lag above which /health flips to 503 (Coolify restarts the app). */
const MAX_LAG_MS = (Number(process.env.STELLAR_INDEXER_MAX_LAG_MINUTES) || 120) * 60_000;
const SDP_SYNC_MS = (Number(process.env.SDP_SYNC_SECONDS) || 60) * 1000;
/** 0 turns the CCTP loop off; anything unset or invalid means the default. */
const CCTP_SYNC_MS = (process.env.CCTP_SYNC_SECONDS === '0' ? 0 : Number(process.env.CCTP_SYNC_SECONDS) || 30) * 1000;

interface NetworkHealth extends PollStats {
  at: string;
  error?: string;
}

const state = {
  startedAt: new Date().toISOString(),
  lastPollAt: null as string | null,
  networks: {} as Record<string, NetworkHealth>,
  sdpSync: null as { at: string; synced: number; errors: string[] } | null,
  cctpSync: null as ({ at: string } & CctpSyncResult) | null,
  /** Last contract-rent pass (ttl-keeper.ts). Reported, never a reason for a 503. */
  ttl: null as TtlKeeperState | null,
};

async function pollAll(): Promise<void> {
  const watched = buildWatched();
  for (const network of watched) {
    const name = network.profile.network;
    try {
      const stats = await pollNetwork(network);
      state.networks[name] = { ...stats, at: new Date().toISOString() };
      const gap = stats.gapLedgers > 0 ? ` ⚠️ gap=${stats.gapLedgers}` : '';
      console.log(
        `[indexer][${name}] ledger ${stats.lastLedger}/${stats.latestLedger} ` +
          `fetched=${stats.fetched} processed=${stats.processed}${gap}`,
      );
    } catch (error) {
      const message = errorMessage(error);
      state.networks[name] = {
        ...(state.networks[name] ?? {
          network: name,
          fetched: 0,
          processed: 0,
          lastLedger: 0,
          latestLedger: 0,
          gapLedgers: 0,
        }),
        at: new Date().toISOString(),
        error: message,
      };
      console.error(`[indexer][${name}] poll failed:`, message);
    }
  }
  state.lastPollAt = new Date().toISOString();
}

async function syncRounds(): Promise<void> {
  try {
    const { synced, errors } = await syncActiveRounds();
    state.sdpSync = { at: new Date().toISOString(), synced, errors };
    for (const error of errors) console.error('[indexer][rounds] sync failed:', error);
  } catch (error) {
    const message = errorMessage(error);
    state.sdpSync = { at: new Date().toISOString(), synced: 0, errors: [message] };
    console.error('[indexer][rounds] sync failed:', message);
  }
}

async function syncCctp(): Promise<void> {
  try {
    const result = await advanceCctpTransfers();
    state.cctpSync = { at: new Date().toISOString(), ...result };
    if (result.minted > 0) console.log(`[indexer][cctp] minted ${result.minted} transfer(s)`);
    for (const error of result.errors) console.error('[indexer][cctp] relay failed:', error);
  } catch (error) {
    const message = errorMessage(error);
    state.cctpSync = { at: new Date().toISOString(), checked: 0, minted: 0, waiting: 0, errors: [message] };
    console.error('[indexer][cctp] sync failed:', message);
  }
}

/**
 * Today's row of the public metrics history, rewritten after every pass so it
 * ends on the day's closing values. A failure only costs one data point.
 */
async function snapshotMetrics(): Promise<void> {
  try {
    await recordDailyMetrics();
  } catch (error) {
    console.error('[indexer][metrics] daily snapshot failed:', errorMessage(error));
  }
}

/** Healthy = every network polled successfully within the lag budget. */
function healthy(): boolean {
  if (!state.lastPollAt) return Date.now() - Date.parse(state.startedAt) < MAX_LAG_MS; // still starting
  const entries = Object.values(state.networks);
  if (entries.length === 0) return false;
  return entries.every((n) => !n.error && Date.now() - Date.parse(n.at) < MAX_LAG_MS);
}

const server = createServer((req, res) => {
  if (req.url === '/health') {
    const ok = healthy();
    res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok, ...state }, null, 2));
    return;
  }
  res.writeHead(404).end();
});

async function main(): Promise<void> {
  server.listen(PORT, () => console.log(`[indexer] health on :${PORT}/health, polling every ${POLL_MS / 60_000}min`));

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    console.log('[indexer] shutting down');
    server.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  // Two independent cadences: chain events (slow, retention-bound) and SDP
  // payment states (fast, so the console follows a disbursement live).
  void (async () => {
    for (;;) {
      await syncRounds();
      await new Promise((resolve) => setTimeout(resolve, SDP_SYNC_MS));
    }
  })();

  // Third cadence: CCTP transfers waiting for Circle's attestation or a trustline.
  if (CCTP_SYNC_MS > 0) {
    void (async () => {
      for (;;) {
        await syncCctp();
        await new Promise((resolve) => setTimeout(resolve, CCTP_SYNC_MS));
      }
    })();
  }

  // Contract rent, about once a day: keeps every contract above 30 days of
  // TTL so that no investor transaction ever pays a top-up or a restore.
  if (isTtlKeeperEnabled()) {
    void (async () => {
      for (;;) {
        state.ttl = await runTtlPass();
        await new Promise((resolve) => setTimeout(resolve, TTL_CHECK_MS));
      }
    })();
  }

  for (;;) {
    await pollAll();
    await snapshotMetrics();
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

main().catch((error) => {
  console.error('[indexer] fatal:', error);
  process.exit(1);
});
