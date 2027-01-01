import { readFileSync } from 'node:fs';

import { ExtensionBrokerError } from '@mgravey/loom-extension';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CodexModelCatalogueFetch } from '../src/chrome-contracts.js';
import { createCodexModelCatalogueListener } from '../src/model-catalogue.js';
import { COMPANION_VERSION } from '../src/model-client.js';

const request = {
  protocol: 'loom/codex-models-experimental',
  version: 1,
  type: 'listModels',
  requestId: 'models-1',
};
const envelope = { ...request, type: 'modelsResult' };
const failure = (code: string) => ({ ...envelope, ok: false, error: { code } });
const credential = { accessToken: 'test-access-token', expiresAt: 123_456 };
const account = 'test-account-id';

function fixture() {
  const authorizer = { assertAuthorized: vi.fn<() => void>() };
  const tokenService = {
    getAccessToken: vi.fn().mockResolvedValue(credential),
    getStatus: vi.fn().mockResolvedValue({ authenticated: true }),
  };
  const accountRoutingStore = { get: vi.fn().mockResolvedValue(account) };
  const fetchRequest = vi.fn<CodexModelCatalogueFetch>();
  const listener = createCodexModelCatalogueListener({
    providerId: 'openai/codex-experimental',
    authorizer,
    tokenService,
    accountRoutingStore,
    fetchRequest,
  });
  const reply = vi.fn();
  const send = (message: unknown = request) =>
    new Promise<unknown>((resolve) => {
      expect(
        listener(message, { origin: 'https://app.example' }, (value) => {
          reply(value);
          resolve(value);
        }),
      ).toBe(true);
    });
  return { send, reply, fetchRequest, tokenService, accountRoutingStore, authorizer };
}

