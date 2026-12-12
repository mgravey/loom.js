import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, type Page } from '@playwright/test';
import { build } from 'tsup';

import { browserOrigin, openBuiltEsmHarness, workspaceRoot } from './built-esm-harness.js';

// Exercise the real workbench against the auth contract, without provider requests,
// credentials, popups, or a test-only authentication hook in production code.
const clientFixture = `
import { OpenAIResponsesModelError } from '@mgravey/loom-model-openai-responses';
export class ChatGPTDirectError extends OpenAIResponsesModelError {
  constructor(message) { super('PROVIDER_ERROR', message); }
}
export function createChatGPTDirectClient() {
  const calls = { signIns: [], discoveries: 0, generations: 0, gesture: false };
  globalThis.chatgptFixtureCalls = calls;
  const accounts = location.search.includes('empty-accounts') ? [] :
    [{ id: 'registration-a', label: 'Saved account (oaiapp_fixture_registration)' }];
  const status = { supported: !location.search.includes('unsupported'), authenticated: false,
    planEnabled: false, accounts, notice: location.search.includes('actionable-notice')
      ? 'Saved accounts could not be loaded.' : 'Local browser sign-in is experimental.' };
  let complete;
  let reject;
  globalThis.finishChatGPTFixture = (planEnabled = true) => complete?.(planEnabled);
  return {
    getStatus: () => ({ ...status }),
    signIn(accountId) {
      calls.gesture = navigator.userActivation.isActive;
      calls.signIns.push(accountId ?? 'new');
      if (location.search.includes('popup-blocked'))
        return Promise.reject(new ChatGPTDirectError('Allow popups for this site, then continue with ChatGPT.'));
      return new Promise((resolve, rejectSignIn) => {
        reject = rejectSignIn;
        complete = (planEnabled) => {
          status.authenticated = true;
          status.planEnabled = planEnabled;
          status.activeAccountId = accountId ?? 'registration-b';
          status.accountLabel = accountId ? 'Saved account' : '<img src=x onerror=alert(1)>';
          if (!accounts.some(a => a.id === status.activeAccountId))
            accounts.push({ id: status.activeAccountId, label: status.accountLabel });
          resolve();
        };
      });
    },
    cancelSignIn() { reject?.(new Error('Cancelled')); reject = undefined; complete = undefined; },
    async signOut() { status.authenticated = false; status.planEnabled = false; return { revoked: false }; },
    async listModels() { calls.discoveries++; return [
      { slug: 'same-model', displayName: 'Fixture model' },
      { slug: 'other-model', displayName: 'Other fixture model' }
    ]; },
    transport: { async send(request) {
      calls.generations++;
      if (!location.search.includes('generation-fixture')) throw new Error('No model calls permitted');
      globalThis.chatgptFixtureRequest = JSON.parse(request.body);
      await new Promise((resolve, reject) => {
        globalThis.finishGenerationFixture = resolve;
        request.signal?.onCancel(() => reject(new Error('Cancelled fixture')));
      });
      return { status: 200, contentType: 'application/json', body: JSON.stringify({
        id: 'fixture-response', status: 'completed',
        output: [{ type: 'message', role: 'assistant',
          content: [{ type: 'output_text', text: 'Synthetic browser response.' }] }]
      }) };
    } },
    dispose() {},
  };
}
`;
let temporaryDirectory: string;
let workbenchBundle: string;

test.beforeAll(async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), 'loom-chatgpt-ui-'));
  await build({
    config: false,
    entry: [join(workspaceRoot, 'packages/example-codex-experimental/src/main.ts')],
    outDir: temporaryDirectory,
    tsconfig: join(workspaceRoot, 'packages/example-codex-experimental/tsconfig.build.json'),
    format: ['esm'],
    platform: 'browser',
    target: 'es2022',
    splitting: false,
    silent: true,
    noExternal: ['marked', /^highlight[.]js/u, /^@mgravey\/loom-/],
    esbuildPlugins: [
      {
        name: 'browser-auth-contract-fixture',
        setup(builder) {
          builder.onResolve({ filter: /\/chatgpt-direct\.js$/ }, () => ({
            path: 'auth-fixture',
            namespace: 'fixture',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
            contents: clientFixture,
            loader: 'js',
            resolveDir: join(workspaceRoot, 'packages/example-codex-experimental/src'),
          }));
        },
      },
    ],
  });
  workbenchBundle = await readFile(join(temporaryDirectory, 'main.js'), 'utf8');
});

test.afterAll(async () => {
  if (temporaryDirectory !== undefined)
    await rm(temporaryDirectory, { recursive: true, force: true });
});

