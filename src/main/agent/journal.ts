import { rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hash, readText, resolveInside } from './workspace.ts';

interface Entry {
  /** Content before the task touched the file; null if it did not exist. */
  original: string | null;
  written: string;
  /** Topmost folder that had to be created for this file. */
  createdDir?: string;
}

/** Remembers what the file tools changed during a task, so that it can be undone. */
export class Journal {
  private entries = new Map<string, Entry>();

  get size() {
    return this.entries.size;
  }

  files(root: string): string[] {
    return [...this.entries.keys()].map((f) => path.relative(root, f));
  }

  /** What the task did to each file so far: its content before, and now. Deleted or unreadable files are left out. */
  async changes(): Promise<{ file: string; original: string | null; current: string }[]> {
    const list = [];
    for (const [file, e] of this.entries) {
      const current = await readText(file).catch(() => null);
      if (current !== null && current !== e.original) list.push({ file, original: e.original, current });
    }
    return list;
  }

  record(file: string, before: string | null, after: string, createdDir?: string) {
    const known = this.entries.get(file);
    this.entries.set(file, {
      original: known ? known.original : before,
      written: hash(after),
      createdDir: known?.createdDir ?? createdDir,
    });
  }

  clear() {
    this.entries.clear();
  }

  /** Restores every file, except those someone else changed since: their work is never overwritten. */
  async rollback(root: string): Promise<{ restored: number; skipped: string[] }> {
    let restored = 0;
    const skipped: string[] = [];
    for (const [file, e] of [...this.entries].reverse()) {
      try {
        await resolveInside(root, file, true);
        const now = await readText(file);
        const untouched = now !== null && hash(now) === e.written;
        if (!untouched && now !== e.original) {
          skipped.push(path.relative(root, file));
          continue;
        }
        if (e.original !== null) await writeFile(file, e.original, 'utf8');
        else {
          await rm(file, { force: true });
          if (e.createdDir) await removeEmpty(path.dirname(file), e.createdDir);
        }
        this.entries.delete(file);
        restored++;
      } catch {
        skipped.push(path.relative(root, file));
      }
    }
    return { restored, skipped };
  }
}

/** Removes folders from dir up to top, stopping at the first one that is not empty. */
async function removeEmpty(dir: string, created: string) {
  const top = created.replace(/^\\\\\?\\/, ''); // mkdir reports its result with the \\?\ prefix.
  while (dir.length >= top.length) {
    try {
      await rmdir(dir);
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
}
