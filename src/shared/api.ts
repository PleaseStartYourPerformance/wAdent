import type { CheckResult, Plan } from './plan.ts';

export interface AppInfo {
  version: string;
  electron: string;
  node: string;
  chrome: string;
}

/** Settings as the UI sees them. The key itself never leaves the main process. */
export interface SettingsView {
  baseUrl: string;
  model: string;
  hasKey: boolean;
  workspace: string | null;
}

export interface SettingsInput {
  baseUrl: string;
  model: string;
  /** Empty keeps the stored key. */
  apiKey: string;
}

export type ApprovalDetail =
  | { kind: 'edit'; path: string; isNew: boolean; patch: string }
  | { kind: 'command'; command: string; cwd: string }
  | { kind: 'plan'; plan: Plan };

export type ApprovalAnswer = 'allow' | 'allow-edits' | 'reject';

export type AgentEvent =
  | { type: 'thinking'; delta: string }
  | { type: 'text'; delta: string }
  | { type: 'tool-start'; id: string; name: string; title: string }
  | { type: 'approval'; id: string; detail: ApprovalDetail }
  | { type: 'tool-end'; id: string; ok: boolean; output: string }
  | { type: 'verify-start'; round: number; names: string[] }
  | { type: 'verify-end'; round: number; results: CheckResult[] }
  | { type: 'changes'; files: number }
  | { type: 'usage'; input: number; output: number }
  | { type: 'done'; status: 'finished' | 'stopped' | 'error'; message?: string };

/** Everything the UI may ask of the main process. */
export interface WadentApi {
  getAppInfo(): Promise<AppInfo>;
  getSettings(): Promise<SettingsView>;
  saveSettings(input: SettingsInput): Promise<SettingsView>;
  pickWorkspace(): Promise<SettingsView>;
  send(text: string): Promise<void>;
  stop(): Promise<void>;
  reset(): Promise<void>;
  answerApproval(id: string, answer: ApprovalAnswer): Promise<void>;
  /** Undoes the file changes of the last task. */
  rollback(): Promise<{ restored: number; skipped: string[] }>;
  /** Returns the saved path, or null when cancelled. */
  exportReport(): Promise<string | null>;
  onEvent(listener: (event: AgentEvent) => void): () => void;
}

declare global {
  interface Window {
    wadent: WadentApi;
  }
}