async function openWorkbench(page: Page, query = ''): Promise<void> {
  await page.addInitScript(() => {
    const host = globalThis as typeof globalThis & { extensionCalls: number };
    host.extensionCalls = 0;
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      value: {
        runtime: {
          connect() {
            host.extensionCalls++;
            throw new Error('Unexpected extension call');
          },
          sendMessage() {
            host.extensionCalls++;
            throw new Error('Unexpected extension call');
          },
        },
      },
    });
  });
  await openBuiltEsmHarness(page);
  await page.route('**/example-codex-experimental/dist/main.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: workbenchBundle,
    }),
  );
  await page.goto(`${browserOrigin}/example-codex-experimental/workbench.html${query}`);
}
async function finishLogin(page: Page, planEnabled = true): Promise<void> {
  await page.evaluate((enabled) => {
    (
      globalThis as typeof globalThis & { finishChatGPTFixture: (enabled: boolean) => void }
    ).finishChatGPTFixture(enabled);
  }, planEnabled);
}
async function calls(page: Page) {
  return page.evaluate(
    () =>
      (
        globalThis as typeof globalThis & {
          chatgptFixtureCalls: {
            signIns: string[];
            discoveries: number;
            generations: number;
            gesture: boolean;
          };
        }
      ).chatgptFixtureCalls,
  );
}

test('browser account login stays in direct mode, requires consent, and never invokes a model automatically', async ({
  page,
}) => {
  await openWorkbench(page);
  await expect(page.locator('#model-provider')).toHaveCount(0);
  await expect(page.locator('#extension-id-settings')).toHaveCount(0);
  await expect(page.locator('#codex-connection-settings')).toHaveCount(0);
  await expect(page.locator('#local-model-connection-settings')).toHaveCount(0);
  await page.locator('#open-settings').click();
  await page.locator('#account-tab').click();
  await expect(page.locator('#chatgpt-direct-settings')).toBeVisible();
  await expect(page.locator('#chatgpt-sign-out')).toBeHidden();
  await expect(page.locator('#chatgpt-account')).not.toContainText('oaiapp');
  await expect(page.locator('#run')).toBeDisabled();
  await page.getByRole('button', { name: 'Continue with ChatGPT' }).click();
  await expect(page.locator('#model')).toBeDisabled();
  await expect(page.locator('#chatgpt-account')).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Cancel sign-in' })).toBeVisible();
  await finishLogin(page);
  await expect(page.locator('#chatgpt-status')).toContainText('<img src=x onerror=alert(1)>');
  await expect(page.locator('#chatgpt-status img')).toHaveCount(0);
  await expect(page.locator('#chatgpt-plan-confirmation')).toBeVisible();
  await expect(page.locator('#run')).toBeEnabled();
  await page.locator('#available-models').selectOption('chatgpt-direct:other-model');
  await expect(page.locator('#model-provider')).toHaveCount(0);
  await expect(page.locator('#model')).toHaveValue('other-model');
  expect(await calls(page)).toEqual({
    signIns: ['new'],
    discoveries: 1,
    generations: 0,
    gesture: true,
  });
  expect(
    await page.evaluate(
      () => (globalThis as typeof globalThis & { extensionCalls: number }).extensionCalls,
    ),
  ).toBe(0);
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await page.locator('#open-settings').click();
  await page.locator('#account-tab').click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.locator('#run')).toBeDisabled();
  await expect(page.locator('#chatgpt-status')).toContainText(
    'Provider revocation could not be confirmed',
  );
  await page.getByRole('button', { name: 'Continue with ChatGPT' }).click();
  await finishLogin(page);
  await expect(page.locator('#chatgpt-sign-in')).toBeEnabled();
  await expect(page.locator('#chatgpt-plan-confirmation')).toBeHidden();
  await expect(page.locator('#run')).toBeEnabled();
  await page.reload();
  await expect(page.locator('#run')).toBeDisabled();
  await expect(page.locator('#chatgpt-plan-confirmation')).toBeHidden();
});

test('saved account login, cancelled login and missing plan consent leave generation disabled', async ({
  page,
}) => {
  await openWorkbench(page);
  await page.locator('#open-settings').click();
  await page.locator('#account-tab').click();
  await page.locator('#chatgpt-account').selectOption('registration-a');
  await page.getByRole('button', { name: 'Continue with ChatGPT' }).click();
  await page.getByRole('button', { name: 'Cancel sign-in' }).click();
  await expect(page.locator('#chatgpt-status')).toHaveText('ChatGPT login cancelled.');
  await expect(page.locator('#chatgpt-sign-in')).toBeEnabled();
  await expect(page.locator('#run')).toBeDisabled();
  await page.getByRole('button', { name: 'Continue with ChatGPT' }).click();
  await finishLogin(page, false);
  await expect(page.locator('#chatgpt-status')).toContainText('plan is not enabled');
  await expect(page.locator('#run')).toBeDisabled();
  await expect(page.locator('#chatgpt-plan-confirmation')).toBeHidden();
  expect(await calls(page)).toMatchObject({
    signIns: ['registration-a', 'registration-a'],
    discoveries: 0,
    generations: 0,
  });
});

