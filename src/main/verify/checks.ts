import type { Check, CheckResult, Live } from '../../shared/plan.ts';
import { runCommand } from '../agent/command.ts';

export type Outcome = Pick<CheckResult, 'passed' | 'detail' | 'screenshot' | 'stuck'>;
export type BrowserCheck = Extract<Check, { type: 'browser' }>;

export interface BrowserOptions {
  /** File contents to serve instead of the real ones, by lower-case absolute path. */
  overlay?: Map<string, string>;
  /** Short waits and no screenshot, for runs that are expected to fail. */
  quick?: boolean;
  /** Slow enough for a person to follow. */
  slow?: boolean;
  width?: number;
  /** Adds the visible text of the page to the detail. */
  text?: boolean;
  /** Serve commands approved on this computer (guards); others are refused. */
  trusted?: Set<string>;
  onLive?(live: Live): void;
}
export type BrowserRunner = (root: string, check: BrowserCheck, signal: AbortSignal, options?: BrowserOptions) => Promise<Outcome>;

const COMMAND_TIMEOUT = 180;

async function runOne(root: string, check: Check, browser: BrowserRunner, signal: AbortSignal, options: BrowserOptions): Promise<Outcome> {
  if (check.type === 'browser') {
    // Only guard runs pass `trusted`; plan checks were approved with the plan itself.
    if (check.serve && options.trusted && !options.trusted.has(check.serve)) {
      return { passed: false, detail: `这条守护标准会启动命令“${check.serve}”，但它没有在这台电脑上批准过，没有执行。` };
    }
    return browser(root, check, signal, options);
  }
  const r = await runCommand(check.command, root, COMMAND_TIMEOUT * 1000, signal);
  const head = r.ended === 'timeout' ? `超过 ${COMMAND_TIMEOUT} 秒未结束，已终止` : `退出码 ${r.exitCode}`;
  return { passed: r.ended === 'exit' && r.exitCode === 0, detail: `> ${check.command}\n${head}\n${r.output}`.trim() };
}

/**
 * Runs the checks and returns the results in the same order. The verdict comes only from here, never from the model.
 * Several browser checks may run at once; commands never do, since they share the project folder.
 */
export async function runChecks(
  root: string,
  checks: Check[],
  browser: BrowserRunner,
  signal: AbortSignal,
  options: BrowserOptions = {},
  parallel = 1,
): Promise<CheckResult[]> {
  const results: (CheckResult | undefined)[] = checks.map(() => undefined);
  const run = async (i: number) => {
    if (signal.aborted) return;
    const check = checks[i]!;
    const started = Date.now();
    let outcome: Outcome;
    try {
      outcome = await runOne(root, check, browser, signal, options);
    } catch (e) {
      outcome = { passed: false, detail: e instanceof Error ? e.message : String(e) };
    }
    results[i] = { name: check.name, type: check.type, ...outcome, durationMs: Date.now() - started };
  };
  const queue: number[] = [];
  for (const [i, check] of checks.entries()) {
    if (parallel > 1 && check.type === 'browser') queue.push(i);
    else await run(i);
  }
  await Promise.all(Array.from({ length: parallel }, async () => {
    for (let i = queue.shift(); i !== undefined; i = queue.shift()) await run(i);
  }));
  return results.filter((r) => r !== undefined);
}
