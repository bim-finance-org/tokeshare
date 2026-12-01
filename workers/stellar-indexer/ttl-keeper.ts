// Contract TTL keeper, run by the indexer worker (lib/stellar-ttl.ts).
//
// Once every STELLAR_TTL_CHECK_HOURS it checks every contract we deployed and
// pays their rent ahead of time. A pass that could not do what was needed (no
// key, not enough XLM, fee above the cap) is logged and emailed to the
// operators, at most once a day: an unpaid rent is silent until an investor's
// purchase hits a 15–31 XLM restore fee.
//
// Never fails the worker: /health reports the last pass, it does not turn 503.

import { escapeHtml, sendEmail } from '@/lib/email';
import { errorMessage } from '@/lib/error-message';
import { runTtlKeeper, ttlNetworks, ttlProblems, ttlSigner, type TtlResult } from '@/lib/stellar-ttl';

export const TTL_CHECK_MS = (Number(process.env.STELLAR_TTL_CHECK_HOURS) || 24) * 3_600_000;
const ALERT_EVERY_MS = 24 * 3_600_000;

/** Off only when explicitly disabled. */
export const isTtlKeeperEnabled = (): boolean => process.env.STELLAR_TTL_KEEPER !== 'false';

export interface TtlKeeperState {
  at: string;
  /** Account paying the rent, when a key is configured. */
  payer: string | null;
  contracts: TtlResult[];
  error?: string;
}

let lastAlertAt = 0;

const line = (r: TtlResult): string =>
  `${r.network} ${r.label} (${r.contractId}): ${r.outcome}` +
  `${r.daysLeft === null ? '' : `, ${r.daysLeft} days left`}` +
  `${r.feeXlm ? `, fee ${r.feeXlm} XLM` : ''}${r.detail ? ` — ${r.detail}` : ''}`;

async function alert(problems: TtlResult[], payer: string | null): Promise<void> {
  if (Date.now() - lastAlertAt < ALERT_EVERY_MS) return;
  lastAlertAt = Date.now();
  const to = process.env.STELLAR_OPS_EMAIL || 'contact@bim.finance';
  const intro =
    'The Tokeshare worker could not pay the rent of one or more Stellar contracts. ' +
    'If a contract gets archived, the next investor transaction has to pay a 15–31 XLM restore fee, or fails.';
  const fix = payer
    ? `Most likely fix: send XLM to the paying account ${payer}.`
    : 'No signing key is configured on the worker (STELLAR_FEE_SPONSOR_SECRET).';
  try {
    await sendEmail({
      to,
      subject: 'Tokeshare — Stellar contract rent could not be paid',
      html:
        `<p>${escapeHtml(intro)}</p><ul>${problems.map((p) => `<li>${escapeHtml(line(p))}</li>`).join('')}</ul>` +
        `<p>${escapeHtml(fix)}</p>`,
      text: [intro, '', ...problems.map(line), '', fix].join('\n'),
    });
  } catch (error) {
    console.error('[indexer][ttl] alert email failed:', errorMessage(error));
  }
}

/** One keeper pass; returns what /health should show. Never throws. */
export async function runTtlPass(): Promise<TtlKeeperState> {
  const at = new Date().toISOString();
  let payer: string | null = null;
  try {
    payer = ttlSigner()?.publicKey() ?? null;
    const contracts = await runTtlKeeper({ networks: ttlNetworks() });
    for (const result of contracts) {
      const log =
        result.outcome === 'ok'
          ? console.log
          : result.outcome === 'error' || result.outcome === 'skipped'
            ? console.error
            : console.warn;
      log(`[indexer][ttl] ${line(result)}${result.txHash ? ` (tx ${result.txHash})` : ''}`);
    }
    const problems = ttlProblems(contracts);
    if (problems.length > 0) await alert(problems, payer);
    return { at, payer, contracts };
  } catch (error) {
    const message = errorMessage(error);
    console.error('[indexer][ttl] pass failed:', message);
    return { at, payer, contracts: [], error: message };
  }
}
