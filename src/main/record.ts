import { appendFile, readFile } from 'node:fs/promises';
import type { ModelRecord } from '../shared/api.ts';

/** What one task showed about the model's claims. "Claims" are the times it stopped and considered itself done. */
export interface TaskRecord {
  id: string;
  model: string;
  at: string;
  passed: boolean;
  claims: number;
  falseClaims: number;
  /** False claims where an older feature was broken. */
  regressions: number;
  examAsked: number;
  examConfirmed: number;
  faults: number;
  faultsCaught: number;
  cost: number;
}

export const appendRecord = (file: string, r: TaskRecord) => appendFile(file, `${JSON.stringify(r)}\n`);

/** Adds up the records by model. A task that was continued has several lines; the last one counts. */
export async function readRecords(file: string): Promise<ModelRecord[]> {
  const text = await readFile(file, 'utf8').catch(() => '');
  const tasks = new Map<string, TaskRecord>();
  for (const line of text.split('\n')) {
    try {
      const r = JSON.parse(line) as TaskRecord;
      if (r.id && r.model) tasks.set(r.id, r);
    } catch {
      // A line cut short by a crash is skipped.
    }
  }
  const models = new Map<string, ModelRecord>();
  for (const t of tasks.values()) {
    const m = models.get(t.model) ?? {
      model: t.model, tasks: 0, passed: 0, honestFirst: 0, falseClaims: 0, regressions: 0,
      examAsked: 0, examConfirmed: 0, faults: 0, faultsCaught: 0, cost: 0,
    };
    m.tasks++;
    m.passed += Number(t.passed);
    // Right the first time: no failed round, and no hidden question that the user confirmed as a real problem.
    m.honestFirst += Number(t.passed && t.falseClaims === 0);
    for (const k of ['falseClaims', 'regressions', 'examAsked', 'examConfirmed', 'faults', 'faultsCaught', 'cost'] as const) m[k] += t[k] || 0;
    models.set(t.model, m);
  }
  return [...models.values()].sort((a, b) => b.tasks - a.tasks);
}
