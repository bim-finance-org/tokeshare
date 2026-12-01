// Public ecosystem metrics of the Stellar platform: TVL, holders, transactions
// and volume, in total and per asset, with the daily history and the
// definition of each figure (lib/stellar-metrics.ts). Read-only, mainnet.
//
// GET ?days=N limits the history (default 180, max 365).

import { publicJson, publicPreflight } from '@/lib/cors';
import { getLogger } from '@/lib/logger';
import { rateLimit, rateLimitHeaders } from '@/lib/ratelimit';
import { getMetricsHistory, getPlatformMetrics, METRIC_DEFINITIONS } from '@/lib/stellar-metrics';

const log = getLogger('api:stellar-metrics');

const CDN_CACHE_HEADER = 'public, s-maxage=60, stale-while-revalidate=300';
const DEFAULT_DAYS = 180;
const MAX_DAYS = 365;

export const dynamic = 'force-dynamic';

export async function OPTIONS() {
  return publicPreflight();
}

export async function GET(request: Request) {
  const limit = await rateLimit(request, { key: 'api:stellar', limit: 120, windowSec: 60 });
  if (!limit.success) {
    return publicJson({ error: 'Too many requests' }, { status: 429, headers: rateLimitHeaders(limit) });
  }

  const requested = Number(new URL(request.url).searchParams.get('days'));
  const days = Number.isInteger(requested) && requested > 0 ? Math.min(requested, MAX_DAYS) : DEFAULT_DAYS;

  try {
    const [metrics, history] = await Promise.all([getPlatformMetrics(), getMetricsHistory(days)]);
    return publicJson(
      { ...metrics, history, definitions: METRIC_DEFINITIONS },
      { headers: { 'Cache-Control': CDN_CACHE_HEADER, ...rateLimitHeaders(limit) } },
    );
  } catch (error) {
    log.error('metrics failed', error);
    return publicJson({ error: 'Error retrieving metrics' }, { status: 500 });
  }
}
