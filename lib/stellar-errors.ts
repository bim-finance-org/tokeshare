// Maps RWA-token on-chain contract errors to readable messages. The token rejects
// non-compliant transfers with typed errors that surface in the thrown message as
// `Error(Contract, #NNN)`; we translate the codes we know about.

import { errorMessage } from '@/lib/error-message';

// Sale contract uses codes 1-7; the token uses 100+. No overlap, so a single map
// keyed by the numeric code is unambiguous.
const CONTRACT_ERROR_MESSAGES: Record<number, string> = {
  // sale contract
  2: 'Invalid amount.',
  3: 'Not enough inventory for this purchase.',
  5: 'The buyback desk is currently closed.',
  6: 'Insufficient buyback funds — please contact us.',
  // RWA token
  113: 'Address not authorized for this asset.',
  114: 'Address blocked by the issuer.',
  302: 'Your holdings are frozen.',
  303: 'Some of your shares are frozen.',
  1000: 'Trading is currently paused by the issuer.',
  // access control (role-gated admin calls such as allow_user)
  2000: 'The signing account does not hold the required role on this contract.',
};

/** Extracts a known contract error message from a thrown error, if any. */
export function parseContractError(error: unknown): string | undefined {
  const message = errorMessage(error, '');
  const match = message.match(/Error\(Contract,\s*#(\d+)\)/);
  if (!match) return undefined;
  return CONTRACT_ERROR_MESSAGES[Number(match[1])];
}

/** Best-effort human-readable message for any Stellar/contract error. */
export function toReadableStellarError(error: unknown): string {
  return parseContractError(error) ?? errorMessage(error);
}

// Token errors a swap can run into. The sale's codes are left out on purpose:
// a pool reuses small numbers for its own errors.
const TOKEN_ERROR_CODES = new Set([113, 114, 302, 303, 1000]);

/**
 * Readable message for a failed pool swap. A simulation error names the
 * contract that raised it: a token error is translated, anything raised by the
 * pool or its router is reported as a rejected swap with its code.
 */
export function toReadableSwapError(error: unknown, tokenId: string): string {
  const message = errorMessage(error, '');
  const raised = message.match(/contract:(C[A-Z2-7]{55})[^\n]*?Error\(Contract,\s*#(\d+)\)/);
  const code = Number((raised ?? message.match(/Error\(Contract,\s*#(\d+)\)/))?.at(-1));
  if (Number.isNaN(code)) return errorMessage(error);
  if (raised?.[1] === tokenId && TOKEN_ERROR_CODES.has(code)) return CONTRACT_ERROR_MESSAGES[code];
  return `The pool rejected the swap (error #${code}). The price may have moved beyond your tolerance: check the quote and try again.`;
}