for (const legacyProvider of [
  undefined,
  'codex-experimental',
  'openai-compatible-responses',
  'unknown',
]) {
  test(`always uses ChatGPT with legacy query/storage provider ${legacyProvider ?? 'absent'}`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem('loom.model-provider', 'openai-compatible-responses');
      localStorage.setItem('loom.chrome-extension-id', 'a'.repeat(32));
      localStorage.setItem('loom.local-model.model', 'legacy-server-only');
      localStorage.setItem('loom.local-model.connection-id', 'old-server');
      localStorage.setItem('loom.local-model.api-key', 'obsolete-fixture-key');
      sessionStorage.setItem('loom.codex-model-transport.' + 'a'.repeat(32), 'relay');
    });
    await openWorkbench(
      page,
      legacyProvider === undefined
        ? ''
        : `?provider=${legacyProvider}&extensionId=${'b'.repeat(32)}`,
    );
    await expect(
      page.locator('#model-provider, #extension-id, #connect-local-model, #check-auth, #logout'),
    ).toHaveCount(0);
    await page.locator('#open-settings').click();
    await page.locator('#account-tab').click();
    await expect(page.locator('#chatgpt-direct-settings')).toBeVisible();
    await expect(page.locator('#model')).toHaveValue('');
    await expect(page.locator('#transport-status')).toHaveAttribute('data-mode', 'direct');
    expect(await page.evaluate(() => localStorage.getItem('loom.local-model.api-key'))).toBeNull();
    await expect(page.locator('#chatgpt-sign-out')).toBeHidden();
    await expect(page.locator('#run')).toBeDisabled();
    expect(await calls(page)).toMatchObject({ signIns: [], discoveries: 0, generations: 0 });
    expect(
      await page.evaluate(
        () => (globalThis as typeof globalThis & { extensionCalls: number }).extensionCalls,
      ),
    ).toBe(0);
    await page.locator('#chatgpt-sign-in').click();
    await finishLogin(page);
    await expect(page.locator('#available-models')).toHaveValue('chatgpt-direct:same-model');
    await expect(page.locator('#run')).toBeEnabled();
    expect(
      await page.evaluate(
        () => (globalThis as typeof globalThis & { extensionCalls: number }).extensionCalls,
      ),
    ).toBe(0);
  });
}

test('shows account selection only after an account is saved', async ({ page }) => {
  await openWorkbench(page, '?empty-accounts');
  await page.locator('#open-settings').click();
  await page.locator('#account-tab').click();
  await expect(page.locator('#chatgpt-account')).toBeHidden();
  await expect(page.locator('#chatgpt-sign-out')).toBeHidden();
  await page.locator('#chatgpt-sign-in').click();
  await finishLogin(page);
  await page.locator('#open-settings').click();
  await page.locator('#account-tab').click();
  await expect(page.locator('#chatgpt-account')).toBeVisible();
  await expect(page.locator('#chatgpt-sign-out')).toBeVisible();
  await page.locator('#chatgpt-sign-out').click();
  await expect(page.locator('#chatgpt-sign-out')).toBeHidden();
  await expect(page.locator('#chatgpt-account')).toBeVisible();
});

test('unsupported browser origin directs the user to the local test and cannot claim authentication', async ({
  page,
}) => {
  await openWorkbench(page, '?provider=chatgpt-direct&unsupported');
  await page.locator('#open-settings').click();
  await page.locator('#account-tab').click();
  await expect(page.locator('#chatgpt-sign-in')).toBeDisabled();
  await expect(page.locator('#run')).toBeDisabled();
  await expect(page.locator('#chatgpt-local-only')).toBeVisible();
  await expect(page.getByRole('link', { name: 'local workbench' })).toHaveAttribute(
    'href',
    'http://127.0.0.1:4174/example-codex-experimental/workbench.html',
  );
  await expect(page.locator('#chatgpt-status')).toContainText(
    'Sign-in is unavailable on this origin.',
  );
  expect(await calls(page)).toMatchObject({ signIns: [], discoveries: 0, generations: 0 });
});

test('production bundle exposes the local-only account panel on an unsupported origin', async ({
  page,
}) => {
  await openBuiltEsmHarness(page);
  await page.goto(
    `${browserOrigin}/example-codex-experimental/workbench.html?provider=chatgpt-direct`,
  );
  await page.locator('#open-settings').click();
  await page.locator('#account-tab').click();
  await expect(page.locator('#chatgpt-direct-settings')).toBeVisible();
  await expect(page.locator('#chatgpt-sign-in')).toBeDisabled();
  await expect(page.locator('#chatgpt-local-only')).toBeVisible();
  await expect(page.locator('#extension-id-settings')).toHaveCount(0);
  await expect(page.locator('#run')).toBeDisabled();
});