describe('Codex model catalogue', () => {
  afterEach(() => vi.useRealTimers());

  it('identifies the installed Companion independently of the Codex catalogue version', () => {
    for (const file of ['manifest.json', 'package.json']) {
      const metadata: unknown = JSON.parse(
        readFileSync(new URL('../' + file, import.meta.url), 'utf8'),
      );
      expect(metadata).toMatchObject({ version: COMPANION_VERSION });
    }
  });

  it('uses fixed account-routed GET and exposes only visible, distinct models in provider order', async () => {
    const { send, fetchRequest, tokenService } = fixture();
    const listed = { visibility: 'list' };
    const catalogue = {
      account_id: account,
      models: [
        null,
        { slug: 'hidden', visibility: 'hide' },
        { slug: 'internal', visibility: 'none' },
        { slug: 'unspecified' },
        {
          ...listed,
          slug: 'z-2.0',
          display_name: '  Démo  ',
          base_instructions: 'x'.repeat(1024 * 1024),
        },
        { ...listed, slug: 'z-2.0', display_name: 'duplicate' },
        { ...listed, slug: 'first:choice_v1' },
        { ...listed, slug: 'n', display_name: 'bad\nlabel' },
        { ...listed, slug: 'q', display_name: 'x'.repeat(129) },
        { ...listed, slug: 'r', display_name: '  ' },
        { ...listed, slug: 's', display_name: account },
        { ...listed, slug: 't', display_name: 'Bearer ' + credential.accessToken },
        { ...listed, slug: credential.accessToken },
        { ...listed, slug: account },
        { ...listed, slug: '../path' },
        { ...listed, slug: 'has spaces' },
        { ...listed, slug: 'x'.repeat(129) },
        { ...listed, slug: 123 },
      ],
    };
    const bytes = new TextEncoder().encode(JSON.stringify(catalogue));
    const split = bytes.indexOf(0xc3) + 1;
    fetchRequest.mockResolvedValue({
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.slice(0, split));
          controller.enqueue(bytes.slice(split));
          controller.close();
        },
      }),
    });
    await expect(send()).resolves.toEqual({
      ...envelope,
      ok: true,
      models: [
        { id: 'z-2.0', label: 'Démo', reasoningEfforts: [] },
        { id: 'first:choice_v1', label: 'first:choice_v1', reasoningEfforts: [] },
        ...['n', 'q', 'r', 's', 't'].map((id) => ({ id, label: id, reasoningEfforts: [] })),
      ],
    });
    expect(tokenService.getAccessToken).toHaveBeenCalledWith('openai/codex-experimental');
    expect(fetchRequest).toHaveBeenCalledExactlyOnceWith(
      'https://chatgpt.com/backend-api/codex/models?client_version=0.180.0',
      {
        method: 'GET',
        headers: {
          Authorization: 'Bearer test-access-token',
          'ChatGPT-Account-ID': account,
          originator: 'loom_extension_experiment',
          version: `loom.js/${COMPANION_VERSION}`,
          Accept: 'application/json',
        },
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: expect.any(AbortSignal),
      },
    );
  });

  it('limits reasoning metadata to supported identifiers and a valid default for each model', async () => {
    const { send, fetchRequest } = fixture();
    const listed = { visibility: 'list' };
    fetchRequest.mockResolvedValue(
      Response.json({
        models: [
          {
            ...listed,
            slug: 'a',
            supported_reasoning_levels: [
              { effort: 'low', description: 'private' },
              { effort: 'high' },
              'high',
              { effort: 'xhigh' },
              null,
              'invalid',
              { effort: credential.accessToken },
            ],
            default_reasoning_level: 'high',
          },
          {
            ...listed,
            slug: 'b',
            supported_reasoning_levels: ['none', 'minimal'],
            default_reasoning_level: 'high',
          },
          { ...listed, slug: 'c', default_reasoning_level: 'medium' },
          {
            ...listed,
            slug: 'd',
            supported_reasoning_levels: [{ effort: 'invented' }],
            default_reasoning_level: account,
          },
          { slug: 'hidden', visibility: 'hide', default_reasoning_level: 'high' },
        ],
      }),
    );
    await expect(send()).resolves.toEqual({
      ...envelope,
      ok: true,
      models: [
        {
          id: 'a',
          label: 'a',
          reasoningEfforts: ['low', 'high', 'xhigh'],
          defaultReasoningEffort: 'high',
        },
        { id: 'b', label: 'b', reasoningEfforts: ['none', 'minimal'] },
        { id: 'c', label: 'c', reasoningEfforts: ['medium'], defaultReasoningEffort: 'medium' },
        { id: 'd', label: 'd', reasoningEfforts: [] },
      ],
    });
  });

  it('bounds the reply and preserves a valid empty result', async () => {
    const { send, fetchRequest } = fixture();
    const models = Array.from({ length: 270 }, (_, i) => ({
      visibility: 'list',
      slug: 'm' + String(i),
    }));
    fetchRequest
      .mockResolvedValueOnce(Response.json({ models }))
      .mockResolvedValueOnce(Response.json({ models: [] }));
    await expect(send()).resolves.toEqual({
      ...envelope,
      ok: true,
      models: models
        .slice(0, 256)
        .map(({ slug }) => ({ id: slug, label: slug, reasoningEfforts: [] })),
    });
    await expect(send()).resolves.toEqual({ ...envelope, ok: true, models: [] });
  });

  it('rejects malformed, oversized or caller-directed requests before reading credentials', async () => {
    const { send, fetchRequest, accountRoutingStore, tokenService } = fixture();
    for (const override of [
      { protocol: 'wrong' },
      { version: 2 },
      { type: 'generate' },
      { providerId: 'other' },
      { url: 'https://other.example' },
      { client_version: '0.2.2' },
      { headers: {} },
      { accountId: 'other' },
      { body: 'private' },
    ]) {
      await expect(send({ ...request, ...override })).resolves.toEqual(failure('INVALID_REQUEST'));
    }
    for (const requestId of ['', 3, 'bad id', 'x'.repeat(257), undefined]) {
      await expect(send({ ...request, requestId })).resolves.toEqual({
        ...failure('INVALID_REQUEST'),
        requestId: 'invalid-request',
      });
    }
    expect(accountRoutingStore.get).not.toHaveBeenCalled();
    expect(tokenService.getAccessToken).not.toHaveBeenCalled();
    expect(fetchRequest).not.toHaveBeenCalled();
  });

  it('stops before refresh without routing and reduces failures to safe codes', async () => {
    const { send, accountRoutingStore, fetchRequest, tokenService } = fixture();
    accountRoutingStore.get.mockResolvedValueOnce(undefined);
    await expect(send()).resolves.toEqual(failure('AUTHENTICATION_REQUIRED'));
    expect(tokenService.getAccessToken).not.toHaveBeenCalled();
    tokenService.getAccessToken.mockRejectedValueOnce(
      new ExtensionBrokerError('MISSING_CREDENTIAL', 'private'),
    );
    await expect(send()).resolves.toEqual(failure('AUTHENTICATION_REQUIRED'));
    tokenService.getAccessToken.mockRejectedValueOnce(
      new ExtensionBrokerError('REFRESH_FAILED', 'private'),
    );
    await expect(send()).resolves.toEqual(failure('UNAVAILABLE'));
    expect(fetchRequest).not.toHaveBeenCalled();
  });

  it('discards results after an account switch, sign-out or origin revocation', async () => {
    const { send, accountRoutingStore, fetchRequest, tokenService, authorizer } = fixture();
    accountRoutingStore.get.mockResolvedValueOnce(account).mockResolvedValueOnce('other');
    await expect(send()).resolves.toEqual(failure('AUTHENTICATION_REQUIRED'));
    expect(fetchRequest).not.toHaveBeenCalled();
    const catalogue = () => Response.json({ models: [{ visibility: 'list', slug: 'private' }] });
    fetchRequest.mockImplementationOnce(async () => {
      tokenService.getStatus.mockResolvedValueOnce({ authenticated: false });
      return catalogue();
    });
    await expect(send()).resolves.toEqual(failure('AUTHENTICATION_REQUIRED'));
    fetchRequest.mockImplementationOnce(async () => {
      authorizer.assertAuthorized.mockImplementation(() => {
        throw new ExtensionBrokerError('UNAUTHORIZED_ORIGIN', 'private');
      });
      return catalogue();
    });
    await expect(send()).resolves.toEqual(failure('UNAUTHORIZED_REQUEST'));
  });

  it('discards provider errors and malformed catalogue bodies', async () => {
    const { send, fetchRequest } = fixture();
    for (const status of [401, 403, 429, 500]) {
      const cancel = vi.fn();
      fetchRequest.mockResolvedValueOnce({ status, body: new ReadableStream({ cancel }) });
      await expect(send()).resolves.toEqual(
        failure(status < 429 ? 'AUTHENTICATION_REQUIRED' : 'UNAVAILABLE'),
      );
      expect(cancel).toHaveBeenCalledOnce();
    }
    for (const response of [
      new Response(null),
      new Response('private failure'),
      Response.json({ models: {} }),
      new Response(new Uint8Array([0xff])),
    ]) {
      fetchRequest.mockResolvedValueOnce(response);
      await expect(send()).resolves.toEqual(failure('UNAVAILABLE'));
    }
    fetchRequest.mockRejectedValueOnce(new Error('private network error'));
    await expect(send()).resolves.toEqual(failure('UNAVAILABLE'));
  });

  it.each([true, false])(
    'cancels oversized responses with declared length %s',
    async (declared) => {
      const { send, fetchRequest } = fixture();
      const cancel = vi.fn();
      const limit = 8 * 1024 * 1024;
      fetchRequest.mockResolvedValue({
        status: 200,
        headers: new Headers({ 'Content-Length': declared ? String(limit + 1) : '1' }),
        body: new ReadableStream({
          start(controller) {
            if (!declared) {
              controller.enqueue(new Uint8Array(limit));
              controller.enqueue(new Uint8Array(1));
            }
          },
          cancel,
        }),
      });
      await expect(send()).resolves.toEqual(failure('UNAVAILABLE'));
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it('times out a pending token refresh without starting a late GET', async () => {
    vi.useFakeTimers();
    const { send, reply, tokenService, fetchRequest } = fixture();
    tokenService.getAccessToken.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(credential), 16_000)),
    );
    const result = send();
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(result).resolves.toEqual(failure('UNAVAILABLE'));
    await vi.runAllTimersAsync();
    expect(fetchRequest).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledOnce();
  });

  it.each(['fetch', 'body'])('aborts a stalled %s and replies once', async (stage) => {
    vi.useFakeTimers();
    const { send, reply, fetchRequest } = fixture();
    const cancel = vi.fn();
    if (stage === 'fetch') fetchRequest.mockReturnValue(new Promise(() => undefined));
    else fetchRequest.mockResolvedValue({ status: 200, body: new ReadableStream({ cancel }) });
    const result = send();
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(result).resolves.toEqual(failure('UNAVAILABLE'));
    expect(fetchRequest.mock.calls[0]?.[1].signal.aborted).toBe(true);
    if (stage === 'body') expect(cancel).toHaveBeenCalledOnce();
    expect(reply).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
