import {
  renderMarkdown,
  renderTextPreview,
  languageFor,
  imageType,
  displayImage,
} from './file-preview.js';
import { savedProject, type SavedProject } from './project-resume.js';
import type { CodexAgentEvent, CodexAgentTool } from '@mgravey/loom-agent-codex';
import {
  connectCompanionChatGPTHelper,
  requestCompanionOriginAccess,
  type CodexCompanionRuntime,
} from '@mgravey/loom-companion-codex-experimental';
import { createCodingSession, type CodingSession } from '@mgravey/loom-coding';
import {
  createPyodideExecutionRuntime,
  createQuickJsExecutionRuntime,
  createWebContainerExecutionRuntime,
  type BrowserExecutionRuntime,
} from '@mgravey/loom-execution-browser';
import type { CodexReasoningEffort } from '@mgravey/loom-model-codex-experimental';
import {
  OpenAIResponsesModelError,
  createOpenAICompatibleResponsesModel,
} from '@mgravey/loom-model-openai-responses';
import {
  createMemoryProjectWorkspace,
  createProjectWorkspaceTools,
  createWorkspaceTools,
  exportWorkspaceZip,
  importBrowserFolderFiles,
  importWorkspaceZip,
  workspacePath,
  type ProjectWorkspace,
  type WorkspacePath,
} from '@mgravey/loom-tool-workspace';
import { sessionId } from '@mgravey/loom-types';
import { createFileSystemAccessProjectWorkspace } from '@mgravey/loom-workspace-fsa';

import {
  BROWSER_INSTALL_PACKAGES_OPERATION,
  BROWSER_RUN_FILE_OPERATION,
  createBrowserInstallPackagesTool,
  createBrowserRunFileTool,
  type WebsiteRuntimeId,
} from './browser-run-file-tool.js';
import { ChatGPTDirectError, createChatGPTDirectClient } from './chatgpt-direct.js';
import {
  cleanLoomDirectory,
  createWorkspaceConversation,
  loadWorkspaceConversations,
  removeWorkspaceConversation,
  saveWorkspaceConversation,
  updateWorkspaceConversation,
  type WorkspaceConversation,
} from './conversation-store.js';
const DEFAULT_RUN_SESSION_ID = sessionId('codex-experimental-browser-run');
const OPFS_DIRECTORY = 'loom-workbench';
const OPFS_ARCHIVE = 'project.zip';
interface DirectoryPickerHost {
  showDirectoryPicker(options?: {
    readonly mode?: 'read' | 'readwrite';
  }): Promise<FileSystemDirectoryHandle>;
}

function requiredElement<ElementType extends HTMLElement>(
  selector: string,
  constructor: new () => ElementType,
): ElementType {
  const element = globalThis.document.querySelector(selector);
  if (!(element instanceof constructor)) throw new Error(`Missing required element ${selector}.`);
  return element;
}

const companionId = requiredElement('#companion-id', HTMLInputElement);
const connectCompanion = requiredElement('#connect-companion', HTMLButtonElement);
const companionFeedback = requiredElement('#companion-feedback', HTMLParagraphElement);
const deployment = (
  globalThis as typeof globalThis & {
    LOOM_DEPLOYMENT_CONFIG?: { chromeExtensionId?: string; preferCompanion?: boolean };
  }
).LOOM_DEPLOYMENT_CONFIG;
companionId.value = deployment?.chromeExtensionId ?? '';
const settings = requiredElement('#settings', HTMLDialogElement);
const quickLogin = requiredElement('#quick-login', HTMLButtonElement);
const companionSetup = requiredElement('#companion-setup', HTMLDetailsElement);
const sidebar = requiredElement('#project-sidebar', HTMLElement);
const toggleProject = requiredElement('#toggle-project', HTMLButtonElement);
const narrow = matchMedia('(max-width:760px)');
function showProject(open: boolean): void {
  sidebar.hidden = !open;
  toggleProject.setAttribute('aria-expanded', String(open));
}
showProject(false);
narrow.addEventListener('change', () => showProject(false));
toggleProject.addEventListener('click', () => showProject(sidebar.hidden));
globalThis.document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !settings.open && narrow.matches) showProject(false);
});
globalThis.document.querySelector('.chat-workspace')?.addEventListener('click', () => {
  if (narrow.matches) showProject(false);
});
for (const button of Array.from(
  globalThis.document.querySelectorAll<HTMLButtonElement>('[data-prompt]'),
)) {
  button.addEventListener('click', () => {
    const prompt = requiredElement('#prompt', HTMLTextAreaElement);
    if (!prompt.value.trim()) prompt.value = button.dataset.prompt ?? '';
    prompt.focus();
  });
}
const accountPanel = requiredElement('#chatgpt-direct-settings', HTMLElement);
const workspacePanel = requiredElement('#workspace-settings', HTMLElement);
const accountTab = requiredElement('#account-tab', HTMLButtonElement);
const workspaceTab = requiredElement('#workspace-tab', HTMLButtonElement);
const workspaceNotice = requiredElement('#workspace-notice', HTMLElement);
const layoutTab = requiredElement('#layout-tab', HTMLButtonElement);
const layoutPanel = requiredElement('#layout-settings', HTMLElement);
const chatWorkspace = requiredElement('.chat-workspace', HTMLElement);
const viewerKey = 'loom.viewer-position';
const positions = Array.from(
  layoutPanel.querySelectorAll<HTMLInputElement>('input[name="viewer-position"]'),
);
const savedPosition = globalThis.localStorage.getItem(viewerKey);
let viewerPosition = positions.find((input) => input.value === savedPosition)?.value ?? 'top';
function applyViewerPosition(): void {
  chatWorkspace.dataset.viewer =
    viewerPosition === 'side' && chatWorkspace.clientWidth < 820 ? 'top' : viewerPosition;
}
for (const input of positions) {
  input.checked = input.value === viewerPosition;
  input.addEventListener('change', () => {
    if (!input.checked) return;
    viewerPosition = input.value;
    applyViewerPosition();
    globalThis.localStorage.setItem(viewerKey, viewerPosition);
  });
}
new ResizeObserver(applyViewerPosition).observe(chatWorkspace);
applyViewerPosition();
function openSettings(section: 'layout' | 'account' | 'workspace' = 'account'): void {
  const panels = [
    [layoutTab, layoutPanel, 'layout'],
    [accountTab, accountPanel, 'account'],
    [workspaceTab, workspacePanel, 'workspace'],
  ] as const;
  for (const [tab, panel, id] of panels) {
    panel.hidden = section !== id;
    tab.setAttribute('aria-pressed', String(section === id));
  }
  workspaceNotice.textContent = '';
  if (!settings.open) settings.showModal();
}
layoutTab.addEventListener('click', () => openSettings('layout'));
const tools = requiredElement('#tools', HTMLDetailsElement);
const toolsButton = requiredElement('#toggle-tools', HTMLButtonElement);
toolsButton.addEventListener('click', () => {
  tools.open = !tools.open;
});
tools.addEventListener('toggle', () =>
  toolsButton.setAttribute('aria-expanded', String(tools.open)),
);
accountTab.addEventListener('click', () => openSettings());
workspaceTab.addEventListener('click', () => openSettings('workspace'));
const projectButton = requiredElement('#project-options', HTMLButtonElement);
const projectDialog = requiredElement('#new-project', HTMLDialogElement);
const projectNotice = requiredElement('#project-notice', HTMLElement);
const closeProject = requiredElement('#close-project', HTMLButtonElement);
const projectAccess = requiredElement('#project-access', HTMLButtonElement);
const projectName = requiredElement('#project-name', HTMLElement);
const reconnect = requiredElement('#reconnect-project', HTMLButtonElement);
const forgetProject = requiredElement('#forget-project', HTMLButtonElement);
let remembered: SavedProject | undefined;
const viewKey = 'loom.workbench.last-view';
function saveView(): void {
  if (!remembered) return;
  try {
    globalThis.localStorage.setItem(
      viewKey,
      JSON.stringify({
        id: remembered.id,
        read: canReadWorkspace(),
        write: canWriteWorkspace(),
        folders: [...expandedFolders],
        conversation: activeConversation?.id,
      }),
    );
  } catch {
    setStatus('Browser storage unavailable. Project view could not be saved.');
  }
}
const projectLabel = requiredElement('#active-project', HTMLElement);
const temporaryProject = requiredElement('#temporary-project', HTMLButtonElement);
const browserProject = requiredElement('#browser-project', HTMLButtonElement);
let openingProject = false;
function chooseProject(): void {
  projectNotice.textContent = !canReadWorkspace()
    ? 'Enable read access in Workspace permissions first.'
    : activeWorkspaceMode === 'memory'
      ? 'Switching projects discards this temporary copy. Export it first to keep your changes.'
      : '';
  projectDialog.showModal();
}
projectButton.addEventListener('click', chooseProject);
closeProject.addEventListener('click', () => projectDialog.close());
projectDialog.addEventListener('cancel', (event) => {
  if (openingProject) event.preventDefault();
});
projectAccess.addEventListener('click', () => {
  projectDialog.close();
  openSettings('workspace');
});
requiredElement('#open-settings', HTMLButtonElement).addEventListener('click', () =>
  openSettings('layout'),
);
requiredElement('#close-settings', HTMLButtonElement).addEventListener('click', () =>
  settings.close(),
);
quickLogin.addEventListener('click', () => {
  if (chatgptSignInButton.disabled) return;
  const accounts = chatgptClient.getStatus().accounts;
  if (!chatgptAccountSelect.value && accounts.length === 1)
    chatgptAccountSelect.value = accounts[0]?.id ?? '';
  chatgptSignInButton.click();
});
let connectingCompanion = false;
let waitingForApproval = false;
const hosted = location.protocol === 'https:' || deployment?.preferCompanion === true;
companionSetup.open = hosted;
let chatgptClient = createChatGPTDirectClient();
const chatgptAccountSelect = requiredElement('#chatgpt-account', HTMLSelectElement);
const chatgptSignInButton = requiredElement('#chatgpt-sign-in', HTMLButtonElement);
const chatgptCancelSignInButton = requiredElement('#chatgpt-cancel-sign-in', HTMLButtonElement);
const chatgptSignOutButton = requiredElement('#chatgpt-sign-out', HTMLButtonElement);
const chatgptStatus = requiredElement('#chatgpt-status', HTMLParagraphElement);
const chatgptError = requiredElement('#chatgpt-error', HTMLParagraphElement);
const chatgptLocalOnly = requiredElement('#chatgpt-local-only', HTMLParagraphElement);
const chatgptPlanConfirmation = requiredElement('#chatgpt-plan-confirmation', HTMLDivElement);
const chatgptDismissConfirmation = requiredElement(
  '#chatgpt-dismiss-confirmation',
  HTMLButtonElement,
);
let chatgptAuthTransition = false;
let chatgptAuthRevision = 0;
let agentRunActive = false;
let modelsLoading = false;
const confirmedRegistrations = new Set<string>();