test('explicit synthetic generation uses the browser transport and locks connection controls', async ({
  page,
}) => {
  await openWorkbench(page, '?provider=chatgpt-direct&generation-fixture');
  await page.locator('#open-settings').click();
  await page.locator('#account-tab').click();
  await page.locator('#chatgpt-sign-in').click();
  await finishLogin(page);
  await page.locator('#project-options').click();
  await page.locator('#temporary-project').click();
  await expect(page.locator('#new-project')).toBeHidden();
  await page.locator('#thinking-level').selectOption('high');
  await page.locator('#prompt').fill('Synthetic fixture request');
  await page.locator('#run').click();
  await expect.poll(async () => (await calls(page)).generations).toBe(1);
  await expect(page.locator('#chatgpt-sign-out')).toBeDisabled();
  await expect(page.locator('#chatgpt-account')).toBeDisabled();
  await expect(page.locator('#available-models')).toBeDisabled();
  await expect(page.locator('#run')).toBeDisabled();
  expect(
    await page.evaluate(
      () =>
        (
          globalThis as typeof globalThis & {
            chatgptFixtureRequest: unknown;
          }
        ).chatgptFixtureRequest,
    ),
  ).toMatchObject({ model: 'same-model', reasoning: { effort: 'high' } });
  await page.evaluate(() =>
    (
      globalThis as typeof globalThis & {
        finishGenerationFixture: () => void;
      }
    ).finishGenerationFixture(),
  );
  await expect(page.locator('#status')).toHaveText('Run complete.');
  await expect(page.locator('#log')).toContainText('Synthetic browser response.');
  await expect(page.locator('#chatgpt-sign-out')).toBeEnabled();
  await expect(page.locator('#model-provider')).toHaveCount(0);
  expect(
    await page.evaluate(
      () =>
        (
          globalThis as typeof globalThis & {
            extensionCalls: number;
          }
        ).extensionCalls,
    ),
  ).toBe(0);
});

test('preserves actionable safe authentication errors', async ({ page }) => {
  await openWorkbench(page, '?provider=chatgpt-direct&popup-blocked');
  await page.locator('#open-settings').click();
  await page.locator('#account-tab').click();
  await page.locator('#chatgpt-sign-in').click();
  await expect(page.locator('#status')).toBeHidden();
  await expect(page.locator('#chatgpt-status')).toBeHidden();
  await expect(page.locator('#chatgpt-error')).toHaveText(
    'ChatGPT sign-in failed: Allow popups for this site, then continue with ChatGPT.',
  );
  await expect(page.locator('#chatgpt-error')).toBeInViewport();
  await expect(page.locator('#chatgpt-sign-in')).toBeEnabled();
  await expect(page.locator('#run')).toBeDisabled();
});

async function installWorkspacePicker(page: Page, legacy = false): Promise<void> {
  await page.addInitScript((withLegacy) => {
    const host = globalThis as typeof globalThis & { pickerMode?: string };
    Object.defineProperty(globalThis, 'showDirectoryPicker', {
      configurable: true,
      value: async (options: { mode?: string }) => {
        host.pickerMode = options.mode ?? '';
        const root = await navigator.storage.getDirectory();
        const workspace = await root.getDirectoryHandle('chatgpt-workbench-fixture', {
          create: true,
        });
        const source = await workspace.getFileHandle('source.txt', { create: true });
        if ((await source.getFile()).size === 0) {
          const writer = await source.createWritable();
          await writer.write('Original workspace text');
          await writer.close();
        }
        if (withLegacy) {
          const loom = await workspace.getDirectoryHandle('.loom', { create: true });
          const conversations = await loom.getDirectoryHandle('conversations', { create: true });
          const file = await conversations.getFileHandle('conversation-legacy.json', {
            create: true,
          });
          if ((await file.getFile()).size === 0) {
            const writer = await file.createWritable();
            await writer.write(
              JSON.stringify({
                version: 3,
                id: 'conversation-legacy',
                title: 'Legacy server history',
                modelProvider: 'openai-compatible-responses',
                model: 'server-only-model',
                connectionId: 'legacy-server',
                createdAt: 1,
                updatedAt: 2,
                transcript: [
                  { role: 'user', content: 'Keep the earlier request' },
                  { role: 'assistant', content: 'Keep the earlier answer' },
                ],
              }),
            );
            await writer.close();
          }
        }
        return workspace;
      },
    });
  }, legacy);
}

