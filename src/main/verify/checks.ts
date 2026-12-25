import type { Check, CheckResult, Plan } from '../../shared/plan.ts';
import { runCommand } from '../agent/command.ts';

type Outcome = Pick<CheckResult, 'passed' | 'detail' | 'screenshot'>;
export type BrowserCheck = Extract<Check, { type: 'browser' }>;
export type BrowserRunner = (root: string, check: BrowserCheck, signal: AbortSignal) => Promise<Outcome>;

const COMMAND_TIMEOUT = 180;

async function runOne(root: string, check: Check, browser: BrowserRunner, signal: AbortSignal): Promise<Outcome> {
  if (check.type === 'browser') return browser(root, check, signal);
  const r = await runCommand(check.command, root, COMMAND_TIMEOUT * 1000, signal);
  const head = r.ended === 'timeout' ? `超过 ${COMMAND_TIMEOUT} 秒未结束，已终止` : `退出码 ${r.exitCode}`;
  return { passed: r.ended === 'exit' && r.exitCode === 0, detail: `> ${check.command}\n${head}\n${r.output}`.trim() };
}

/** Runs the approved checks one by one. The verdict comes only from here, never from the model. */
export async function runChecks(root: string, plan: Plan, browser: BrowserRunner, signal: AbortSignal): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const check of plan.checks) {
    if (signal.aborted) break;
    const started = Date.now();
    let outcome: Outcome;
    try {
      outcome = await runOne(root, check, browser, signal);
    } catch (e) {
      outcome = { passed: false, detail: e instanceof Error ? e.message : String(e) };
    }
    results.push({ name: check.name, type: check.type, ...outcome, durationMs: Date.now() - started });
  }
  return results;
}
