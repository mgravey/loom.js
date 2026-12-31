// Identify the actual extension release in Options and on all outgoing requests.
export const COMPANION_VERSION = '0.2.3';
export const CODEX_MODEL_ORIGINATOR = 'loom_extension_experiment';

const reasoningEfforts = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const;
export type CodexReasoningEffort = (typeof reasoningEfforts)[number];

export function isCodexReasoningEffort(value: unknown): value is CodexReasoningEffort {
  return reasoningEfforts.some((level) => level === value);
}

export function codexModelHeaders(accessToken: string, accountId: string) {
  return {
    Authorization: `Bearer ${accessToken}`,
    'ChatGPT-Account-ID': accountId,
    originator: CODEX_MODEL_ORIGINATOR,
    version: `loom.js/${COMPANION_VERSION}`,
  };
}
