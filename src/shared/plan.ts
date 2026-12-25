export const STEP_ACTIONS = [
  'click', 'type', 'press', 'select', 'reload', 'scroll', 'wait',
  'expect_text', 'expect_visible', 'expect_hidden', 'expect_count',
] as const;

export interface Step {
  action: (typeof STEP_ACTIONS)[number];
  selector?: string;
  /** Narrows the selector to elements showing this text. */
  contains?: string;
  value?: string;
  count?: number;
}

export type Check =
  | { type: 'command'; name: string; command: string }
  | {
      type: 'browser';
      name: string;
      /** Project HTML file to open, or a path like / when serve+url is used. */
      page: string;
      steps: Step[];
      /** Optional dev-server command; verification starts it, waits for url, then kills it. */
      serve?: string;
      /** URL to open instead of serving page from disk. Only with serve. */
      url?: string;
    };

export interface Plan {
  summary: string;
  steps: string[];
  checks: Check[];
  /** Names of guards that this task intentionally makes obsolete. */
  retire?: string[];
}

export interface CheckResult {
  name: string;
  type: Check['type'];
  passed: boolean;
  detail: string;
  durationMs: number;
  /** JPEG data URL. */
  screenshot?: string;
  /** The page could not even be operated as described, so nothing was judged. */
  stuck?: boolean;
  /** Absent for the checks of the plan itself. */
  source?: 'guard';
}

/** A check from an earlier task that must keep passing. */
export interface Guard {
  check: Check;
  task: string;
  date: string;
  /** False for a command that was not approved on this computer; it is not run. */
  trusted: boolean;
}

export interface ExamResult extends CheckResult {
  check: Check;
  basis: string;
  verdict: 'passed' | 'failed' | 'invalid';
}

/** Questions by an independent examiner that the author of the code had not seen. */
export interface Exam {
  results: ExamResult[];
  /** Questions thrown away because they were invalid or not based on the user's words. */
  dropped: number;
  note?: string;
  decision?: 'fix' | 'ignore';
}

/** A deliberate fault, and the check that noticed it. */
export interface Fault {
  file: string;
  line: number;
  what: string;
  before: string;
  after: string;
  caughtBy: string | null;
}

export interface Drill {
  faults: Fault[];
  note?: string;
}

/** What the verification browser is doing right now. */
export interface Live {
  check: string;
  step?: string;
  /** JPEG data URL. */
  image?: string;
  /** Mouse position as a fraction of the page. */
  at?: { x: number; y: number };
}

export interface Round {
  round: number;
  results: CheckResult[];
}

/** Two checks with the same key test the same thing, whatever they are called. */
export const checkKey = (c: Check): string =>
  JSON.stringify(c.type === 'command' ? [c.command] : [c.page, c.serve ?? '', c.url ?? '', c.steps.map((s) => [s.action, s.selector, s.contains, s.value, s.count])]);

export function describeStep(s: Step): string {
  const target = `${s.selector ?? ''}${s.contains ? `（含“${s.contains}”）` : ''}`;
  switch (s.action) {
    case 'click': return `点击 ${target}`;
    case 'type': return `在 ${target} 输入“${s.value}”`;
    case 'press': return `按键 ${s.value}`;
    case 'select': return `在 ${target} 选择“${s.value}”`;
    case 'reload': return '刷新页面';
    case 'scroll': return `滚动到 ${target}`;
    case 'wait': return `等待 ${s.value ?? ''}毫秒`;
    case 'expect_text': return `应看到 ${target} 显示“${s.value}”`;
    case 'expect_visible': return `应看到 ${target}`;
    case 'expect_hidden': return `不应看到 ${target}`;
    case 'expect_count': return `${target} 应有 ${s.count} 个`;
  }
}
