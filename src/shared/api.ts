import type { CheckResult, Drill, Exam, Guard, Live, Plan } from './plan.ts';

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
  /** After the checks pass, also run the hidden questions and the fault drill. */
  strict: boolean;
  /** Play browser checks slowly enough to watch. */
  slow: boolean;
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
  | { kind: 'plan'; plan: Plan }
  | { kind: 'exam'; failed: number };

export type ApprovalAnswer = 'allow' | 'allow-edits' | 'allow-run' | 'reject';

export type AgentEvent =
  | { type: 'thinking'; delta: string }
  | { type: 'text'; delta: string }
  | { type: 'tool-start'; id: string; name: string; title: string }
  | { type: 'approval'; id: string; detail: ApprovalDetail }
  | { type: 'tool-end'; id: string; ok: boolean; output: string; image?: string }
  | { type: 'verify-start'; round: number; names: string[] }
  | { type: 'verify-end'; round: number; results: CheckResult[] }
  | { type: 'live'; live: Live }
  | { type: 'exam-start' }
  | { type: 'exam-end'; exam: Exam }
  | { type: 'drill-start' }
  | { type: 'drill-end'; drill: Drill }
  | { type: 'guarded'; added: number; total: number }
  | { type: 'changes'; files: number }
  | { type: 'usage'; input: number; output: number; cost: number | null }
  | { type: 'compacted'; dropped: number }
  | { type: 'done'; status: 'finished' | 'stopped' | 'error'; message?: string };

/** How reliable a model's "done" has been, added up over all tasks on this computer. */
export interface ModelRecord {
  model: string;
  tasks: number;
  passed: number;
  /** Tasks whose first "done" was true. */
  honestFirst: number;
  falseClaims: number;
  regressions: number;
  examAsked: number;
  examConfirmed: number;
  faults: number;
  faultsCaught: number;
  cost: number;
}

/** Everything the UI may ask of the main process. */
export interface WadentApi {
  getAppInfo(): Promise<AppInfo>;
  getSettings(): Promise<SettingsView>;
  saveSettings(input: SettingsInput): Promise<SettingsView>;
  setOptions(options: Pick<SettingsView, 'strict' | 'slow'>): Promise<SettingsView>;
  pickWorkspace(): Promise<SettingsView>;
  send(text: string): Promise<void>;
  stop(): Promise<void>;
  reset(): Promise<void>;
  answerApproval(id: string, answer: ApprovalAnswer): Promise<void>;
  /** Undoes the file changes of the last task. */
  rollback(): Promise<{ restored: number; skipped: string[] }>;
  listGuards(): Promise<Guard[]>;
  removeGuard(name: string): Promise<Guard[]>;
  getRecords(): Promise<ModelRecord[]>;
  /** Returns the saved path, or null when cancelled. */
  exportReport(): Promise<string | null>;
  onEvent(listener: (event: AgentEvent) => void): () => void;
}

declare global {
  interface Window {
    wadent: WadentApi;
  }
}
