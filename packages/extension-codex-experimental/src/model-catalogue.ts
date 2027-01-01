import {
  ExtensionBrokerError,
  type ChromeExternalMessageListener,
  type ChromeMessageSender,
  type ExtensionTokenService,
  type OriginAuthorizer,
} from '@mgravey/loom-extension';

import type { CodexAccountRoutingStore } from './account-routing.js';
import type { CodexModelCatalogueFetch } from './chrome-contracts.js';
import {
  codexModelHeaders,
  isCodexReasoningEffort,
  type CodexReasoningEffort,
} from './model-client.js';

export const CODEX_MODELS_PROTOCOL = 'loom/codex-models-experimental';
export const CODEX_MODELS_VERSION = 1;
// Codex filters the catalogue by client compatibility. Pin the schema we parse
// separately from Companion's release number, which identifies Loom in headers.
const CODEX_CATALOGUE_VERSION = '0.180.0';
const MODELS_URL =
  'https://chatgpt.com/backend-api/codex/models?client_version=' + CODEX_CATALOGUE_VERSION;
const REQUEST_ID = /^[a-zA-Z0-9._:-]{1,256}$/u;
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const MAXIMUM_MODELS = 256;
const MAXIMUM_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

interface CatalogueOptions {
  readonly providerId: string;
  readonly authorizer: OriginAuthorizer;
  readonly tokenService: Pick<ExtensionTokenService, 'getAccessToken' | 'getStatus'>;
  readonly accountRoutingStore: Pick<CodexAccountRoutingStore, 'get'>;
  readonly fetchRequest: CodexModelCatalogueFetch;
}

interface Model {
  readonly id: string;
  readonly label: string;
  readonly reasoningEfforts: readonly CodexReasoningEffort[];
  readonly defaultReasoningEffort?: CodexReasoningEffort;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isCodexModelCatalogueRequest(value: unknown): value is Readonly<
  Record<string, unknown>
> & {
  readonly protocol: typeof CODEX_MODELS_PROTOCOL;
} {
  return isRecord(value) && value.protocol === CODEX_MODELS_PROTOCOL;
}

// Only forward known identifiers. Descriptions can contain provider-specific text.
function reasoningOptions(entry: Readonly<Record<string, unknown>>) {
  const efforts = new Set<CodexReasoningEffort>();
  const levels = entry.supported_reasoning_levels;
  if (Array.isArray(levels)) {
    for (const preset of levels.slice(0, 32)) {
      const effort: unknown = isRecord(preset) ? preset.effort : preset;
      if (isCodexReasoningEffort(effort)) efforts.add(effort);
    }
  }
  const preferred = entry.default_reasoning_level;
  if (isCodexReasoningEffort(preferred) && efforts.size === 0) efforts.add(preferred);
  return {
    reasoningEfforts: [...efforts],
    ...(isCodexReasoningEffort(preferred) && efforts.has(preferred)
      ? { defaultReasoningEffort: preferred }
      : {}),
  };
}

function visibleModels(value: unknown, accountId: string, token: string): readonly Model[] {
  if (!isRecord(value) || !Array.isArray(value.models)) throw new Error('Invalid catalogue.');
  const models: Model[] = [];
  const seen = new Set<string>();
  const isPrivate = (text: string) => text.includes(accountId) || text.includes(token);
  for (const entry of value.models) {
    if (!isRecord(entry) || entry.visibility !== 'list') continue;
    const id = entry.slug;
    if (typeof id !== 'string' || !MODEL_ID.test(id) || seen.has(id) || isPrivate(id)) continue;
    const name = entry.display_name;
    const label =
      typeof name === 'string' &&
      name.length <= 128 &&
      !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name) &&
      !isPrivate(name)
        ? name.trim() || id
        : id;
    models.push({ id, label, ...reasoningOptions(entry) });
    seen.add(id);
    if (models.length === MAXIMUM_MODELS) break;
  }
  return models;
}