test('edits files and manages conversations before sign-in while enforcing read-only access', async ({
  page,
}) => {
  await installWorkspacePicker(page);
  await openWorkbench(page, '?empty-accounts');
  page.on('dialog', (dialog) => void dialog.accept());
  await page.locator('#project-options').click();
  await page.locator('#open-workspace').click();
  await expect(page.locator('#file-list')).toContainText('source.txt');
  expect(
    await page.evaluate(
      () => (globalThis as typeof globalThis & { pickerMode?: string }).pickerMode,
    ),
  ).toBe('readwrite');
  await page.locator('#new-conversation').click();
  await expect(page.locator('#conversation-list button')).toHaveCount(1);
  await expect(page.locator('#model')).toHaveValue('');
  await page.locator('#file-list button').filter({ hasText: 'source.txt' }).click();
  await expect(page.locator('#editor')).toHaveValue('Original workspace text');
  await expect(page.locator('#toggle-tools')).toBeVisible();
  await page.locator('#toggle-tools').click();
  await expect(page.locator('#editor')).toBeHidden();
  await page.locator('#toggle-tools').click();
  await expect(page.locator('#editor')).toBeVisible();
  await page.locator('#editor').fill('Saved workspace text');
  await page.locator('#save-file').click();
  await expect(page.locator('#status')).toHaveText('source.txt saved.');
  await page.locator('#project-options').click();
  await page.locator('#open-workspace').click();
  await page.locator('#file-list button').filter({ hasText: 'source.txt' }).click();
  await expect(page.locator('#editor')).toHaveValue('Saved workspace text');
  await expect(page.locator('#conversation-list button')).toHaveCount(1);
  await page.locator('#open-settings').click();
  await page.locator('#workspace-tab').click();
  await page.locator('#allow-write').uncheck();
  await page.locator('#close-settings').click();
  await page.locator('#project-options').click();
  await page.locator('#open-workspace').click();
  await page.locator('#file-list button').filter({ hasText: 'source.txt' }).click();
  expect(
    await page.evaluate(
      () => (globalThis as typeof globalThis & { pickerMode?: string }).pickerMode,
    ),
  ).toBe('read');
  for (const selector of ['#save-file', '#new-conversation', '#delete-conversation', '#clean-loom'])
    await expect(page.locator(selector)).toBeDisabled();
  await page.locator('#open-settings').click();
  await page.locator('#workspace-tab').click();
  await page.locator('#allow-write').check();
  await page.locator('#close-settings').click();
  await page.locator('#project-options').click();
  await page.locator('#open-workspace').click();
  await page.locator('#delete-conversation').click();
  await expect(page.locator('#conversation-list button')).toHaveCount(0);
  await page.locator('#new-conversation').click();
  await expect(page.locator('#conversation-list button')).toHaveCount(1);
  await page.locator('#open-settings').click();
  await page.locator('#workspace-tab').click();
  await page.locator('#clean-loom').click();
  await page.locator('#close-settings').click();
  await expect(page.locator('#conversation-list button')).toHaveCount(0);
  await expect(page.locator('#file-list')).toContainText('source.txt');
  await expect(page.locator('#run')).toBeDisabled();
  expect(await calls(page)).toMatchObject({ signIns: [], discoveries: 0, generations: 0 });
});

test('reopens legacy server history and continues it only through browser ChatGPT', async ({
  page,
}) => {
  await installWorkspacePicker(page, true);
  await openWorkbench(page, '?provider=openai-compatible-responses&generation-fixture');
  await page.locator('#project-options').click();
  await page.locator('#open-workspace').click();
  await expect(page.locator('#conversation-list')).toContainText('Legacy server history');
  await expect(page.locator('#log')).toContainText('Keep the earlier answer');
  await expect(page.locator('#model')).toHaveValue('');
  await expect(page.locator('#run')).toBeDisabled();
  await page.locator('#quick-login').click();
  await finishLogin(page);
  await expect(page.locator('#model')).toHaveValue('same-model');
  await page.locator('#prompt').fill('Continue the earlier request');
  await page.locator('#run').click();
  await expect.poll(async () => (await calls(page)).generations).toBe(1);
  const request = await page.evaluate(
    () =>
      (globalThis as typeof globalThis & { chatgptFixtureRequest: unknown }).chatgptFixtureRequest,
  );
  expect(request).toMatchObject({ model: 'same-model' });
  expect(JSON.stringify(request)).toContain('Keep the earlier request');
  expect(JSON.stringify(request)).not.toContain('server-only-model');
  await page.evaluate(() =>
    (
      globalThis as typeof globalThis & { finishGenerationFixture: () => void }
    ).finishGenerationFixture(),
  );
  await expect(page.locator('#status')).toHaveText('Run complete.');
  await page.locator('#project-options').click();
  await page.locator('#open-workspace').click();
  await expect(page.locator('#log')).toContainText('Synthetic browser response.');
  const saved = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const workspace = await root.getDirectoryHandle('chatgpt-workbench-fixture');
    const loom = await workspace.getDirectoryHandle('.loom');
    const conversations = await loom.getDirectoryHandle('conversations');
    const handle = await conversations.getFileHandle('conversation-legacy.json');
    return JSON.parse(await (await handle.getFile()).text()) as Record<string, unknown>;
  });
  expect(saved).toMatchObject({ modelProvider: 'chatgpt-direct', model: 'same-model' });
  expect(saved).not.toHaveProperty('connectionId');
  expect(
    await page.evaluate(
      () => (globalThis as typeof globalThis & { extensionCalls: number }).extensionCalls,
    ),
  ).toBe(0);
});

