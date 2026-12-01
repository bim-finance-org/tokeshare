// Shared plumbing for the /api/stellar/cctp/* routes: feature gate, rate
// limiting and a single error mapping, so each route file is just its logic.

import { NextResponse } from 'next/server';
import { CCTP_ENABLED } from '@/config/cctp';
import { getLogger } from '@/lib/logger';
import { rateLimit, rateLimitHeaders } from '@/lib/ratelimit';
import { CctpRequestError } from './transfers';

const log = getLogger('api:cctp');

export const jsonError = (message: string, status: number, extra?: Record<string, unknown>) =>
  NextResponse.json({ error: message, ...extra }, { status });

/**
 * Rate limit (per client IP), then require the feature flag. Returns a
 * response to send back when the request must stop here, null otherwise.
 */
export async function guard(
  request: Request,
  key: string,
  limit: number,
  windowSec: number,
): Promise<NextResponse | null> {
  const throttle = await rateLimit(request, { key: `api:cctp:${key}`, limit, windowSec });
  if (!throttle.success) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429, headers: rateLimitHeaders(throttle) });
  }
  if (!CCTP_ENABLED) return jsonError('The CCTP bridge is not enabled on this environment', 503);
  return null;
}

/** Our own refusals are user-facing; anything else is logged and hidden. */
export function handleError(scope: string, error: unknown): NextResponse {
  if (error instanceof CctpRequestError) {
    return jsonError(error.message, error.status, error.retryable ? { retryable: true } : undefined);
  }
  log.error(`${scope} failed`, error);
  return jsonError('Unexpected error', 500);
}
