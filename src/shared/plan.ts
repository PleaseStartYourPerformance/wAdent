export const STEP_ACTIONS = [
  'click', 'type', 'press', 'select', 'reload',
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
  | { type: 'browser'; name: string; page: string; steps: Step[] };

export interface Plan {
  summary: string;
  steps: string[];
  checks: Check[];
}

export interface CheckResult {
  name: string;
  type: Check['type'];
  passed: boolean;
  detail: string;
  durationMs: number;
  /** JPEG data URL. */
  screenshot?: string;
}

export interface Round {
  round: number;
  results: CheckResult[];
}

export function describeStep(s: Step): string {
  const target = `${s.selector ?? ''}${s.contains ? `（含“${s.contains}”）` : ''}`;
  switch (s.action) {
    case 'click': return `点击 ${target}`;
    case 'type': return `在 ${target} 输入“${s.value}”`;
    case 'press': return `按键 ${s.value}`;
    case 'select': return `在 ${target} 选择“${s.value}”`;
    case 'reload': return '刷新页面';
    case 'expect_text': return `应看到 ${target} 显示“${s.value}”`;
    case 'expect_visible': return `应看到 ${target}`;
    case 'expect_hidden': return `不应看到 ${target}`;
    case 'expect_count': return `${target} 应有 ${s.count} 个`;
  }
}