test('keeps the signed-out status concise and preserves actionable notices', async ({ page }) => {
  await openWorkbench(page);
  await expect(page.locator('#chatgpt-status')).toHaveText('Use your ChatGPT account and plan.');
  await page.goto(`${browserOrigin}/example-codex-experimental/workbench.html?actionable-notice`);
  await expect(page.locator('#chatgpt-status')).toContainText(
    'Saved accounts could not be loaded.',
  );
});

test('keeps chat accessible on a phone and closes project and settings overlays', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 720 });
  await openWorkbench(page);
  await expect(page.locator('#settings')).toBeHidden();
  await expect(page.locator('#project-sidebar')).toBeHidden();
  await expect(page.locator('#prompt')).toBeInViewport();
  await page.locator('#toggle-project').click();
  await expect(page.locator('#conversation-list')).toBeVisible();
  await expect(page.locator('#open-workspace')).toBeHidden();
  await page.locator('#project-options').click();
  await expect(page.locator('#new-project #open-workspace')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.locator('#open-settings').click();
  await page.locator('#account-tab').click();
  await expect(page.locator('#chatgpt-sign-in')).toBeInViewport();
  await page.locator('#close-settings').click();
  await page.getByText('Explore project', { exact: true }).click();
  await expect(page.locator('#prompt')).toHaveValue(/Explain how/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test('keeps configuration in a centered dialog and navigation optional', async ({ page }) => {
  await page.setViewportSize({ width: 1080, height: 720 });
  await openWorkbench(page);
  await expect(page.locator('#project-sidebar')).toBeHidden();
  await expect(page.locator('#project-sidebar select, #project-sidebar input')).toHaveCount(0);
  await page.locator('#project-options').click();
  await expect(page.locator('#new-project #temporary-project')).toBeVisible();
  await page.locator('#project-access').click();
  await expect(page.locator('#settings #allow-read')).toBeVisible();
  await page.locator('#account-tab').click();
  await expect(page.locator('#chatgpt-sign-in')).toBeVisible();
  await expect(page.locator('#workspace-settings')).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(page.locator('#settings')).toBeHidden();
  await expect(page.locator('#toggle-tools')).toBeHidden();
  await expect(page.locator('#runtime, #command, #run-command, #runtime-output')).toHaveCount(0);
});

test('folder uploads are isolated, failed imports preserve work and ZIPs reopen as copies', async ({
  page,
}) => {
  const folder = await mkdtemp(join(tmpdir(), 'loom-folder-'));
  try {
    await writeFile(join(folder, 'hello.txt'), 'original');
    await openWorkbench(page);
    const choose = page.locator('#project-options');
    await choose.click();
    await page.locator('#folder-input').setInputFiles(folder);
    await expect(page.locator('#new-project')).toBeHidden();
    await page.locator('#file-list button').filter({ hasText: 'hello.txt' }).click();
    await page.locator('#editor').fill('copy');
    await page.locator('#save-file').click();
    await expect(page.locator('#status')).toContainText('hello.txt saved.');
    expect(await readFile(join(folder, 'hello.txt'), 'utf8')).toBe('original');
    await choose.click();
    await page.locator('#zip-input').setInputFiles({
      name: 'invalid.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from('bad'),
    });
    await expect(page.locator('#project-notice')).toContainText('Could not open');
    await page.keyboard.press('Escape');
    await expect(page.locator('#editor')).toHaveValue('copy');
    await choose.click();
    await page.locator('#project-access').click();
    const download = page.waitForEvent('download');
    await page.locator('#export-zip').click();
    const archive = await (await download).path();
    await page.locator('#close-settings').click();
    await choose.click();
    page.once('dialog', (d) => void d.accept());
    await page.locator('#zip-input').setInputFiles(archive);
    await expect(page.locator('#new-project')).toBeHidden();
    await page.locator('#file-list button').filter({ hasText: 'hello.txt' }).click();
    await expect(page.locator('#editor')).toHaveValue('copy');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('cancelling a local folder picker keeps the browser project', async ({ page }) => {
  await openWorkbench(page);
  await page.locator('#project-options').click();
  await page.locator('#browser-project').click();
  await expect(page.locator('#new-project')).toBeHidden();
  await page.locator('#new-conversation').click();
  await expect(page.locator('#conversation-list button')).toHaveCount(1);
  await page.evaluate(() =>
    Object.defineProperty(globalThis, 'showDirectoryPicker', {
      value: () => Promise.reject(new DOMException('cancelled', 'AbortError')),
    }),
  );
  await page.locator('#project-options').click();
  await page.locator('#open-workspace').click();
  await expect(page.locator('#project-notice')).toHaveText('Selection cancelled.');
  await page.keyboard.press('Escape');
  await expect(page.locator('#conversation-list button')).toHaveCount(1);
  await page.reload();
  await expect(page.locator('#project-name')).toHaveText('Browser project');
  await expect(page.locator('#project-sidebar')).toBeVisible();
  await expect(page.locator('#conversation-list button')).toHaveCount(1);
});

test('folder tree distinguishes duplicate filenames and keeps expanded folders after a refresh', async ({
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'loom-tree-'));
  try {
    await mkdir(join(root, 'src', 'ui'), { recursive: true });
    await writeFile(join(root, 'main.txt'), 'outer');
    await writeFile(join(root, 'src', 'ui', 'main.txt'), 'inner');
    await openWorkbench(page);
    await page.locator('#project-options').click();
    await page.locator('#folder-input').setInputFiles(root);
    const tree = page.locator('#file-list');
    const nested = tree.getByTitle('src/ui/main.txt');
    await expect(tree.locator(':scope > li').first().locator('summary').first()).toHaveText('src');
    await expect(nested).toBeHidden();
    await tree.getByTitle('src', { exact: true }).click();
    await tree.getByTitle('src/ui', { exact: true }).click();
    await nested.click();
    await expect(page.locator('#editor')).toHaveValue('inner');
    await page.locator('#editor').fill('updated');
    await page.locator('#save-file').click();
    await expect(page.locator('#status')).toContainText('src/ui/main.txt saved.');
    page.on('dialog', (d) => void d.accept());
    await page.locator('#open-settings').click();
    await page.locator('#workspace-tab').click();
    await page.locator('#clean-loom').click();
    await page.locator('#close-settings').click();
    await expect(nested).toBeVisible();
    await tree.getByTitle('main.txt', { exact: true }).click();
    await expect(page.locator('#editor')).toHaveValue('outer');
    await nested.click();
    await expect(page.locator('#editor')).toHaveValue('updated');
    await expect(nested).toHaveAttribute('aria-current', 'true');
    await page.reload();
    await expect(nested).toBeVisible();
    await nested.click();
    await expect(page.locator('#editor')).toHaveValue('updated');
    await tree.getByTitle('src', { exact: true }).click();
    await expect(nested).toBeHidden();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('remembers a permitted folder until forgotten, including on a later visit', async ({
  page,
}) => {
  await installWorkspacePicker(page);
  await openWorkbench(page);
  await page.locator('#project-options').click();
  await page.locator('#open-workspace').click();
  await expect(page.locator('#file-list')).toContainText('source.txt');
  const url = page.url();
  await page.goto('about:blank');
  await page.goto(url);
  await expect(page.locator('#project-name')).toBeVisible();
  await expect(page.locator('#file-list')).toContainText('source.txt');
  await page.locator('#open-settings').click();
  await page.locator('#workspace-tab').click();
  await page.locator('#forget-project').click();
  await expect(page.locator('#forget-project')).toBeHidden();
  await page.reload();
  await expect(page.locator('#project-options')).toBeEnabled();
  await expect(page.locator('#project-sidebar')).toBeHidden();
});
test('keeps a local folder visible while browser permission needs a gesture', async ({ page }) => {
  await installWorkspacePicker(page);
  await openWorkbench(page);
  await page.locator('#project-options').click();
  await page.locator('#open-workspace').click();
  await expect(page.locator('#file-list')).toContainText('source.txt');
  await page.addInitScript(() => {
    Object.defineProperty(FileSystemDirectoryHandle.prototype, 'queryPermission', {
      value: async () => 'prompt',
    });
    Object.defineProperty(FileSystemDirectoryHandle.prototype, 'requestPermission', {
      value: async () => (navigator.userActivation.isActive ? 'granted' : 'denied'),
    });
  });
  await page.reload();
  await expect(page.locator('#project-name')).toHaveText('chatgpt-workbench-fixture');
  await expect(page.locator('#reconnect-project')).toBeVisible();
  await expect(page.locator('#file-list')).not.toContainText('source.txt');
  await page.locator('#reconnect-project').click();
  await expect(page.locator('#file-list')).toContainText('source.txt');
});

test('restores a read-only project without enabling writes', async ({ page }) => {
  await installWorkspacePicker(page);
  await openWorkbench(page);
  await page.locator('#open-settings').click();
  await page.locator('#workspace-tab').click();
  await page.locator('#allow-write').uncheck();
  await page.locator('#close-settings').click();
  await page.locator('#project-options').click();
  await page.locator('#open-workspace').click();
  await expect(page.locator('#file-list')).toContainText('source.txt');
  await page.reload();
  await page.locator('#file-list button').filter({ hasText: 'source.txt' }).click();
  await expect(page.locator('#editor')).toHaveValue('Original workspace text');
  await expect(page.locator('#save-file')).toBeDisabled();
  await expect(page.locator('#allow-write')).not.toBeChecked();
});
test('a temporary project expires on reload', async ({ page }) => {
  await openWorkbench(page);
  await page.locator('#project-options').click();
  await page.locator('#temporary-project').click();
  await expect(page.locator('#new-project')).toBeHidden();
  await expect(page.locator('#project-name')).toHaveText('Temporary project');
  await page.reload();
  await expect(page.locator('#project-options')).toBeEnabled();
  await expect(page.locator('#project-sidebar')).toBeHidden();
  await expect(page.locator('#project-name')).toHaveText('No project open');
});

test('previews Markdown, local images and highlighted files without executing markup', async ({
  page,
}) => {
  const folder = await mkdtemp(join(tmpdir(), 'loom-preview-'));
  try {
    await mkdir(join(folder, 'docs'));
    const fence = String.fromCharCode(96).repeat(3);
    await writeFile(
      join(folder, 'docs', 'guide.md'),
      [
        '# Examples',
        '',
        '| A | B |',
        '|---|---|',
        '| 1 | 2 |',
        '',
        '![Chart](../chart.svg)',
        '',
        '![Remote](https://example.invalid/track.png)',
        '',
        '[unsafe](javascript:alert(1))',
        '',
        '<script>alert(1)</script>',
        '',
        fence + 'python',
        'print(42)',
        fence,
      ].join('\n'),
    );
    await writeFile(
      join(folder, 'chart.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="blue"/></svg>',
    );
    await writeFile(join(folder, 'main.js'), 'const answer = 42;');
    await openWorkbench(page);
    const external: string[] = [];
    await page.route('https://example.invalid/**', (route) => {
      external.push(route.request().url());
      return route.abort();
    });
    await page.locator('#project-options').click();
    await page.locator('#folder-input').setInputFiles(folder);
    const tree = page.locator('#file-list');
    await tree.getByTitle('docs', { exact: true }).click();
    await tree.getByTitle('docs/guide.md').click();
    const pane = page.locator('#file-preview');
    await expect(pane.locator('h2')).toHaveText('Examples');
    await expect(pane.locator('td')).toHaveCount(2);
    await expect(pane.locator('script,a')).toHaveCount(0);
    await expect(pane.locator('img')).toHaveJSProperty('naturalWidth', 64);
    await expect(pane.locator('.hljs-number')).toHaveText('42');
    expect(external).toEqual([]);
    await tree.getByTitle('chart.svg', { exact: true }).click();
    await expect(pane.locator('img')).toHaveJSProperty('naturalWidth', 64);
    await expect(page.locator('#save-file')).toBeHidden();
    await tree.getByTitle('main.js').click();
    await expect(pane.locator('.hljs-keyword')).toHaveText('const');
    await page.locator('#toggle-preview').click();
    await page.locator('#editor').fill('const answer = 43;');
    await page.locator('#toggle-preview').click();
    await expect(pane.locator('.hljs-number')).toHaveText('43');
    await page.locator('#toggle-preview').click();
    await expect(page.locator('#editor')).toHaveValue('const answer = 43;');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('gear opens layout and viewer position persists with a narrow screen fallback', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1320, height: 850 });
  await installWorkspacePicker(page);
  await openWorkbench(page);
  await page.locator('#project-options').click();
  await page.locator('#open-workspace').click();
  const file = page.locator('#file-list button').filter({ hasText: 'source.txt' });
  await file.click();
  await page.locator('#editor').fill('pending draft');
  const gear = page.getByRole('button', { name: 'Settings', exact: true });
  const placement = () =>
    page.evaluate(() => {
      const rect = (id: string) => {
        const node = document.querySelector(id);
        if (!node) throw new Error('Missing layout element ' + id);
        return node.getBoundingClientRect();
      };
      const viewer = rect('#tools'),
        chat = rect('.conversation-body'),
        composer = rect('.composer-wrap');
      return viewer.left >= chat.right
        ? 'side'
        : viewer.top >= composer.bottom
          ? 'bottom'
          : viewer.bottom <= chat.top
            ? 'top'
            : 'overlap';
    });
  for (const position of ['bottom', 'top', 'side']) {
    await gear.click();
    await expect(page.locator('#layout-settings')).toBeVisible();
    await expect(page.locator('#chatgpt-direct-settings')).toBeHidden();
    await page
      .locator('.layout-options label')
      .filter({ has: page.locator('input[value="' + position + '"]') })
      .click();
    await page.keyboard.press('Escape');
    await expect.poll(placement).toBe(position);
    await expect(page.locator('#editor')).toHaveValue('pending draft');
  }
  await page.reload();
  await file.click();
  await expect.poll(placement).toBe('side');
  await page.setViewportSize({ width: 390, height: 790 });
  await expect.poll(placement).toBe('top');
  await page.setViewportSize({ width: 1320, height: 850 });
  await expect.poll(placement).toBe('side');
});