const thinkingLevelSelect = requiredElement('#thinking-level', HTMLSelectElement);
const refreshModelsButton = requiredElement('#refresh-models', HTMLButtonElement);
const availableModelsSelect = requiredElement('#available-models', HTMLSelectElement);
const savedThinkingLevel = globalThis.localStorage.getItem('loom.thinking-level') ?? '';
if (
  ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(
    savedThinkingLevel,
  )
)
  thinkingLevelSelect.value = savedThinkingLevel;

const modelInput = requiredElement('#model', HTMLInputElement);
const promptInput = requiredElement('#prompt', HTMLTextAreaElement);
const runButton = requiredElement('#run', HTMLButtonElement);
const cancelRunButton = requiredElement('#cancel-run', HTMLButtonElement);
const statusElement = requiredElement('#status', HTMLParagraphElement);
const logElement = requiredElement('#log', HTMLDivElement);
const transportStatusElement = requiredElement('#transport-status', HTMLSpanElement);
const activityStatusElement = requiredElement('#activity-status', HTMLSpanElement);

const openWorkspaceButton = requiredElement('#open-workspace', HTMLButtonElement);
const allowReadInput = requiredElement('#allow-read', HTMLInputElement);
const allowWriteInput = requiredElement('#allow-write', HTMLInputElement);
const accessSummary = requiredElement('#access-summary', HTMLParagraphElement);
const importFolderButton = requiredElement('#import-folder', HTMLButtonElement);
const importZipButton = requiredElement('#import-zip', HTMLButtonElement);
const exportZipButton = requiredElement('#export-zip', HTMLButtonElement);
const folderInput = requiredElement('#folder-input', HTMLInputElement);
const zipInput = requiredElement('#zip-input', HTMLInputElement);
const fileList = requiredElement('#file-list', HTMLUListElement);
const conversationList = requiredElement('#conversation-list', HTMLUListElement);
const newConversationButton = requiredElement('#new-conversation', HTMLButtonElement);
const deleteConversationButton = requiredElement('#delete-conversation', HTMLButtonElement);
const cleanLoomButton = requiredElement('#clean-loom', HTMLButtonElement);
const editor = requiredElement('#editor', HTMLTextAreaElement);
const preview = requiredElement('#file-preview', HTMLDivElement);
const togglePreview = requiredElement('#toggle-preview', HTMLButtonElement);
let viewingImage = false;
function setPreview(show: boolean): void {
  editor.hidden = show;
  preview.hidden = !show;
  togglePreview.hidden = viewingImage || selectedFile === undefined;
  togglePreview.textContent = show ? 'Edit source' : 'Preview';
  saveFileButton.hidden = show;
  preview.replaceChildren();
  if (!show || !selectedFile || viewingImage) return;
  renderTextPreview(preview, selectedFile, editor.value, projectImages(preview, selectedFile));
}
function projectImages(
  container: HTMLElement,
  path = '',
): (target: HTMLElement, href: string, alt: string) => void {
  const workspace = activeWorkspace;
  let images = 0;
  return (target, href, alt) => {
    if (!workspace || !canReadWorkspace() || images >= 32 || /^(?:[a-z]+:|[/\\])/iu.test(href))
      return;
    try {
      const parts = path.split('/').slice(0, -1);
      for (const part of decodeURIComponent(href.split(/[?#]/u)[0] ?? '').split('/')) {
        if (part === '..') {
          if (!parts.pop()) return;
        } else if (part && part !== '.') parts.push(part);
      }
      const relative = workspacePath(parts.join('/'));
      const mime = imageType(relative);
      if (!mime || parts.some((part) => ['.loom', '.git', 'node_modules', '.venv'].includes(part)))
        return;
      images++;
      void workspace
        .readBytes(relative)
        .then((data) => {
          if (container.contains(target) && workspace === activeWorkspace && canReadWorkspace())
            displayImage(target, data, mime, alt || relative);
        })
        .catch(() => {
          target.textContent = alt || 'Image unavailable';
        });
    } catch {
      return;
    }
  };
}
togglePreview.addEventListener('click', () => {
  setPreview(preview.hidden);
  if (preview.hidden) editor.focus();
});
const editorTitle = requiredElement('#editor-title', HTMLHeadingElement);
const saveFileButton = requiredElement('#save-file', HTMLButtonElement);
// Connection mode is always browser ChatGPT, regardless of legacy URL or storage settings.
// Remove the old page-held server secret without reading or migrating it.
try {
  globalThis.localStorage.removeItem('loom.local-model.api-key');
} catch {
  // Storage can be unavailable; the workbench never uses legacy credentials.
}
modelInput.value = '';

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function setStatus(message: string): void {
  if (settings.open && !workspacePanel.hidden) workspaceNotice.textContent = message;
  statusElement.textContent = message;
  statusElement.hidden = message === '';
}

function setChatGPTError(message = ''): void {
  chatgptError.textContent = message;
  chatgptError.hidden = message === '';
  chatgptStatus.hidden = message !== '';
}

function setActivityStatus(state: 'idle' | 'working' | 'error', message: string): void {
  activityStatusElement.dataset.state = state;
  activityStatusElement.textContent = message;
}

function canReadWorkspace(): boolean {
  return allowReadInput.checked;
}

function canWriteWorkspace(): boolean {
  return allowReadInput.checked && allowWriteInput.checked;
}

function updateAccessSummary(): void {
  accessSummary.textContent = canWriteWorkspace()
    ? 'Read and write enabled'
    : canReadWorkspace()
      ? 'Read-only; runtime changes are discarded'
      : 'Project access disabled';
}

function appendLog(message: string, tone: 'assistant' | 'error' | 'system' = 'system'): void {
  const entry = globalThis.document.createElement('div');
  entry.className = `chat-message ${tone}`;
  if (tone === 'assistant') renderMarkdown(entry, message, projectImages(entry));
  else entry.textContent = message;
  logElement.append(entry);
  logElement.scrollTop = logElement.scrollHeight;
}

function appendUserMessage(message: string): void {
  appendLog(message, 'assistant');
  logElement.lastElementChild?.classList.add('user');
}

function errorMessage(error: unknown): string {
  if (error instanceof ChatGPTDirectError) return error.message;
  if (error instanceof OpenAIResponsesModelError) {
    return error.code === 'AUTHENTICATION_FAILED' || error.status === 401 || error.status === 403
      ? 'ChatGPT access is unavailable. Continue with ChatGPT again to check your plan access.'
      : 'The browser could not complete the ChatGPT request. This local compatibility test may be blocked by the provider. Try signing in again or retry later.';
  }
  return error instanceof Error ? error.message : String(error);
}

function ownedBuffer(value: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  return copy.buffer;
}

function directoryPicker(): DirectoryPickerHost['showDirectoryPicker'] {
  const picker = (globalThis as typeof globalThis & Partial<DirectoryPickerHost>)
    .showDirectoryPicker;
  if (typeof picker !== 'function')
    throw new Error('This browser does not support directory selection.');
  return picker.bind(globalThis);
}

interface SelectableModel {
  readonly id: string;
  readonly model: string;
  readonly label: string;
}
let availableModels: readonly SelectableModel[] = [];
let catalogueRevision = 0;
function renderDiscoveredModels(models: readonly SelectableModel[]): void {
  availableModels = models;
  availableModelsSelect.replaceChildren(
    new Option('Select a model', ''),
    ...models.map((model) => new Option(model.label, model.id)),
  );
  const selected = models.find((entry) => entry.model === modelInput.value);
  availableModelsSelect.value = selected?.id ?? '';
}

async function refreshModels(quiet = false): Promise<void> {
  const revision = ++catalogueRevision;
  modelsLoading = true;
  updateControls();
  setChatGPTError();
  try {
    const status = chatgptClient.getStatus();
    if (!status.authenticated || !status.planEnabled) {
      renderDiscoveredModels([]);
      return;
    }
    const models = await chatgptClient.listModels();
    if (revision !== catalogueRevision) return;
    if (!models.some((model) => model.slug === modelInput.value))
      modelInput.value = models[0]?.slug ?? '';
    renderDiscoveredModels(
      models.map((model) => ({
        id: `chatgpt-direct:${model.slug}`,
        model: model.slug,
        label: `ChatGPT / ${model.displayName}`,
      })),
    );
    if (!quiet)
      setStatus(
        models.length === 0
          ? 'No ChatGPT models are available for this account.'
          : 'ChatGPT models refreshed.',
      );
  } catch (error) {
    if (revision === catalogueRevision) {
      renderDiscoveredModels([]);
      const message = `ChatGPT model discovery failed: ${errorMessage(error)}`;
      setChatGPTError(message);
      setStatus(settings.open ? '' : message);
    }
  } finally {
    if (revision === catalogueRevision) {
      modelsLoading = false;
      syncChatGPTStatus();
      updateControls();
    }
  }
}

let activeWorkspace: ProjectWorkspace | undefined;
let activeWorkspaceMode: 'direct' | 'memory' | 'copy' | 'opfs' | undefined;
let codingSession: CodingSession | undefined;
let selectedFile: WorkspacePath | undefined;
let editorSource = '';
let editorBaseline = '';
let selectionRevision = 0;

function resetEditor(): void {
  selectionRevision++;
  if (selectedFile !== undefined) fileButtons.get(selectedFile)?.removeAttribute('aria-current');
  selectedFile = undefined;
  editorSource = editorBaseline = editor.value = '';
  editorTitle.textContent = 'Editor';
  tools.open = false;
  viewingImage = false;
  setPreview(false);
}

function showEditorContent(content: string): void {
  editorSource = content;
  editor.value = content;
  // Textareas normalize CRLF to LF.
  editorBaseline = editor.value;
}

interface ProjectNode {
  path: WorkspacePath;
  name: string;
  children?: ProjectNode[];
}
const expandedFolders = new Set<WorkspacePath>();
const fileButtons = new Map<WorkspacePath, HTMLButtonElement>();
const sortNames = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
async function listProjectFiles(
  workspace: ProjectWorkspace,
  directory?: WorkspacePath,
): Promise<ProjectNode[]> {
  const nodes: ProjectNode[] = [];
  for (const entry of await workspace.listFiles(directory)) {
    const path = entry.path;
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (entry.kind === 'file') nodes.push({ path, name });
    else if (path !== '.loom' && !['.git', 'node_modules', '.venv'].includes(name)) {
      nodes.push({ path, name, children: await listProjectFiles(workspace, path) });
    }
  }
  return nodes.sort(
    (left, right) =>
      Number(!!right.children) - Number(!!left.children) ||
      sortNames.compare(left.name, right.name),
  );
}

function renderBranch(parent: HTMLUListElement, nodes: ProjectNode[]): void {
  for (const { path, name, children } of nodes) {
    const item = globalThis.document.createElement('li');
    if (children) {
      const folder = globalThis.document.createElement('details');
      const summary = globalThis.document.createElement('summary');
      summary.textContent = name;
      summary.title = path;
      folder.open = expandedFolders.has(path);
      folder.addEventListener('toggle', () => {
        if (!folder.isConnected) return;
        if (folder.open) expandedFolders.add(path);
        else expandedFolders.delete(path);
        saveView();
      });
      const group = globalThis.document.createElement('ul');
      if (children.length) renderBranch(group, children);
      else {
        const empty = globalThis.document.createElement('li');
        empty.textContent = 'Empty folder';
        empty.className = 'empty-folder';
        group.append(empty);
      }
      folder.append(summary, group);
      item.append(folder);
    } else {
      const button = globalThis.document.createElement('button');
      button.type = 'button';
      button.textContent = name;
      button.title = path;
      fileButtons.set(path, button);
      button.addEventListener('click', () => {
        void selectEditorFile(path).catch((error: unknown) => setStatus(errorMessage(error)));
      });
      item.append(button);
    }
    parent.append(item);
  }
}

let conversations: readonly WorkspaceConversation[] = Object.freeze([]);
let activeConversation: WorkspaceConversation | undefined;

function currentRunSessionId() {
  return activeConversation === undefined
    ? DEFAULT_RUN_SESSION_ID
    : sessionId(`loom-${activeConversation.id}`);
}

function modelConnectionReady(): boolean {
  const status = chatgptClient.getStatus();
  return (
    status.authenticated &&
    status.planEnabled &&
    chatgptAccountSelect.value === status.activeAccountId &&
    availableModels.some((model) => model.model === modelInput.value)
  );
}

const executionRuntimes: Readonly<Record<WebsiteRuntimeId, BrowserExecutionRuntime>> =
  Object.freeze({
    quickjs: createQuickJsExecutionRuntime(),
    node: createWebContainerExecutionRuntime({ coep: 'credentialless' }),
    python: createPyodideExecutionRuntime({
      indexURL: 'https://cdn.jsdelivr.net/pyodide/v314.0.2/full/',
    }),
  });

function updateControls(): void {
  const hasWorkspace = activeWorkspace !== undefined;
  const readable = canReadWorkspace();
  const writable = canWriteWorkspace();
  const busy =
    openingProject ||
    connectingCompanion ||
    agentRunActive ||
    codingSession?.state === 'running' ||
    chatgptAuthTransition;
  const directStatus = chatgptClient.getStatus();
  const signInAvailable =
    directStatus.supported && (!hosted || transportStatusElement.dataset.mode === 'relay');
  quickLogin.hidden =
    !signInAvailable ||
    directStatus.authenticated ||
    (!chatgptAccountSelect.value && directStatus.accounts.length > 1);
  quickLogin.disabled = busy;
  companionId.disabled =
    busy || directStatus.authenticated || transportStatusElement.dataset.mode === 'relay';
  connectCompanion.disabled = companionId.disabled;
  connectCompanion.hidden = transportStatusElement.dataset.mode === 'relay';
  modelInput.disabled = busy;
  refreshModelsButton.disabled =
    busy || modelsLoading || !directStatus.authenticated || !directStatus.planEnabled;
  chatgptAccountSelect.disabled = busy;
  chatgptSignInButton.disabled = busy || !signInAvailable;
  chatgptSignOutButton.disabled = busy;
  chatgptSignOutButton.hidden = !directStatus.authenticated;
  chatgptCancelSignInButton.hidden = !chatgptAuthTransition;
  projectButton.disabled = busy;
  closeProject.disabled = projectAccess.disabled = openingProject;
  temporaryProject.disabled = browserProject.disabled = busy || !readable;
  if (!hasWorkspace) projectLabel.textContent = remembered?.label ?? 'No project open';
  projectName.textContent = projectLabel.textContent;
  reconnect.hidden = hasWorkspace || !remembered;
  reconnect.disabled = busy || !readable;
  forgetProject.hidden = !remembered;
  forgetProject.disabled = busy;
  thinkingLevelSelect.disabled = busy;
  availableModelsSelect.disabled = busy;
  runButton.disabled = busy || !modelConnectionReady() || !readable;
  openWorkspaceButton.disabled = !readable || busy;
  importFolderButton.disabled = busy || !writable;
  importZipButton.disabled = busy || !writable;
  exportZipButton.disabled = busy || !hasWorkspace || !readable;
  toolsButton.hidden = selectedFile === undefined;
  togglePreview.disabled = busy;
  editor.disabled = viewingImage || busy || selectedFile === undefined || !readable;
  saveFileButton.disabled = viewingImage || busy || selectedFile === undefined || !writable;
  newConversationButton.disabled = !hasWorkspace || !writable || busy;
  deleteConversationButton.disabled = activeConversation === undefined || !writable || busy;
  cleanLoomButton.disabled = !hasWorkspace || !writable || busy;
  for (const button of Array.from(conversationList.querySelectorAll('button'))) {
    button.disabled = busy;
  }
  allowReadInput.disabled = busy;
  allowWriteInput.disabled = !readable || busy;
  updateAccessSummary();
  runButton.setAttribute(
    'aria-label',
    hasWorkspace ? 'Send coding request' : 'Choose project before sending',
  );
}

function accountDisplayLabel(label: string, index?: number): string {
  const safeLabel = label
    .replace(/\s*\(oaiapp[^)]*\)/giu, '')
    .replace(/oaiapp[^\s)]*/giu, '')
    .replace(/^Unverified ChatGPT registration (\d+)$/u, 'Account $1 · sign-in incomplete')
    .trim();
  return safeLabel || `ChatGPT account${index === undefined ? '' : ` ${String(index + 1)}`}`;
}

function syncChatGPTStatus(): void {
  const status = chatgptClient.getStatus();
  const selectedAccount = chatgptAccountSelect.value;
  chatgptAccountSelect.replaceChildren(
    new Option('Use another account', ''),
    ...status.accounts.map(
      (account, index) => new Option(accountDisplayLabel(account.label, index), account.id),
    ),
  );
  chatgptAccountSelect.value = status.accounts.some((account) => account.id === selectedAccount)
    ? selectedAccount
    : (status.activeAccountId ?? '');
  const accountLabel = chatgptAccountSelect.closest('label');
  if (accountLabel !== null) accountLabel.hidden = status.accounts.length === 0;
  chatgptLocalOnly.hidden = status.supported;
  chatgptStatus.textContent = !status.supported
    ? 'Sign-in is unavailable on this origin.'
    : status.authenticated && status.planEnabled
      ? `Connected${status.accountLabel === undefined ? '' : ` as ${accountDisplayLabel(status.accountLabel)}`}. Your ChatGPT plan is enabled.`
      : status.authenticated
        ? 'Your ChatGPT plan is not enabled for this session. Add the account again to review its permissions.'
        : 'Use your ChatGPT account and plan.';
  if (
    status.supported &&
    status.notice !== undefined &&
    status.notice !== '' &&
    status.notice !== 'Local browser sign-in is experimental.'
  ) {
    chatgptStatus.append(` ${status.notice}`);
  }
  if (!status.authenticated || !status.planEnabled) chatgptPlanConfirmation.hidden = true;
  setActivityStatus(
    status.authenticated && status.planEnabled ? 'idle' : 'error',
    status.authenticated && status.planEnabled
      ? 'Ready'
      : status.supported
        ? 'Sign-in required'
        : 'Setup required',
  );
}

function showPlanConfirmation(): void {
  const status = chatgptClient.getStatus();
  if (!status.authenticated || !status.planEnabled || status.activeAccountId === undefined) return;
  // Account IDs identify public registrations; this marker contains no credentials.
  const key = `loom.chatgpt-direct.plan-confirmed.${status.activeAccountId}`;
  if (confirmedRegistrations.has(key)) return;
  try {
    if (globalThis.localStorage.getItem(key) === 'true') return;
    globalThis.localStorage.setItem(key, 'true');
  } catch {
    // Confirmation still works for the lifetime of this page if storage is unavailable.
  }
  confirmedRegistrations.add(key);
  chatgptPlanConfirmation.hidden = false;
  setTimeout(() => {
    chatgptPlanConfirmation.hidden = true;
  }, 6000);
}

function checkCompanion(requestAccess: boolean): void {
  if (connectingCompanion || transportStatusElement.dataset.mode === 'relay') return;
  if (connectCompanion.disabled) return;
  const extensionId = companionId.value.trim();
  if (!/^[a-p]{32}$/u.test(extensionId)) {
    companionFeedback.textContent =
      'Copy the 32-letter Loom.js Companion ID from chrome://extensions.';
    return;
  }
  connectingCompanion = true;
  updateControls();
  companionFeedback.textContent = 'Checking website access…';
  void (async () => {
    const runtime = (
      globalThis as typeof globalThis & { chrome?: { runtime?: CodexCompanionRuntime } }
    ).chrome?.runtime;
    if (!runtime) throw new Error('Unavailable');
    const options = { extensionId, runtime };
    if (requestAccess) {
      const access = await requestCompanionOriginAccess(options);
      if (!access.approved) {
        waitingForApproval = true;
        companionFeedback.textContent =
          'Approve this site and enable the website helper in Companion, then return here.';
        return;
      }
    }
    const { helper, status } = await connectCompanionChatGPTHelper(options);
    if (!helper) {
      waitingForApproval = !status.available && status.reason === 'helper-disabled';
      companionFeedback.textContent =
        !status.available && status.reason === 'origin-not-approved'
          ? 'Choose Connect Companion to request approval for ' + location.origin + '.'
          : !status.available && status.reason === 'helper-disabled'
            ? 'Enable the website ChatGPT sign-in helper in Companion options, then connect again.'
            : 'Check website approval and install a Companion build with the ChatGPT helper.';
      return;
    }
    waitingForApproval = false;
    const client = createChatGPTDirectClient(helper.clientOptions);
    chatgptClient.dispose();
    chatgptClient = client;
    setChatGPTError();
    syncChatGPTStatus();
    transportStatusElement.textContent = 'ChatGPT via Companion';
    transportStatusElement.dataset.mode = 'relay';
    companionFeedback.textContent = 'Companion connected. Continue with ChatGPT to sign in.';
    companionSetup.open = false;
  })()
    .catch(() => {
      companionFeedback.textContent =
        'Could not reach Companion. Check the extension ID and browser permissions.';
    })
    .finally(() => {
      connectingCompanion = false;
      updateControls();
      if (settings.open && transportStatusElement.dataset.mode === 'relay')
        chatgptSignInButton.focus();
    });
}
connectCompanion.addEventListener('click', () => checkCompanion(true));
globalThis.addEventListener('focus', () => {
  if (waitingForApproval) checkCompanion(false);
});

chatgptSignInButton.addEventListener('click', () => {
  if (chatgptAuthTransition || agentRunActive) return;
  const previousRegistrations = new Set(chatgptClient.getStatus().accounts.map(({ id }) => id));
  setChatGPTError();
  const revision = ++chatgptAuthRevision;
  chatgptAuthTransition = true;
  catalogueRevision += 1;
  modelsLoading = false;
  renderDiscoveredModels([]);
  void disposeCodingSession();
  updateControls();
  chatgptPlanConfirmation.hidden = true;
  setStatus('');
  chatgptStatus.textContent = 'Continue in the ChatGPT sign-in window. Waiting for verification.';
  setActivityStatus('working', 'Signing in');
  // Invoke synchronously in this gesture so the browser permits the sign-in popup.
  let signIn: Promise<void>;
  try {
    signIn = chatgptClient.signIn(chatgptAccountSelect.value || undefined);
  } catch (error) {
    signIn = Promise.reject(error instanceof Error ? error : new Error('ChatGPT sign-in failed.'));
  }
  void (async () => {
    try {
      await signIn;
      if (revision !== chatgptAuthRevision) return;
      syncChatGPTStatus();
      showPlanConfirmation();
      setStatus('');
      await refreshModels(true);
      if (revision !== chatgptAuthRevision) return;
      if (modelConnectionReady()) {
        settings.close();
        requiredElement('#prompt', HTMLTextAreaElement).focus();
      } else if (!settings.open) openSettings();
    } catch (error) {
      if (revision !== chatgptAuthRevision) return;
      syncChatGPTStatus();
      const created = chatgptClient
        .getStatus()
        .accounts.find(({ id }) => !previousRegistrations.has(id));
      if (created !== undefined) chatgptAccountSelect.value = created.id;
      if (!settings.open) openSettings();
      const message = `ChatGPT sign-in failed: ${errorMessage(error)}`;
      setChatGPTError(message);
      setStatus(settings.open ? '' : message);
      setActivityStatus('error', 'Sign-in failed');
    } finally {
      if (revision === chatgptAuthRevision) {
        chatgptAuthTransition = false;
        updateControls();
      }
    }
  })();
});
chatgptCancelSignInButton.addEventListener('click', () => {
  chatgptAuthRevision += 1;
  catalogueRevision += 1;
  modelsLoading = false;
  chatgptClient.cancelSignIn();
  chatgptAuthTransition = false;
  syncChatGPTStatus();
  updateControls();
  setChatGPTError();
  chatgptStatus.textContent = 'ChatGPT login cancelled.';
});
chatgptAccountSelect.addEventListener('change', () => {
  chatgptClient.cancelSignIn();
  void disposeCodingSession();
  updateControls();
  setChatGPTError();
  chatgptStatus.textContent = 'Continue with ChatGPT to sign in with the selected account.';
});
chatgptSignOutButton.addEventListener('click', () => {
  setChatGPTError();
  chatgptAuthRevision += 1;
  catalogueRevision += 1;
  modelsLoading = false;
  chatgptAuthTransition = true;
  chatgptClient.cancelSignIn();
  void disposeCodingSession();
  renderDiscoveredModels([]);
  chatgptPlanConfirmation.hidden = true;
  updateControls();
  chatgptCancelSignInButton.hidden = true;
  chatgptStatus.textContent = 'Signing out…';
  let signOutNotice = '';
  void chatgptClient
    .signOut()
    .then(({ revoked }) => {
      signOutNotice = revoked
        ? 'Signed out of ChatGPT.'
        : 'Signed out of this tab. Provider revocation could not be confirmed.';
    })
    .catch((error: unknown) => {
      setChatGPTError(`ChatGPT sign-out failed: ${errorMessage(error)}`);
    })
    .finally(() => {
      chatgptAuthTransition = false;
      syncChatGPTStatus();
      if (signOutNotice !== '') chatgptStatus.textContent = signOutNotice;
      updateControls();
    });
});
chatgptDismissConfirmation.addEventListener('click', () => {
  chatgptPlanConfirmation.hidden = true;
});

const activeToolRows = new Map<string, HTMLDetailsElement>();
let activeAssistantMessage: HTMLDivElement | undefined;
let activeAssistantText = '';

interface ToolPresentation {
  readonly title: string;
  readonly description: string;
}

function toolPresentation(
  operation: string,
  input: Readonly<Record<string, unknown>>,
): ToolPresentation {
  const path = typeof input.path === 'string' ? input.path : undefined;
  const location = path === undefined || path === '' ? 'the project root' : `“${path}”`;
  if (operation === 'workspace/list-files') {
    return {
      title: `Explore ${location}`,
      description: 'Lists the files and folders available to the agent.',
    };
  }
  if (operation === 'workspace/read-file') {
    return {
      title: `Read ${location}`,
      description: 'Loads the current text so the agent can inspect it before editing.',
    };
  }
  if (operation === 'workspace/write-file') {
    return {
      title: `Write ${location}`,
      description: 'Creates the text file or replaces its complete contents.',
    };
  }
  if (operation === 'workspace/apply-patch') {
    return {
      title: `Edit ${location}`,
      description:
        'Applies an exact-context patch; a mismatch is returned for correction and retry.',
    };
  }
  if (operation === 'workspace/stat') {
    return {
      title: `Inspect ${location}`,
      description:
        'Checks whether the item exists and reads its type, size, and modification time.',
    };
  }
  if (operation === 'workspace/create-directory') {
    return {
      title: `Create folder ${location}`,
      description: 'Creates a project directory without exposing anything outside the workspace.',
    };
  }
  if (operation === 'workspace/move') {
    const source = typeof input.source === 'string' ? `“${input.source}”` : 'a project item';
    const destination =
      typeof input.destination === 'string' ? `“${input.destination}”` : 'a new location';
    return {
      title: `Move ${source} to ${destination}`,
      description: 'Renames or relocates a file or folder inside the project.',
    };
  }
  if (operation === 'workspace/remove') {
    return {
      title: `Remove ${location}`,
      description:
        'Deletes the selected workspace item; recursive removal requires explicit input.',
    };
  }
  if (operation === BROWSER_RUN_FILE_OPERATION) {
    const runtime = typeof input.runtime === 'string' ? input.runtime : 'browser';
    return {
      title: `Run ${location} with ${runtime}`,
      description:
        'Executes the file in the real isolated browser runtime and captures its exit code, stdout, and stderr.',
    };
  }
  if (operation === BROWSER_INSTALL_PACKAGES_OPERATION) {
    const runtime = typeof input.runtime === 'string' ? input.runtime : 'browser';
    const packages = Array.isArray(input.packages)
      ? input.packages.filter((item): item is string => typeof item === 'string').join(', ')
      : 'packages';
    return {
      title: `Install ${packages} for ${runtime}`,
      description:
        runtime === 'python'
          ? 'Uses micropip to add compatible Pyodide or PyPI wheel packages to the live Python runtime.'
          : 'Uses npm and records dependency metadata so later Node runs restore the packages.',
    };
  }
  return {
    title: `Use ${operation}`,
    description: 'Runs a tool registered by this website with schema-validated input.',
  };
}

function toolExitCode(value: unknown): number | undefined {
  return isRecord(value) && typeof value.exitCode === 'number' ? value.exitCode : undefined;
}

function isFailedToolResult(value: unknown): boolean {
  const exitCode = toolExitCode(value);
  return isRecord(value) && (value.ok === false || (exitCode !== undefined && exitCode !== 0));
}

function toolArtifacts(
  value: unknown,
): readonly { readonly path: string; readonly mediaType: string }[] {
  if (!isRecord(value) || !Array.isArray(value.artifacts)) return [];
  return value.artifacts.flatMap((artifact) =>
    isRecord(artifact) &&
    typeof artifact.path === 'string' &&
    typeof artifact.mediaType === 'string' &&
    artifact.mediaType.startsWith('image/')
      ? [{ path: artifact.path, mediaType: artifact.mediaType }]
      : [],
  );
}

async function appendToolArtifacts(row: HTMLDetailsElement, result: unknown): Promise<void> {
  const workspace = activeWorkspace;
  if (workspace === undefined) return;
  const artifacts = toolArtifacts(result);
  if (artifacts.length === 0) return;
  const gallery = globalThis.document.createElement('div');
  gallery.className = 'tool-artifacts';
  for (const artifact of artifacts) {
    const figure = globalThis.document.createElement('figure');
    const image = globalThis.document.createElement('img');
    const data = await workspace.readBytes(workspacePath(artifact.path));
    const source = URL.createObjectURL(new Blob([ownedBuffer(data)], { type: artifact.mediaType }));
    image.src = source;
    image.alt = `Generated figure ${artifact.path}`;
    image.addEventListener('load', () => URL.revokeObjectURL(source), { once: true });
    image.addEventListener('error', () => URL.revokeObjectURL(source), { once: true });
    const caption = globalThis.document.createElement('figcaption');
    caption.textContent = artifact.path;
    figure.append(image, caption);
    gallery.append(figure);
  }
  row.insertAdjacentElement('afterend', gallery);
}

function finishAssistantMessage(): void {
  if (activeAssistantMessage && activeAssistantText.includes('![')) {
    renderMarkdown(
      activeAssistantMessage,
      activeAssistantText,
      projectImages(activeAssistantMessage),
    );
  }
  activeAssistantMessage = undefined;
  activeAssistantText = '';
}

async function renderAgentEvent(event: CodexAgentEvent): Promise<void> {
  if (event.type === 'text') {
    setActivityStatus('working', 'Writing response');
    if (activeAssistantMessage === undefined) {
      activeAssistantMessage = globalThis.document.createElement('div');
      activeAssistantMessage.className = 'chat-message assistant';
      activeAssistantText = '';
      logElement.append(activeAssistantMessage);
    }
    activeAssistantText += event.text;
    renderMarkdown(activeAssistantMessage, activeAssistantText);
    logElement.scrollTop = logElement.scrollHeight;
    return;
  }
  finishAssistantMessage();
  if (event.type === 'tool-start') {
    const presentation = toolPresentation(event.operation, event.input);
    setActivityStatus('working', presentation.title);
    const row = globalThis.document.createElement('details');
    row.className = 'tool-activity';
    const summary = globalThis.document.createElement('summary');
    const indicator = globalThis.document.createElement('span');
    indicator.className = 'tool-indicator';
    indicator.setAttribute('aria-hidden', 'true');
    const copy = globalThis.document.createElement('span');
    copy.className = 'tool-copy';
    const title = globalThis.document.createElement('span');
    title.className = 'tool-title';
    title.textContent = presentation.title;
    const description = globalThis.document.createElement('span');
    description.className = 'tool-description';
    description.textContent = presentation.description;
    copy.append(title, description);
    const state = globalThis.document.createElement('span');
    state.className = 'tool-state';
    state.textContent = 'Running';
    summary.append(indicator, copy, state);
    const detail = globalThis.document.createElement('pre');
    detail.textContent = JSON.stringify(
      { operation: event.operation, input: event.input },
      null,
      2,
    );
    row.append(summary, detail);
    activeToolRows.set(event.callId, row);
    logElement.append(row);
    logElement.scrollTop = logElement.scrollHeight;
    return;
  }
  if (event.type === 'tool-finish') {
    const row = activeToolRows.get(event.callId);
    if (row !== undefined) {
      row.classList.add(isFailedToolResult(event.result) ? 'failed' : 'complete');
      const state = row.querySelector('.tool-state');
      const exitCode = toolExitCode(event.result);
      if (state !== null) {
        state.textContent =
          exitCode === undefined
            ? isFailedToolResult(event.result)
              ? 'Needs retry'
              : 'Done'
            : `Exited ${String(exitCode)}`;
      }
      const detail = row.querySelector('pre');
      if (detail !== null) {
        detail.textContent = `${detail.textContent}\n\nResult\n${JSON.stringify(event.result, null, 2)}`;
      }
      await appendToolArtifacts(row, event.result);
      activeToolRows.delete(event.callId);
      setActivityStatus('working', 'Thinking');
    }
    return;
  }
  setActivityStatus('working', 'Finishing');
}

async function disposeCodingSession(): Promise<void> {
  const session = codingSession;
  codingSession = undefined;
  session?.cancel(new Error('Model connection changed.'));
  if (session !== undefined) await session.dispose();
}

function renderConversationHistory(): void {
  logElement.replaceChildren();
  activeToolRows.clear();
  activeAssistantMessage = undefined;
  activeAssistantText = '';
  if (activeConversation === undefined) return;
  // Older transcripts remain usable; their server connection and model were discarded on load.
  if (activeConversation.model !== '') modelInput.value = activeConversation.model;
  renderDiscoveredModels(availableModels);
  updateControls();
  for (const entry of activeConversation.transcript) {
    if (entry.role === 'user') appendUserMessage(entry.content);
    else appendLog(entry.content, 'assistant');
  }
}

function sortedConversations(
  values: readonly WorkspaceConversation[],
): readonly WorkspaceConversation[] {
  return Object.freeze([...values].sort((left, right) => right.updatedAt - left.updatedAt));
}

function replaceConversation(conversation: WorkspaceConversation): void {
  conversations = sortedConversations([
    conversation,
    ...conversations.filter((candidate) => candidate.id !== conversation.id),
  ]);
  activeConversation = conversation;
}

function renderConversationList(): void {
  if (activeWorkspace) saveView();
  conversationList.replaceChildren();
  if (conversations.length === 0) {
    const item = globalThis.document.createElement('li');
    item.textContent = 'No saved conversations.';
    conversationList.append(item);
    updateControls();
    return;
  }
  for (const conversation of conversations) {
    const item = globalThis.document.createElement('li');
    const button = globalThis.document.createElement('button');
    button.type = 'button';
    button.textContent = conversation.title;
    button.title = conversation.title;
    button.setAttribute(
      'aria-current',
      conversation.id === activeConversation?.id ? 'true' : 'false',
    );
    button.addEventListener('click', () => {
      void selectConversation(conversation.id).catch((error: unknown) => {
        setStatus(`Conversation failed: ${errorMessage(error)}`);
      });
    });
    item.append(button);
    conversationList.append(item);
  }
  updateControls();
}

async function selectConversation(id: string): Promise<void> {
  const selected = conversations.find((conversation) => conversation.id === id);
  if (selected === undefined || selected.id === activeConversation?.id) return;
  await disposeCodingSession();
  activeConversation = selected;
  renderConversationHistory();
  renderConversationList();
  setStatus(`Conversation “${selected.title}” loaded.`);
}

async function loadConversationState(workspace: ProjectWorkspace): Promise<void> {
  await disposeCodingSession();
  conversations = await loadWorkspaceConversations(workspace);
  activeConversation = conversations[0];
  renderConversationHistory();
  renderConversationList();
}

async function createNewConversation(): Promise<void> {
  const workspace = activeWorkspace;
  if (workspace === undefined) throw new Error('Open a workspace first.');
  if (!canWriteWorkspace()) throw new Error('Enable workspace write access to save conversations.');
  await disposeCodingSession();
  const conversation = createWorkspaceConversation({
    model: modelInput.value.trim(),
  });
  await saveWorkspaceConversation(workspace, conversation);
  replaceConversation(conversation);
  renderConversationHistory();
  renderConversationList();
  await persistProject();
  setStatus('New conversation created in .loom/conversations.');
}

async function persistActiveConversation(): Promise<void> {
  const workspace = activeWorkspace;
  const session = codingSession;
  const conversation = activeConversation;
  if (workspace === undefined || session === undefined || conversation === undefined) return;
  const updated = updateWorkspaceConversation(
    conversation,
    session.transcript,
    modelInput.value.trim(),
  );
  replaceConversation(updated);
  if (canWriteWorkspace()) await saveWorkspaceConversation(workspace, updated);
  renderConversationList();
}

async function deleteActiveConversation(): Promise<void> {
  const workspace = activeWorkspace;
  const conversation = activeConversation;
  if (workspace === undefined || conversation === undefined) return;
  if (!canWriteWorkspace()) throw new Error('Enable workspace write access first.');
  if (!globalThis.confirm(`Delete the conversation “${conversation.title}”?`)) return;
  await disposeCodingSession();
  await removeWorkspaceConversation(workspace, conversation.id);
  conversations = conversations.filter((candidate) => candidate.id !== conversation.id);
  activeConversation = conversations[0];
  renderConversationHistory();
  renderConversationList();
  await persistProject();
  setStatus('Conversation deleted.');
}

async function cleanWorkspaceLoomDirectory(): Promise<void> {
  const workspace = activeWorkspace;
  if (workspace === undefined) return;
  if (!canWriteWorkspace()) throw new Error('Enable workspace write access first.');
  if (
    !globalThis.confirm(
      'Remove the entire .loom folder, including all saved conversations and generated figures?',
    )
  ) {
    return;
  }
  await disposeCodingSession();
  await cleanLoomDirectory(workspace);
  conversations = Object.freeze([]);
  activeConversation = undefined;
  renderConversationHistory();
  renderConversationList();
  await persistProject();
  await renderFiles();
  setStatus('.loom was removed from the workspace.');
}

async function opfsArchiveFile(create: boolean): Promise<FileSystemFileHandle> {
  const root = await globalThis.navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle(OPFS_DIRECTORY, { create });
  return directory.getFileHandle(OPFS_ARCHIVE, { create });
}

async function loadOpfsWorkspace(): Promise<ProjectWorkspace> {
  const workspace = createMemoryProjectWorkspace();
  try {
    const archive = await opfsArchiveFile(false);
    await importWorkspaceZip(
      workspace,
      new Uint8Array(await (await archive.getFile()).arrayBuffer()),
    );
  } catch (error) {
    if (!isRecord(error) || error.name !== 'NotFoundError') throw error;
  }
  return workspace;
}

async function persistProject(): Promise<void> {
  if (activeWorkspace === undefined) return;
  if (activeWorkspaceMode === 'copy' && remembered?.source === 'copy') {
    const previous = remembered;
    const id = previous.id;
    const archive = await exportWorkspaceZip(activeWorkspace);
    const updated = await savedProject((last) =>
      last?.id === id && last.source === 'copy' ? { ...last, archive } : last,
    );
    if (updated?.id !== id)
      throw new Error(
        'Another tab changed the remembered project. Export this copy to keep your changes.',
      );
    if (remembered === previous) remembered = updated;
    return;
  }
  if (activeWorkspaceMode !== 'opfs') return;
  const archive = await opfsArchiveFile(true);
  const writable = await archive.createWritable();
  try {
    await writable.write(ownedBuffer(await exportWorkspaceZip(activeWorkspace)));
    await writable.close();
  } catch (error) {
    await writable.abort(error);
    throw error;
  }
}

type ProjectSource = 'direct' | 'memory' | 'opfs' | 'folder' | 'zip' | 'copy';
interface FolderAccess extends FileSystemDirectoryHandle {
  queryPermission(options: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission(options: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
}
async function restoreProject(): Promise<void> {
  openingProject = true;
  updateControls();
  try {
    remembered = await savedProject();
    if (!remembered) return;
    showProject(true);
    const view: unknown = JSON.parse(globalThis.localStorage.getItem(viewKey) ?? 'null');
    if (isRecord(view) && view.id === remembered.id) {
      allowReadInput.checked = view.read === true;
      allowWriteInput.checked = allowReadInput.checked && view.write === true;
    } else {
      allowReadInput.checked = false;
      allowWriteInput.checked = false;
    }
    updateControls();
    if (!canReadWorkspace()) {
      setStatus('Enable read access in Settings to reconnect.');
      return;
    }
    openingProject = false;
    await openProject(remembered.source, [], remembered, false);
  } catch {
    setStatus('Could not restore the previous project. Open it again with New project.');
  } finally {
    openingProject = false;
    updateControls();
  }
}
reconnect.addEventListener('click', () => {
  if (remembered) void openProject(remembered.source, [], remembered, true);
});
forgetProject.addEventListener('click', () => {
  const id = remembered?.id;
  if (!id) return;
  if (
    remembered?.source === 'copy' &&
    !globalThis.confirm(
      'Remove this saved copy from the browser? Export it first to keep it after reload.',
    )
  )
    return;
  void savedProject((last) => (last?.id === id ? undefined : last))
    .then(() => {
      if (remembered?.id !== id) return;
      remembered = undefined;
      if (activeWorkspaceMode === 'copy') activeWorkspaceMode = 'memory';
      globalThis.localStorage.removeItem(viewKey);
      updateControls();
      setStatus('This project will no longer reopen automatically.');
    })
    .catch(() => setStatus('Could not forget the saved project.'));
});
async function openProject(
  source: ProjectSource,
  files: File[] = [],
  resume?: SavedProject,
  interactive = false,
): Promise<void> {
  if (openingProject || (!resume && !projectDialog.open) || !canReadWorkspace()) return;
  openingProject = true;
  updateControls();
  projectNotice.textContent = 'Opening project…';
  try {
    let next: ProjectWorkspace;
    let label: string;
    let root: FileSystemDirectoryHandle | undefined;
    if (resume?.source === 'copy') {
      next = createMemoryProjectWorkspace();
      await importWorkspaceZip(next, resume.archive);
      label = resume.label;
    } else if (source === 'direct') {
      const mode = canWriteWorkspace() ? 'readwrite' : 'read';
      if (resume?.source === 'direct') {
        const handle = resume.root as FolderAccess;
        const permission = interactive
          ? await handle.requestPermission({ mode })
          : await handle.queryPermission({ mode });
        if (permission !== 'granted') {
          setStatus('Reconnect ' + resume.label + ' to allow folder access.');
          return;
        }
        root = handle;
      } else root = await directoryPicker()({ mode });
      next = createFileSystemAccessProjectWorkspace(root);
      label = root.name || 'Local folder';
    } else if (source === 'opfs') {
      next = await loadOpfsWorkspace();
      label = 'Browser project';
    } else {
      next = createMemoryProjectWorkspace();
      label = 'Temporary project';
      const first = files[0];
      if (source === 'folder' || source === 'zip') {
        if (!first || !canWriteWorkspace())
          throw new Error('Choose files and enable write access to import.');
        if (source === 'folder') await importBrowserFolderFiles(next, files);
        else await importWorkspaceZip(next, new Uint8Array(await first.arrayBuffer()));
        label =
          (first.webkitRelativePath
            ? (first.webkitRelativePath.split('/').at(0) ?? first.name)
            : first.name) + ' · browser copy';
      }
    }
    // Validate the candidate before releasing the current project or editor.
    const entries = await listProjectFiles(next);
    const history = await loadWorkspaceConversations(next);
    if (
      (activeWorkspaceMode === 'memory' ||
        activeWorkspaceMode === 'copy' ||
        editor.value !== editorBaseline) &&
      !globalThis.confirm(
        'Switch projects? This replaces the last imported copy and discards unsaved edits. Export first to keep a copy.',
      )
    ) {
      projectNotice.textContent = 'Current project kept.';
      return;
    }
    await disposeCodingSession();
    expandedFolders.clear();
    let previousConversation: unknown;
    let storageWarning = false;
    if (resume) {
      const view: unknown = JSON.parse(globalThis.localStorage.getItem(viewKey) ?? 'null');
      if (isRecord(view) && view.id === resume.id) {
        previousConversation = view.conversation;
        if (Array.isArray(view.folders))
          for (const path of view.folders)
            if (typeof path === 'string') expandedFolders.add(path as WorkspacePath);
      }
    } else {
      remembered = undefined;
      try {
        const base = { label, id: globalThis.crypto.randomUUID() };
        const record: SavedProject | undefined = root
          ? { ...base, source: 'direct', root }
          : source === 'opfs'
            ? { ...base, source: 'opfs' }
            : source === 'memory'
              ? undefined
              : { ...base, source: 'copy', archive: await exportWorkspaceZip(next) };
        remembered = await savedProject(() => record);
        if (!remembered) globalThis.localStorage.removeItem(viewKey);
      } catch {
        storageWarning = true;
      }
    }
    activeWorkspace = next;
    activeWorkspaceMode =
      source === 'folder' || source === 'zip' ? (remembered ? 'copy' : 'memory') : source;
    projectLabel.textContent = label;
    resetEditor();
    conversations = history;
    activeConversation =
      conversations.find((item) => item.id === previousConversation) ?? conversations[0];
    renderConversationHistory();
    renderConversationList();
    await renderFiles(entries);
    projectDialog.close();
    showProject(!!resume || !narrow.matches);
    setStatus(
      storageWarning
        ? 'Project opened for this tab only. Browser storage unavailable.'
        : 'Opened ' + label + '.',
    );
    if (!resume) promptInput.focus();
  } catch (error) {
    if (resume) {
      setStatus(
        'Could not reopen ' + resume.label + '. Reconnect or select it again using New project.',
      );
      return;
    }
    projectNotice.textContent =
      isRecord(error) && error.name === 'AbortError'
        ? 'Selection cancelled.'
        : 'Could not open project. ' + errorMessage(error);
  } finally {
    openingProject = false;
    updateControls();
  }
}
function ensureWorkspace(): ProjectWorkspace {
  if (!activeWorkspace) throw new Error('Choose a project first.');
  return activeWorkspace;
}

async function renderFiles(
  preloaded?: Awaited<ReturnType<typeof listProjectFiles>>,
): Promise<void> {
  fileButtons.clear();
  fileList.replaceChildren();
  if (activeWorkspace === undefined) {
    const item = globalThis.document.createElement('li');
    item.textContent = 'No workspace open.';
    fileList.append(item);
    return;
  }
  if (!canReadWorkspace()) {
    const item = globalThis.document.createElement('li');
    item.textContent = 'Read access disabled.';
    fileList.append(item);
    return;
  }
  const workspace = activeWorkspace;
  const files = preloaded ?? (await listProjectFiles(workspace));
  if (activeWorkspace !== workspace || !canReadWorkspace()) return;
  fileList.replaceChildren();
  fileButtons.clear();
  renderBranch(fileList, files);
  const path = selectedFile;
  if (path !== undefined) fileButtons.get(path)?.setAttribute('aria-current', 'true');
  if (path !== undefined && editor.value === editorBaseline) {
    if (!fileButtons.has(path)) resetEditor();
    else {
      const revision = selectionRevision;
      const mime = imageType(path);
      if (mime) {
        const data = await workspace.readBytes(path).catch(() => undefined);
        if (revision === selectionRevision && activeWorkspace === workspace && canReadWorkspace()) {
          if (data) displayImage(preview, data, mime, path);
          else resetEditor();
        }
      } else {
        const content = await workspace.readFile(path).catch(() => undefined);
        if (revision === selectionRevision && editor.value === editorBaseline) {
          if (content === undefined) resetEditor();
          else if (content !== editorSource) {
            showEditorContent(content);
            if (!preview.hidden) setPreview(true);
          }
        }
      }
    }
  }
  if (activeWorkspace !== workspace || !canReadWorkspace()) return;
  updateControls();
  if (files.length === 0) {
    const item = globalThis.document.createElement('li');
    item.textContent = 'Workspace is empty.';
    fileList.append(item);
    return;
  }
}

async function selectEditorFile(path: WorkspacePath): Promise<void> {
  if (activeWorkspace === undefined || !canReadWorkspace()) return;
  if (editor.value !== editorBaseline && !globalThis.confirm('Discard your unsaved edits?')) return;
  const revision = ++selectionRevision;
  try {
    const mime = imageType(path);
    const content = mime
      ? await activeWorkspace.readBytes(path)
      : await activeWorkspace.readFile(path);
    if (revision !== selectionRevision || !canReadWorkspace()) return;
    viewingImage = typeof content !== 'string';
    showEditorContent(typeof content === 'string' ? content : '');
    if (selectedFile !== undefined) fileButtons.get(selectedFile)?.removeAttribute('aria-current');
    selectedFile = path;
    fileButtons.get(path)?.setAttribute('aria-current', 'true');
    editorTitle.textContent = path;
    setPreview(viewingImage || !!languageFor(path));
    if (mime && typeof content !== 'string') displayImage(preview, content, mime, path);
    const drawer = editor.closest('details');
    if (drawer instanceof HTMLDetailsElement) drawer.open = true;
    if (narrow.matches) showProject(false);
    updateControls();
    if (preview.hidden) editor.focus();
    else preview.focus();
  } catch {
    if (revision !== selectionRevision) return;
    resetEditor();
    editorTitle.textContent = `${path} (binary)`;
    updateControls();
  }
}

function workspaceTools(workspace: ProjectWorkspace): readonly CodexAgentTool[] {
  const [listFiles, readFile, writeFile] = createWorkspaceTools(workspace);
  const project = createProjectWorkspaceTools(workspace);
  const browserToolOptions = {
    workspace,
    runtimes: executionRuntimes,
    writeBack: canWriteWorkspace(),
    persist: persistProject,
  } as const;
  const tools: CodexAgentTool[] = [];
  if (canReadWorkspace()) tools.push(listFiles, readFile);
  if (canWriteWorkspace()) tools.push(writeFile);
  if (canReadWorkspace()) tools.push(project.stat);
  if (canWriteWorkspace())
    tools.push(project.createDirectory, project.move, project.remove, project.applyPatch);
  if (canReadWorkspace()) tools.push(createBrowserRunFileTool(browserToolOptions));
  if (canWriteWorkspace()) tools.push(createBrowserInstallPackagesTool(browserToolOptions));
  return Object.freeze(tools);
}

function sessionFor(workspace: ProjectWorkspace): CodingSession {
  if (codingSession !== undefined) return codingSession;
  const model = modelInput.value.trim();
  if (model === '') throw new Error('Model is required.');
  const reasoningOptions =
    thinkingLevelSelect.value === ''
      ? {}
      : { reasoningEffort: thinkingLevelSelect.value as CodexReasoningEffort };
  const runSessionId = currentRunSessionId();
  if (!modelConnectionReady())
    throw new Error('Continue with ChatGPT and choose a model before running.');
  const selectedModel = createOpenAICompatibleResponsesModel({
    ...reasoningOptions,
    model,
    transport: chatgptClient.transport,
  });
  codingSession = createCodingSession({
    id: runSessionId,
    transcript: activeConversation?.transcript ?? [],
    model: selectedModel,
    tools: workspaceTools(workspace),
    configuration: {
      maxTurns: 12,
      instructions:
        'Complete the coding request accurately. Inspect files before editing. Prefer exact unified patches for existing text files. When the user asks you to run or verify a .py file, call website/run-workspace-file with runtime python; Loom routes it to Pyodide automatically. Report only captured output and never extrapolate execution results. NumPy and Matplotlib are already loaded by default and must not be installed. Generated Matplotlib figures are returned as image artifacts. Install only genuinely missing Python or Node dependencies with website/install-runtime-packages before retrying. Tool failures are structured results: inspect the error, re-read current content when needed, and retry with corrected input. Never remove directories recursively unless the user explicitly requested it.',
    },
  });
  return codingSession;
}

async function runAgent(): Promise<void> {
  if (agentRunActive || chatgptAuthTransition || !modelConnectionReady()) return;
  if (!activeWorkspace) {
    chooseProject();
    return;
  }
  agentRunActive = true;
  updateControls();
  runButton.disabled = true;
  thinkingLevelSelect.disabled = true;
  availableModelsSelect.disabled = true;
  cancelRunButton.disabled = false;
  allowReadInput.disabled = true;
  allowWriteInput.disabled = true;
  try {
    const workspace = ensureWorkspace();
    const prompt = promptInput.value.trim();
    if (prompt === '') throw new Error('Agent request is required.');
    if (activeConversation === undefined) {
      const conversation = createWorkspaceConversation({
        model: modelInput.value.trim(),
      });
      replaceConversation(conversation);
      if (canWriteWorkspace()) await saveWorkspaceConversation(workspace, conversation);
      renderConversationList();
    }
    const session = sessionFor(workspace);
    appendUserMessage(prompt);
    promptInput.value = '';
    activeAssistantMessage = undefined;
    activeAssistantText = '';
    setStatus('Working…');
    setActivityStatus('working', 'Thinking');
    const events =
      session.transcript.length === 0 ? session.submit(prompt) : session.followUp(prompt);
    for await (const event of events) await renderAgentEvent(event);
    finishAssistantMessage();
    await persistActiveConversation();
    await persistProject();
    await renderFiles();
    setStatus('Run complete.');
    setActivityStatus('idle', 'Ready');
  } catch (error) {
    try {
      await persistActiveConversation();
      await persistProject();
      await renderFiles();
    } catch {
      // Preserve the original agent error; a later successful turn can retry persistence.
    }
    appendLog(errorMessage(error), 'error');
    setStatus('Run failed. You can revise the request and try again.');
    setActivityStatus('error', 'Needs attention');
  } finally {
    agentRunActive = false;
    cancelRunButton.disabled = true;
    updateControls();
  }
}

runButton.addEventListener('click', () => void runAgent());
promptInput.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || runButton.disabled) return;
  event.preventDefault();
  void runAgent();
});
cancelRunButton.addEventListener('click', () => {
  codingSession?.cancel(new Error('Cancelled by user.'));
});
openWorkspaceButton.addEventListener('click', () => void openProject('direct'));
temporaryProject.addEventListener('click', () => void openProject('memory'));
browserProject.addEventListener('click', () => void openProject('opfs'));
const applyAccessPolicy = (): void => {
  if (!allowReadInput.checked) allowWriteInput.checked = false;
  saveView();
  resetEditor();
  if (activeWorkspaceMode === 'direct') {
    activeWorkspace = undefined;
    activeWorkspaceMode = undefined;
    conversations = Object.freeze([]);
    activeConversation = undefined;
    renderConversationHistory();
    renderConversationList();
    setStatus('Workspace access changed. Reopen the local folder to apply it.');
  } else {
    setStatus(
      `Workspace policy: ${canWriteWorkspace() ? 'read and write' : canReadWorkspace() ? 'read-only' : 'disabled'}.`,
    );
  }
  void disposeCodingSession()
    .then(async () => {
      if (activeWorkspace !== undefined && canReadWorkspace()) {
        await loadConversationState(activeWorkspace);
      } else if (!canReadWorkspace()) {
        conversations = Object.freeze([]);
        activeConversation = undefined;
        renderConversationHistory();
        renderConversationList();
      }
      await renderFiles();
    })
    .then(updateControls);
};
allowReadInput.addEventListener('change', applyAccessPolicy);
allowWriteInput.addEventListener('change', applyAccessPolicy);
newConversationButton.addEventListener('click', () => {
  void createNewConversation().catch((error: unknown) => {
    setStatus(`Conversation failed: ${errorMessage(error)}`);
  });
});
deleteConversationButton.addEventListener('click', () => {
  void deleteActiveConversation().catch((error: unknown) => {
    setStatus(`Conversation deletion failed: ${errorMessage(error)}`);
  });
});
cleanLoomButton.addEventListener('click', () => {
  void cleanWorkspaceLoomDirectory().catch((error: unknown) => {
    setStatus(`.loom cleanup failed: ${errorMessage(error)}`);
  });
});
importFolderButton.addEventListener('click', () => folderInput.click());
importZipButton.addEventListener('click', () => zipInput.click());
for (const input of [folderInput, zipInput]) {
  input.addEventListener('change', () => {
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length) void openProject(input === folderInput ? 'folder' : 'zip', files);
  });
}
exportZipButton.addEventListener('click', () => {
  void (async () => {
    if (!canReadWorkspace()) throw new Error('Enable workspace read access before exporting.');
    const workspace = ensureWorkspace();
    const blob = new Blob([ownedBuffer(await exportWorkspaceZip(workspace))], {
      type: 'application/zip',
    });
    const url = URL.createObjectURL(blob);
    const link = globalThis.document.createElement('a');
    link.href = url;
    link.download = 'loom-project.zip';
    link.click();
    URL.revokeObjectURL(url);
  })().catch((error: unknown) => setStatus(`ZIP export failed: ${errorMessage(error)}`));
});
saveFileButton.addEventListener('click', () => {
  void (async () => {
    if (!canWriteWorkspace()) throw new Error('Enable workspace write access before saving.');
    if (viewingImage || activeWorkspace === undefined || selectedFile === undefined) return;
    const workspace = activeWorkspace;
    const path = selectedFile;
    const revision = selectionRevision;
    const current = await workspace.readFile(path);
    if (revision !== selectionRevision || !canWriteWorkspace()) return;
    if (current !== editorSource) {
      throw new Error(
        'File changed since opening. Copy your draft and reopen the file to review the latest version.',
      );
    }
    const draft = editor.value;
    const content = current.includes('\r\n') ? draft.replaceAll('\n', '\r\n') : draft;
    await workspace.writeFile(path, content);
    if (revision === selectionRevision) {
      editorSource = content;
      editorBaseline = draft;
    }
    await persistProject();
    setStatus(`${path} saved.`);
  })().catch((error: unknown) => setStatus(`Save failed: ${errorMessage(error)}`));
});
refreshModelsButton.addEventListener('click', () => {
  void refreshModels();
});
thinkingLevelSelect.addEventListener('change', () => {
  globalThis.localStorage.setItem('loom.thinking-level', thinkingLevelSelect.value);
  void disposeCodingSession();
});
availableModelsSelect.addEventListener('change', () => {
  if (availableModelsSelect.value === '') return;
  const selected = availableModels.find((entry) => entry.id === availableModelsSelect.value);
  if (selected === undefined) return;
  modelInput.value = selected.model;
  renderDiscoveredModels(availableModels);
  modelInput.dispatchEvent(new Event('change'));
});
modelInput.addEventListener('change', () => {
  renderDiscoveredModels(availableModels);
  updateControls();
  void disposeCodingSession();
});

transportStatusElement.textContent = 'ChatGPT';
transportStatusElement.dataset.mode = 'direct';
setStatus('');
syncChatGPTStatus();
updateControls();

if (hosted && companionId.value) checkCompanion(false);
void restoreProject();
globalThis.addEventListener('pagehide', () => {
  chatgptClient.dispose();
});
