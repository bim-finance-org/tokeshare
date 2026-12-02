// Secondary-market pools of one asset: reserves and the price they imply, as
// last read from the chain by the indexer.

import { publicJson, publicPreflight } from '@/lib/cors';
import { getLogger } from '@/lib/logger';
import { getAssetPools, isKnownAsset } from '@/lib/stellar-distributions';
import { rateLimit, rateLimitHeaders } from '@/lib/ratelimit';

const log = getLogger('api:stellar-pools');

const CDN_CACHE_HEADER = 'public, s-maxage=60, stale-while-revalidate=300';

export async function OPTIONS() {
  return publicPreflight();
}

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const limit = await rateLimit(request, { key: 'api:stellar', limit: 120, windowSec: 60 });
  if (!limit.success) {
    return publicJson({ error: 'Too many requests' }, { status: 429, headers: rateLimitHeaders(limit) });
  }

  const { slug } = await params;
  if (!isKnownAsset(slug)) {
    return publicJson({ error: 'Unknown asset' }, { status: 404, headers: rateLimitHeaders(limit) });
  }

  try {
    const pools = await getAssetPools(slug);
    return publicJson({ pools }, { headers: { 'Cache-Control': CDN_CACHE_HEADER, ...rateLimitHeaders(limit) } });
  } catch (error) {
    log.error('asset pools failed', error);
    return publicJson({ error: 'Error retrieving pools' }, { status: 500 });
  }
}
