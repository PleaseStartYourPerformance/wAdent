import { cp, lstat, mkdtemp, readdir, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Check, CheckResult, Drill, Fault } from '../../shared/plan.ts';
import { runCommand } from '../agent/command.ts';
import type { BrowserCheck, BrowserRunner } from './checks.ts';
import { pickVariants, type Variant } from './faults.ts';

const MAX_FAULTS = 10;
const BUDGET = 75_000;
/** Commands slower than this would make the drill take too long. */
const MAX_COMMAND = 8_000;
const MAX_COPY_FILES = 2_000;
const MAX_COPY_BYTES = 40_000_000;
const LEFT_OUT = new Set(['.git', 'node_modules', 'release', '.cache', '.wadent', '.venv']);

export interface DrillInput {
  root: string;
  changes: { file: string; original: string | null; current: string }[];
  checks: Check[];
  /** The last results, to know how long each check takes. */
  results: CheckResult[];
  browser: BrowserRunner;
  signal: AbortSignal;
}

/** Copies the project to a temp folder. Returns null when it is too big for that. */
async function copyProject(root: string): Promise<{ dir: string; remove(): Promise<void> } | null> {
  let files = 0;
  let bytes = 0;
  const measure = async (dir: string): Promise<boolean> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory() && !LEFT_OUT.has(e.name)) {
        if (!(await measure(full))) return false;
      } else if (e.isFile()) {
        bytes += (await stat(full)).size;
        if (++files > MAX_COPY_FILES || bytes > MAX_COPY_BYTES) return false;
      }
    }
    return true;
  };
  if (!(await measure(root))) return null;

  const dir = await mkdtemp(path.join(tmpdir(), 'wadent-drill-'));
  const link = path.join(dir, 'node_modules');
  const remove = async () => {
    // The link goes first and alone, so that nothing can reach the user's real node_modules through it.
    await unlink(link).catch(() => {});
    if (await lstat(link).catch(() => null)) return;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  };
  try {
    await cp(root, dir, {
      recursive: true,
      filter: async (from) => !LEFT_OUT.has(path.basename(from)) && !(await lstat(from)).isSymbolicLink() || from === root,
    });
    const modules = path.join(root, 'node_modules');
    if ((await stat(modules).catch(() => null))?.isDirectory()) await symlink(modules, link, 'junction');
  } catch (e) {
    await remove();
    throw e;
  }
  return { dir, remove };
}

/**
 * Damages the finished work on purpose and runs the checks again: a fault nobody notices marks a gap in the checks.
 * The project itself is never touched. Pages get the damaged file from memory; commands run in a temporary copy.
 */
export async function runDrill(d: DrillInput): Promise<Drill> {
  const variants = pickVariants(d.changes, MAX_FAULTS);
  if (variants.length === 0) return { faults: [], note: '这次没有适合做演习的代码改动' };
  const took = new Map(d.results.map((r) => [r.name, r.durationMs]));
  const pages = d.checks.filter((c): c is BrowserCheck => c.type === 'browser');
  const commands = d.checks.filter(
    (c) => c.type === 'command' && (took.get(c.name) ?? Infinity) < MAX_COMMAND && !c.command.toLowerCase().includes(d.root.toLowerCase()),
  ) as Extract<Check, { type: 'command' }>[];
  const deadline = Date.now() + BUDGET;
  const stop = () => d.signal.aborted || Date.now() > deadline;
  const caught = new Map<Variant, string>();
  const tried = new Set<Variant>();

  // Pages are independent windows, so a few can run at once.
  const queue = pages.length ? [...variants] : [];
  const worker = async () => {
    for (let v = queue.shift(); v && !stop(); v = queue.shift()) {
      const overlay = new Map([[v.file.toLowerCase(), v.content]]);
      let complete = true;
      for (const check of pages) {
        if (stop()) {
          complete = false;
          break;
        }
        const r = await d.browser(d.root, check, d.signal, { overlay, quick: true });
        if (!r.passed && !d.signal.aborted) {
          caught.set(v, check.name);
          break;
        }
      }
      if (complete) tried.add(v);
    }
  };
  await Promise.all([worker(), worker(), worker()]);

  const rest = variants.filter((v) => !caught.has(v));
  if (commands.length && rest.length && !stop()) {
    const copy = await copyProject(d.root);
    if (copy) {
      try {
        for (const v of rest) {
          if (stop()) {
            tried.delete(v);
            continue;
          }
          const target = path.join(copy.dir, path.relative(d.root, v.file));
          await writeFile(target, v.content, 'utf8');
          tried.add(v);
          for (const c of commands) {
            const limit = Math.max(10_000, 3 * took.get(c.name)!);
            const r = await runCommand(c.command, copy.dir, limit, d.signal);
            if (d.signal.aborted) break;
            if (r.ended !== 'exit' || r.exitCode !== 0) {
              caught.set(v, c.name);
              break;
            }
          }
          const original = d.changes.find((c) => c.file === v.file)!.current;
          await writeFile(target, original, 'utf8');
        }
      } finally {
        await copy.remove();
      }
    }
  }

  const faults = variants
    .filter((v) => tried.has(v) || caught.has(v))
    .map((v): Fault => ({
      file: path.relative(d.root, v.file).replaceAll('\\', '/'),
      line: v.line,
      what: v.what,
      before: v.before.slice(0, 300),
      after: v.after.slice(0, 300),
      caughtBy: caught.get(v) ?? null,
    }));
  const note = faults.length === 0 ? '没有能在演习中重复运行的标准'
    : faults.length < variants.length ? `时间有限，只试了 ${variants.length} 处中的 ${faults.length} 处` : undefined;
  return { faults, note };
}
