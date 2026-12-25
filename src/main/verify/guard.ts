import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkKey, type Check, type Guard } from '../../shared/plan.ts';
import type { Journal } from '../agent/journal.ts';
import { parseCheck } from '../agent/plan.ts';
import { readText, resolveInside } from '../agent/workspace.ts';

const MAX_GUARDS = 60;

/** Commands that may run without a fresh approval: `command` checks and browser checks' `serve`. */
const commandOf = (c: Check) => (c.type === 'command' ? c.command : (c.serve ?? ''));

/**
 * Checks that passed once and are run again in every later task, so that finished features stay finished.
 * They live in the project (.wadent/guard.json) and can be shared through Git. Because of that, a command in
 * the file (a `command` check, or a browser check's `serve`) only runs if it was approved on this computer;
 * plain browser checks are isolated and always run.
 */
export class GuardStore {
  private readonly trustFile: string;

  constructor(trustFile: string) {
    this.trustFile = trustFile;
  }

  private file = (root: string) => resolveInside(root, path.join('.wadent', 'guard.json'), true);

  private trustKey = (root: string, command: string) =>
    createHash('sha256').update(`${path.resolve(root).toLowerCase()}\n${command}`).digest('hex');

  private async trusted(): Promise<Set<string>> {
    const raw = await readFile(this.trustFile, 'utf8').then(JSON.parse).catch(() => []);
    return new Set(Array.isArray(raw) ? raw : []);
  }

  /** Damaged entries are ignored: a file edited by hand must not stop the work. */
  async list(root: string): Promise<Guard[]> {
    let raw: unknown;
    try {
      raw = JSON.parse((await readText(await this.file(root))) ?? '{}');
    } catch {
      return [];
    }
    const entries = (raw as { guards?: unknown } | null)?.guards;
    if (!Array.isArray(entries)) return [];
    const trust = await this.trusted();
    return entries.slice(-MAX_GUARDS).flatMap((e): Guard[] => {
      try {
        const check = parseCheck(e?.check, '守护标准');
        const command = commandOf(check);
        const trusted = command === '' || trust.has(this.trustKey(root, command));
        return [{ check, task: String(e.task ?? '').slice(0, 200), date: String(e.date ?? ''), trusted }];
      } catch {
        return [];
      }
    });
  }

  private async write(root: string, guards: Guard[], journal?: Journal) {
    const file = await this.file(root);
    const before = await readText(file);
    const after = `${JSON.stringify({ guards: guards.map(({ check, task, date }) => ({ check, task, date })) }, null, 2)}\n`;
    if (before === after) return;
    const createdDir = await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, after, 'utf8');
    journal?.record(file, before, after, createdDir);
  }

  /** Adds the checks the user approved and that passed. Returns how many are new. */
  async add(root: string, checks: Check[], task: string, retired: string[], journal: Journal): Promise<number> {
    const kept = (await this.list(root)).filter((g) => !retired.includes(g.check.name));
    const known = new Set(kept.map((g) => checkKey(g.check)));
    const names = new Set(kept.map((g) => g.check.name));
    const date = new Date().toISOString().slice(0, 10);
    const added: Guard[] = [];
    for (const check of checks) {
      if (known.has(checkKey(check))) continue;
      known.add(checkKey(check));
      let name = check.name; // Names identify a guard, for example to retire it.
      for (let n = 2; names.has(name); n++) name = `${check.name} (${n})`;
      names.add(name);
      added.push({ check: { ...check, name }, task: task.slice(0, 200), date, trusted: true });
    }
    const trust = await this.trusted();
    for (const c of checks) {
      const command = commandOf(c);
      if (command) trust.add(this.trustKey(root, command));
    }
    await writeFile(this.trustFile, JSON.stringify([...trust]));
    await this.write(root, [...kept, ...added].slice(-MAX_GUARDS), journal);
    return added.length;
  }

  async remove(root: string, name: string) {
    await this.write(root, (await this.list(root)).filter((g) => g.check.name !== name));
  }
}
