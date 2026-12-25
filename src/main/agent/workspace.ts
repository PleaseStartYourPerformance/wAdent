import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

/** An expected failure whose message is meant for the model to read and act on. */
export class ToolError extends Error {}

export const hash = (text: string) => createHash('sha256').update(text).digest('hex');

function relativeInside(root: string, target: string): string | null {
  const rel = path.relative(root, target);
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : rel;
}

// Windows ignores trailing dots and spaces, so ".git." is the same folder as ".git".
export const passesThrough = (rel: string, folder: string) =>
  rel.split(path.sep).some((s) => s.replace(/[. ]+$/, '').toLowerCase() === folder);
const touchesGit = (rel: string) => passesThrough(rel, '.git');

/**
 * Resolves a model-supplied path and refuses anything outside the workspace,
 * including escapes through symlinks and junctions.
 */
export async function resolveInside(root: string, input: string, forWrite = false): Promise<string> {
  const target = path.resolve(root, input);
  const rel = relativeInside(root, target);
  if (rel === null) throw new ToolError(`路径在项目文件夹之外，不允许访问：${input}`);
  if (rel.includes(':') || rel.includes('\0')) throw new ToolError(`路径不合法：${input}`);

  let existing = target;
  while (!(await lstat(existing).catch(() => null))) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const realRoot = await realpath(root);
  const real = await realpath(existing).catch(() => null);
  const realRel = real === null ? null : relativeInside(realRoot, real);
  if (realRel === null) throw new ToolError(`路径通过链接指向项目文件夹之外，不允许访问：${input}`);
  if (forWrite && (touchesGit(rel) || touchesGit(realRel))) {
    throw new ToolError('不允许直接修改 .git 目录');
  }
  return target;
}

/** Reads UTF-8 text, or returns null when the file does not exist. A BOM is preserved. */
export async function readText(file: string): Promise<string | null> {
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'EISDIR') throw new ToolError('这是一个文件夹，不是文件');
    throw e;
  }
  if (bytes.includes(0)) throw new ToolError('这是二进制文件，无法按文本处理');
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ToolError('文件不是 UTF-8 编码，为避免损坏内容，不做处理');
  }
}