// Metadata can include lengthy instructions. Bound the decoded stream even with compression
// or a missing Content-Length, and never pass the raw response to the page.
async function readCatalogue(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<unknown> {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let json = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAXIMUM_BYTES) throw new Error('Catalogue too large.');
      json += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(json + decoder.decode()) as unknown;
  } catch (error) {
    if (!signal.aborted) cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

async function listModels(
  options: CatalogueOptions,
  sender: ChromeMessageSender,
  signal: AbortSignal,
): Promise<readonly Model[]> {
  const { authorizer, accountRoutingStore, tokenService, providerId } = options;
  await authorizer.assertAuthorized(sender);
  signal.throwIfAborted();
  const accountId = await accountRoutingStore.get();
  if (accountId === undefined) throw new ExtensionBrokerError('MISSING_CREDENTIAL', 'Signed out.');
  signal.throwIfAborted();
  const { accessToken } = await tokenService.getAccessToken(providerId);

  // The user can revoke the grant, sign out, or switch accounts during refresh or download.
  async function checkAccess(): Promise<void> {
    signal.throwIfAborted();
    const [status, currentAccount] = await Promise.all([
      tokenService.getStatus(providerId),
      accountRoutingStore.get(),
      authorizer.assertAuthorized(sender),
    ]);
    if (!status.authenticated || currentAccount !== accountId) {
      throw new ExtensionBrokerError('MISSING_CREDENTIAL', 'Authorization changed.');
    }
    signal.throwIfAborted();
  }

  await checkAccess();
  const response = await options.fetchRequest(MODELS_URL, {
    method: 'GET',
    headers: { ...codexModelHeaders(accessToken, accountId), Accept: 'application/json' },
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    signal,
  });
  if (
    signal.aborted ||
    response.status !== 200 ||
    response.body === null ||
    Number(response.headers?.get('Content-Length')) > MAXIMUM_BYTES
  ) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403) {
      throw new ExtensionBrokerError('MISSING_CREDENTIAL', 'Authorization required.');
    }
    throw new Error('Catalogue unavailable.');
  }
  const models = visibleModels(await readCatalogue(response.body, signal), accountId, accessToken);
  await checkAccess();
  return models;
}

function failureCode(error: unknown) {
  if (error instanceof ExtensionBrokerError) {
    if (error.code === 'UNAUTHORIZED_ORIGIN') return 'UNAUTHORIZED_REQUEST';
    if (error.code === 'MISSING_CREDENTIAL') return 'AUTHENTICATION_REQUIRED';
  }
  return 'UNAVAILABLE';
}

export function createCodexModelCatalogueListener(
  options: CatalogueOptions,
): ChromeExternalMessageListener {
  return (message, sender, sendResponse) => {
    const requestId =
      isRecord(message) &&
      typeof message.requestId === 'string' &&
      REQUEST_ID.test(message.requestId)
        ? message.requestId
        : undefined;
    const envelope = {
      protocol: CODEX_MODELS_PROTOCOL,
      version: CODEX_MODELS_VERSION,
      type: 'modelsResult',
      requestId: requestId ?? 'invalid-request',
    };
    if (
      requestId === undefined ||
      !isCodexModelCatalogueRequest(message) ||
      message.version !== CODEX_MODELS_VERSION ||
      message.type !== 'listModels' ||
      Object.keys(message).length !== 4 ||
      !['protocol', 'version', 'type', 'requestId'].every((key) => Object.hasOwn(message, key))
    ) {
      sendResponse({ ...envelope, ok: false, error: { code: 'INVALID_REQUEST' } });
      return true;
    }

    // Bound the entire request, including a shared token refresh that cannot be cancelled.
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Catalogue timeout.'));
      }, TIMEOUT_MS);
    });
    void Promise.race([listModels(options, sender, controller.signal), deadline])
      .finally(() => clearTimeout(timer))
      .then(
        (models) => sendResponse({ ...envelope, ok: true, models }),
        (error: unknown) =>
          sendResponse({ ...envelope, ok: false, error: { code: failureCode(error) } }),
      );
    return true;
  };
}
