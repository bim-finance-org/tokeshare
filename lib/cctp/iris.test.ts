import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IrisError, fetchIrisMessages, isAttested } from './iris';

const HASH = '0x968c4c56833d8cc7d46e6454b68ae3bff989ffed4660ed57364378a8c2ad03ac';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Shape Iris returns for a Stellar-bound message: decoded address fields are null. */
const COMPLETE = {
  attestation: '0x1dfbb77c986f24b1',
  message: '0x00000001000000060000001b',
  eventNonce: '0x84075ad772f661852fdfa9275d32abcd982cc3153b2d59913065e2e4a7e87509',
  cctpVersion: 2,
  status: 'complete',
  decodedMessage: { sourceDomain: '6', destinationDomain: '27', recipient: null, destinationCaller: null },
  delayReason: null,
};

const PENDING = {
  attestation: 'PENDING',
  message: '0x',
  eventNonce: '0x',
  cctpVersion: 2,
  status: 'pending_confirmations',
  decodedMessage: null,
  delayReason: null,
};

describe('fetchIrisMessages', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const fast = { retryDelayMs: 0 };

  it('queries the production host by source domain and burn hash', async () => {
    fetchMock.mockResolvedValue(json({ messages: [COMPLETE] }));
    await fetchIrisMessages('mainnet', 6, HASH);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://iris-api.circle.com/v2/messages/6?transactionHash=${HASH}`);
    expect(init.method).toBe('GET');
    // Public API: no credentials of ours must ever be attached.
    expect(Object.keys(init.headers as Record<string, string>)).toEqual(['accept']);
  });

  it('queries the sandbox host on testnet', async () => {
    fetchMock.mockResolvedValue(json({ messages: [] }));
    await fetchIrisMessages('testnet', 6, HASH);
    expect(fetchMock.mock.calls[0]![0]).toBe(
      `https://iris-api-sandbox.circle.com/v2/messages/6?transactionHash=${HASH}`,
    );
  });

  it('returns an attested message with its bytes and signatures', async () => {
    fetchMock.mockResolvedValue(json({ messages: [COMPLETE] }));
    const messages = await fetchIrisMessages('mainnet', 6, HASH);
    expect(messages).toEqual([
      {
        status: 'complete',
        message: COMPLETE.message,
        attestation: COMPLETE.attestation,
        eventNonce: COMPLETE.eventNonce,
        cctpVersion: 2,
        delayReason: null,
      },
    ]);
    expect(isAttested(messages![0]!)).toBe(true);
  });

  it('reports a pending burn without bytes or attestation', async () => {
    fetchMock.mockResolvedValue(json({ messages: [PENDING] }));
    const messages = await fetchIrisMessages('mainnet', 6, HASH);
    expect(messages).toEqual([
      {
        status: 'pending_confirmations',
        message: null,
        attestation: null,
        eventNonce: null,
        cctpVersion: 2,
        delayReason: null,
      },
    ]);
    expect(isAttested(messages![0]!)).toBe(false);
  });

  it('never calls a message complete while its attestation is missing', async () => {
    fetchMock.mockResolvedValue(json({ messages: [{ ...COMPLETE, attestation: 'PENDING' }] }));
    const messages = await fetchIrisMessages('mainnet', 6, HASH);
    expect(messages![0]!.status).toBe('pending_confirmations');
    expect(isAttested(messages![0]!)).toBe(false);
  });

  it('keeps the delay reason Circle gives', async () => {
    fetchMock.mockResolvedValue(json({ messages: [{ ...PENDING, delayReason: 'insufficient_fee' }] }));
    const messages = await fetchIrisMessages('mainnet', 6, HASH);
    expect(messages![0]!.delayReason).toBe('insufficient_fee');
  });

  it('returns null for a transaction Iris does not know yet', async () => {
    fetchMock.mockResolvedValue(json({ error: 'Message not found for provided parameters' }, 404));
    expect(await fetchIrisMessages('mainnet', 6, HASH)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a rate limit, a server error and a network failure', async () => {
    fetchMock
      .mockResolvedValueOnce(json({}, 429))
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce(json({ messages: [COMPLETE] }));
    const messages = await fetchIrisMessages('mainnet', 6, HASH, fast);
    expect(messages).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('gives up after the retries with the last failure', async () => {
    fetchMock.mockResolvedValue(json({}, 503));
    await expect(fetchIrisMessages('mainnet', 6, HASH, fast)).rejects.toMatchObject({ name: 'IrisError', status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error('timeout'));
    await expect(fetchIrisMessages('mainnet', 6, HASH, { retries: 1, retryDelayMs: 0 })).rejects.toMatchObject({
      status: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry a client error', async () => {
    fetchMock.mockResolvedValue(json({ code: 400, message: 'Bad request.' }, 400));
    await expect(fetchIrisMessages('mainnet', 6, HASH, fast)).rejects.toBeInstanceOf(IrisError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects an unexpected body', async () => {
    fetchMock.mockResolvedValue(json({ nope: true }));
    await expect(fetchIrisMessages('mainnet', 6, HASH, fast)).rejects.toMatchObject({ status: 502 });
  });

  it('refuses a malformed hash or domain before any request', async () => {
    await expect(fetchIrisMessages('mainnet', 6, '0x1234')).rejects.toMatchObject({ status: 400 });
    await expect(fetchIrisMessages('mainnet', 6, `${HASH}&nonce=1`)).rejects.toMatchObject({ status: 400 });
    await expect(fetchIrisMessages('mainnet', -1, HASH)).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
