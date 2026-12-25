import { diffLines } from 'diff';
import path from 'node:path';

/** One deliberate way to damage the work, to see whether any check notices. */
export interface Variant {
  /** Absolute path. */
  file: string;
  line: number;
  what: string;
  before: string;
  after: string;
  /** The whole damaged file. */
  content: string;
}

const CODE = /\.(html?|[cm]?[jt]sx?|py|go|rs|java|cs|php|rb|vue|svelte)$/i;
const TEST = /(^|[\\/])(tests?|__tests__)[\\/]|[._-](test|spec)\.[^.\\/]+$|(^|[\\/])test_[^\\/]*\.py$/i;
/** Blocks shorter than this are covered well enough by undoing them whole. */
const SMALL_BLOCK = 8;

const RULES: [what: string, find: RegExp, put: string][] = [
  ['反转相等判断', / === /, ' !== '],
  ['反转不等判断', / !== /, ' === '],
  ['反转大小比较', / > /, ' <= '],
  ['反转大小比较', / < /, ' >= '],
  ['反转大小比较', / >= /, ' < '],
  ['反转大小比较', / <= /, ' > '],
  ['把“并且”改成“或者”', / && /, ' || '],
  ['把“或者”改成“并且”', / \|\| /, ' && '],
  ['把加改成减', / \+ (?!['"`])/, ' - '],
  ['去掉首尾空格处理', /\.trim\(\)/, ''],
  ['让添加不生效', /\.push\(/, '.concat('],
  ['让筛选不生效', /\.filter\(/, '.map('],
  ['反转条件', /\bif \(([^()]+)\)/, 'if (!($1))'],
  ['反转真假', /\btrue\b/, 'false'],
  ['反转真假', /\bfalse\b/, 'true'],
];
/** A line that is nothing but one call or property assignment, such as "save();": removing it keeps the syntax valid. */
const LONE_ASSIGNMENT = /^\s*(?!this\b|module\b|exports\b)[\w$]+(\.[\w$]+)+ = (?!.*=>)[^{}]*;\s*$/;
const LONE_CALL = /^\s*(?!return\b|await\b|super\b|import\b|require\b)[\w$.]+\([^{}]*\);\s*$/;

/** For each line, whether it holds program code; in HTML only the inside of script elements does. */
function codeLines(file: string, lines: string[]): boolean[] {
  if (!/\.(html?|vue|svelte)$/i.test(file)) return lines.map(() => true);
  let inside = false;
  return lines.map((l) => {
    if (!inside && /<script\b/i.test(l)) {
      inside = !/<\/script>/i.test(l);
      return false;
    }
    if (inside && /<\/script>/i.test(l)) inside = false;
    return inside;
  });
}

function damage(line: string): { what: string; after: string } | null {
  if (/^\s*(\/\/|\/?\*|#|import\b|export \{)/.test(line)) return null;
  if (LONE_CALL.test(line) || LONE_ASSIGNMENT.test(line)) return { what: '删掉这一步', after: '' };
  for (const [what, find, put] of RULES) if (find.test(line)) return { what, after: line.replace(find, put) };
  return null;
}

const spread = <T>(items: T[], max: number): T[] =>
  items.length <= max ? items : Array.from({ length: max }, (_, i) => items[Math.floor((i * items.length) / max)]!);

/** Undoes each separate change of an edited file, and plants small faults in larger blocks of new code. */
export function makeVariants(file: string, original: string | null, current: string): { undone: Variant[]; planted: Variant[] } {
  const undone: Variant[] = [];
  const planted: Variant[] = [];
  if (!CODE.test(file) || TEST.test(file)) return { undone, planted };

  const lines = current.split('\n');
  const isCode = codeLines(file, lines);
  const parts = original === null ? [{ value: current, added: true, removed: false }] : diffLines(original, current);
  const fresh = new Set<number>();

  let at = 0; // Lines of the current file already passed.
  for (let i = 0; i < parts.length; ) {
    const p = parts[i]!;
    if (!p.added && !p.removed) {
      at += p.value.split('\n').length - 1;
      i++;
      continue;
    }
    let end = i;
    let added = '';
    let removed = '';
    while (end < parts.length && (parts[end]!.added || parts[end]!.removed)) {
      if (parts[end]!.added) added += parts[end]!.value;
      else removed += parts[end]!.value;
      end++;
    }
    const count = added ? added.replace(/\n$/, '').split('\n').length : 0;
    if (original === null || count > SMALL_BLOCK) for (let n = at; n < at + count; n++) fresh.add(n);
    const touchesCode = !/\.html?$/i.test(file) || count === 0 || isCode.slice(at, at + count).some(Boolean) || /<\w/.test(added);
    if (original !== null && added.trim() !== removed.trim() && touchesCode) {
      const content = parts.map((q, n) => (n >= i && n < end ? (q.added ? '' : q.value) : q.removed ? '' : q.value)).join('');
      undone.push({ file, line: at + 1, what: '撤掉这处改动', before: added.trim(), after: removed.trim(), content });
    }
    at += added.split('\n').length - 1;
    i = end;
  }

  for (const n of fresh) {
    const line = lines[n] ?? '';
    const d = isCode[n] ? damage(line) : null;
    if (!d) continue;
    const content = lines.with(n, d.after).join('\n');
    planted.push({ file, line: n + 1, what: d.what, before: line.trim(), after: d.after.trim(), content });
  }
  return { undone, planted };
}

/** At most max variants: undone changes first, the rest spread evenly over the new code. */
export function pickVariants(changes: { file: string; original: string | null; current: string }[], max: number): Variant[] {
  const all = changes.map((c) => makeVariants(c.file, c.original, c.current));
  const undone = spread(all.flatMap((v) => v.undone), max);
  const planted = all.flatMap((v) => v.planted);
  return [...undone, ...spread(planted, max - undone.length)].sort(
    (a, b) => path.basename(a.file).localeCompare(path.basename(b.file)) || a.line - b.line,
  );
}
