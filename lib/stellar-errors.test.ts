import { describe, expect, it } from 'vitest';
import { toReadableStellarError, toReadableSwapError } from './stellar-errors';

const TOKEN = 'CC2MTI3REEQUMDJYOLQHK4D6GPGSTGPZOWH3G75SECSOTOH7L7GGLG5O';
const PAIR = 'CB2EDQIP6FF7YDXEE46DALBCSXPQ2AWOAVW6GRQ4YR3CN7QJQ3WX7YFD';

/** Shape of a Soroban simulation error: the host error, then the diagnostic events. */
const simulationError = (contract: string, code: number) =>
  new Error(
    `HostError: Error(Contract, #${code})\n\nEvent log (newest first):\n` +
      `   0: [Diagnostic Event] contract:${contract}, topics:[error, Error(Contract, #${code})], data:"escalating error"\n` +
      `   1: [Diagnostic Event] topics:[fn_call, swap], data:[]`,
  );

describe('toReadableStellarError', () => {
  it('translates the sale and token codes it knows', () => {
    expect(toReadableStellarError(new Error('Error(Contract, #113)'))).toBe('Address not authorized for this asset.');
    expect(toReadableStellarError(new Error('Error(Contract, #5)'))).toBe('The buyback desk is currently closed.');
    expect(toReadableStellarError(new Error('network down'))).toBe('network down');
  });
});

describe('toReadableSwapError', () => {
  it('translates an error raised by the asset token', () => {
    expect(toReadableSwapError(simulationError(TOKEN, 113), TOKEN)).toBe('Address not authorized for this asset.');
    expect(toReadableSwapError(simulationError(TOKEN, 1000), TOKEN)).toBe('Trading is currently paused by the issuer.');
  });

  it('never reads a pool error as a token or sale error, even with the same number', () => {
    for (const code of [113, 5, 2]) {
      const message = toReadableSwapError(simulationError(PAIR, code), TOKEN);
      expect(message).toContain(`error #${code}`);
      expect(message).toContain('pool rejected the swap');
    }
  });

  it('reports a contract error without a named contract as a rejected swap', () => {
    expect(toReadableSwapError(new Error('Error(Contract, #113)'), TOKEN)).toContain('pool rejected the swap');
  });

  it('passes other errors through', () => {
    expect(toReadableSwapError(new Error('Too many requests'), TOKEN)).toBe('Too many requests');
  });
});
