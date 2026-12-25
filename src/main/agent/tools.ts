import type Anthropic from '@anthropic-ai/sdk';
import { createPatch } from 'diff';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ApprovalDetail } from '../../shared/api.ts';
import { clip, runCommand } from './command.ts';
import type { Journal } from './journal.ts';
import { hash, passesThrough, readText, resolveInside, ToolError } from './workspace.ts';

export interface ToolContext {
  root: string;
  /** Hash of each file as the model last saw it, to catch edits based on stale content. */
  seen: Map<string, string>;
  journal: Journal;
  signal: AbortSignal;
  approve(detail: ApprovalDetail): Promise<boolean>;
  /** Opens a page in the isolated browser and reports what a user would see. */
  look?(page: string, width: number): Promise<{ detail: string; screenshot?: string }>;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  /** JPEG data URL. */
  image?: string;
}

type Input = Record<string, unknown>;

interface Tool {
  description: string;
  properties: Record<string, { type: 'string' | 'integer' | 'boolean'; description: string }>;
  required: string[];
  title(input: Input): string;
  run(input: Input, ctx: ToolContext): Promise<string | { text: string; image?: string }>;
}

const IGNORED = new Set(['.git', 'node_modules', 'dist', 'build', 'release', 'out', '.cache', '.venv', '__pycache__']);
const MAX_FILES = 500;
const MAX_MATCHES = 200;
const MAX_LINES = 2000;
const MAX_SEARCH_BYTES = 1_000_000;
const MAX_DIFF_CHARS = 60_000;

const REJECTED = '用户拒绝了这个操作。不要换一种方式重复尝试，请调整方案或向用户说明。';

/** Yields files under dir. Links are not followed, so the walk cannot leave the workspace. */
async function* walk(dir: string, signal: AbortSignal): AsyncGenerator<string> {
  signal.throwIfAborted();
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (e.isDirectory() && !IGNORED.has(e.name)) yield* walk(path.join(dir, e.name), signal);
    else if (e.isFile()) yield path.join(dir, e.name);
  }
}

async function requireDir(dir: string, input: string) {
  const info = await stat(dir).catch(() => null);
  if (!info?.isDirectory()) throw new ToolError(`文件夹不存在：${input}`);
}

const show = (root: string, file: string) => path.relative(root, file).replaceAll('\\', '/') || '.';

async function applyEdit(file: string, before: string | null, after: string, ctx: ToolContext): Promise<string> {
  const rel = show(ctx.root, file);
  if (passesThrough(path.relative(ctx.root, file), '.wadent')) throw new ToolError('.wadent 由程序管理，不能修改');
  if (before === after) throw new ToolError('修改前后内容相同，没有需要写入的变化');
  const patch = createPatch(rel, before ?? '', after, '', '', { context: 3, timeout: 2000 });
  const approved = await ctx.approve({
    kind: 'edit',
    path: rel,
    isNew: before === null,
    patch: patch ?? `（改动太大，无法生成差异，以下是完整新内容）\n${after}`,
  });
  if (!approved) throw new ToolError(REJECTED);
  // The user may have edited the file, or the folder may have become a link, while deciding.
  await resolveInside(ctx.root, file, true);
  if ((await readText(file)) !== before) {
    ctx.seen.delete(file);
    throw new ToolError('等待审批期间文件被改动过，请重新读取后再修改');
  }
  const createdDir = await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, after, 'utf8');
  ctx.seen.set(file, hash(after));
  ctx.journal.record(file, before, after, createdDir);
  return `${before === null ? '已新建' : '已修改'} ${rel}`;
}

function requireFresh(file: string, content: string, ctx: ToolContext) {
  const known = ctx.seen.get(file);
  if (!known) throw new ToolError('修改已有文件前，请先用 read_file 读取它');
  if (known !== hash(content)) throw new ToolError('文件在你上次读取后被改动过，请重新读取');
}

const TOOLS: Record<string, Tool> = {
  list_files: {
    description: `递归列出文件夹中的文件，自动跳过 node_modules、dist 等目录，最多 ${MAX_FILES} 个。`,
    properties: { path: { type: 'string', description: '相对项目根目录的文件夹，默认为根目录' } },
    required: [],
    title: (i) => `列出文件 ${i.path ?? '.'}`,
    async run(input, ctx) {
      const given = (input.path as string) || '.';
      const dir = await resolveInside(ctx.root, given);
      await requireDir(dir, given);
      const files: string[] = [];
      for await (const f of walk(dir, ctx.signal)) {
        if (files.length === MAX_FILES) return `${files.join('\n')}\n…（超过 ${MAX_FILES} 个，请指定子文件夹）`;
        files.push(show(ctx.root, f));
      }
      return files.join('\n') || '（没有文件）';
    },
  },

  search_text: {
    description: '在项目文件中查找一段文字（按字面匹配，不是正则），返回 文件:行号: 内容。',
    properties: {
      query: { type: 'string', description: '要查找的文字' },
      path: { type: 'string', description: '限定的文件夹，默认为根目录' },
      ignore_case: { type: 'boolean', description: '是否忽略大小写，默认否' },
    },
    required: ['query'],
    title: (i) => `搜索 “${i.query}”`,
    async run(input, ctx) {
      const given = (input.path as string) || '.';
      const dir = await resolveInside(ctx.root, given);
      await requireDir(dir, given);
      const fold = (s: string) => (input.ignore_case ? s.toLowerCase() : s);
      const query = fold(input.query as string);
      if (!query) throw new ToolError('query 不能为空');
      const hits: string[] = [];
      for await (const f of walk(dir, ctx.signal)) {
        if ((await stat(f)).size > MAX_SEARCH_BYTES) continue;
        const text = await readText(f).catch(() => null);
        if (!text) continue;
        for (const [n, line] of text.split(/\r?\n/).entries()) {
          if (!fold(line).includes(query)) continue;
          if (hits.length === MAX_MATCHES) return `${hits.join('\n')}\n…（结果过多，请缩小范围）`;
          hits.push(`${show(ctx.root, f)}:${n + 1}: ${line.trim().slice(0, 300)}`);
        }
      }
      return hits.join('\n') || '没有找到';
    },
  },

  read_file: {
    description: `读取文本文件，每行带行号，一次最多 ${MAX_LINES} 行。行号只用于定位，不属于文件内容。`,
    properties: {
      path: { type: 'string', description: '相对项目根目录的文件路径' },
      offset: { type: 'integer', description: '从第几行开始，默认 1' },
      limit: { type: 'integer', description: `读取多少行，默认 ${MAX_LINES}` },
    },
    required: ['path'],
    title: (i) => `读取 ${i.path}`,
    async run(input, ctx) {
      const file = await resolveInside(ctx.root, input.path as string);
      const text = await readText(file);
      if (text === null) throw new ToolError(`文件不存在：${input.path}`);
      ctx.seen.set(file, hash(text));
      const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
      const from = Math.max(1, (input.offset as number) ?? 1);
      const count = Math.min(MAX_LINES, Math.max(1, (input.limit as number) ?? MAX_LINES));
      const body = lines.slice(from - 1, from - 1 + count).map((l, i) => `${from + i}\t${l}`).join('\n');
      const rest = lines.length - (from - 1 + count);
      return (body || '（该范围没有内容）') + (rest > 0 ? `\n…（后面还有 ${rest} 行，可用 offset 继续读取）` : '');
    },
  },

  write_file: {
    description: '新建文件，或整体覆盖已有文件（需先读取）。小改动请用 edit_file。执行前需要用户批准。',
    properties: {
      path: { type: 'string', description: '相对项目根目录的文件路径' },
      content: { type: 'string', description: '完整的文件内容' },
    },
    required: ['path', 'content'],
    title: (i) => `写入 ${i.path}`,
    async run(input, ctx) {
      const file = await resolveInside(ctx.root, input.path as string, true);
      const before = await readText(file);
      if (before !== null) requireFresh(file, before, ctx);
      return applyEdit(file, before, input.content as string, ctx);
    },
  },

  edit_file: {
    description: '把文件中的一段文字替换成另一段。old_text 必须与文件内容完全一致，且只出现一次。执行前需要用户批准。',
    properties: {
      path: { type: 'string', description: '相对项目根目录的文件路径' },
      old_text: { type: 'string', description: '要被替换的原文，不含行号' },
      new_text: { type: 'string', description: '替换后的内容' },
    },
    required: ['path', 'old_text', 'new_text'],
    title: (i) => `修改 ${i.path}`,
    async run(input, ctx) {
      const file = await resolveInside(ctx.root, input.path as string, true);
      const before = await readText(file);
      if (before === null) throw new ToolError(`文件不存在：${input.path}`);
      requireFresh(file, before, ctx);
      let oldText = input.old_text as string;
      let newText = input.new_text as string;
      if (!oldText) throw new ToolError('old_text 不能为空');
      if (before.includes('\r\n')) {
        // Models write \n; keep the file's own line endings.
        oldText = oldText.replace(/\r?\n/g, '\r\n');
        newText = newText.replace(/\r?\n/g, '\r\n');
      }
      const at = before.indexOf(oldText);
      if (at < 0) throw new ToolError('没有找到 old_text，请重新读取文件，确认内容和空格完全一致');
      if (before.indexOf(oldText, at + 1) >= 0) {
        throw new ToolError('old_text 出现了多次，请多带几行上下文，使它唯一');
      }
      return applyEdit(file, before, before.slice(0, at) + newText + before.slice(at + oldText.length), ctx);
    },
  },

  delete_file: {
    description: '删除项目里的一个文件。执行前需要用户批准。',
    properties: { path: { type: 'string', description: '相对项目根目录的文件路径' } },
    required: ['path'],
    title: (i) => `删除 ${i.path}`,
    async run(input, ctx) {
      const file = await resolveInside(ctx.root, input.path as string, true);
      if (passesThrough(path.relative(ctx.root, file), '.wadent')) throw new ToolError('.wadent 由程序管理，不能删除');
      const before = await readText(file);
      if (before === null) throw new ToolError(`文件不存在：${input.path}`);
      const rel = show(ctx.root, file);
      const lines = before.split(/\r?\n/);
      const patch = [
        `--- a/${rel}`, `+++ /dev/null`, `@@ -1,${Math.min(lines.length, 400)} +0,0 @@`,
        ...lines.slice(0, 400).map((l) => `-${l}`),
        lines.length > 400 ? `…（共 ${lines.length} 行）` : '',
      ].join('\n');
      const approved = await ctx.approve({ kind: 'edit', path: rel, isNew: false, patch });
      if (!approved) throw new ToolError(REJECTED);
      await resolveInside(ctx.root, file, true);
      if ((await readText(file)) !== before) {
        ctx.seen.delete(file);
        throw new ToolError('等待审批期间文件被改动过，请重新读取后再删除');
      }
      await rm(file);
      ctx.seen.delete(file);
      ctx.journal.recordDelete(file, before);
      return `已删除 ${rel}`;
    },
  },

  task_diff: {
    description: '查看本次任务通过文件工具做过的全部修改（相对任务开始前），包括新建、改动和删除的文件。不需要用户批准。',
    properties: {},
    required: [],
    title: () => '查看本次改动',
    async run(_input, ctx) {
      const changes = await ctx.journal.allChanges();
      if (changes.length === 0) return '本次任务还没有通过文件工具修改任何文件。';
      const parts: string[] = [];
      let budget = MAX_DIFF_CHARS;
      for (const c of changes) {
        const rel = show(ctx.root, c.file);
        const patch =
          c.current === null
            ? `--- a/${rel}\n+++ /dev/null\n（文件已被删除，共 ${c.original?.split('\n').length ?? 0} 行原内容）`
            : (createPatch(rel, c.original ?? '', c.current, '', '', { context: 3 }) ??
              `(新建文件，共 ${c.current.split('\n').length} 行)\n${c.current.slice(0, 2000)}`);
        if (patch.length > budget) {
          parts.push(`…（改动过大，只显示了前面部分，共 ${changes.length} 个文件）`);
          break;
        }
        budget -= patch.length;
        parts.push(patch);
      }
      return parts.join('\n').slice(0, MAX_DIFF_CHARS) || '没有改动';
    },
  },

  look_at_page: {
    description:
      '在隔离的浏览器中打开项目里的网页，返回截图、可见文字和脚本报错。改完界面后用它亲眼确认布局和内容，不需要用户批准。',
    properties: {
      page: { type: 'string', description: '项目内的 HTML 文件路径，如 index.html' },
      width: { type: 'integer', description: '窗口宽度，默认 1280；检查手机布局用 390' },
    },
    required: ['page'],
    title: (i) => `查看网页 ${i.page}${i.width ? `（宽 ${i.width}）` : ''}`,
    async run(input, ctx) {
      if (!ctx.look) throw new ToolError('当前无法打开网页');
      const width = Math.min(1920, Math.max(320, (input.width as number) ?? 1280));
      const seen = await ctx.look(input.page as string, width);
      return { text: seen.detail, image: seen.screenshot };
    },
  },

  run_command: {
    description:
      '在项目根目录执行一条 Windows PowerShell 5.1 命令，返回退出码和输出。不支持 &&，请用 ; 或 if ($?) {}。' +
      '不能交互输入；不要启动不会自己结束的程序（如开发服务器）。每次执行都需要用户批准。',
    properties: {
      command: { type: 'string', description: '要执行的命令' },
      timeout_seconds: { type: 'integer', description: '超时秒数，默认 120，最大 600' },
    },
    required: ['command'],
    title: (i) => `执行 ${i.command}`,
    async run(input, ctx) {
      const command = input.command as string;
      if (!command.trim()) throw new ToolError('command 不能为空');
      if (!(await ctx.approve({ kind: 'command', command, cwd: ctx.root }))) throw new ToolError(REJECTED);
      const seconds = Math.min(600, Math.max(1, (input.timeout_seconds as number) ?? 120));
      const r = await runCommand(command, ctx.root, seconds * 1000, ctx.signal);
      const output = r.output || '（没有输出）';
      if (r.ended === 'stopped') throw new ToolError(`命令被用户停止\n${output}`);
      if (r.ended === 'timeout') throw new ToolError(`命令超过 ${seconds} 秒未结束，已终止\n${output}`);
      if (r.exitCode !== 0) throw new ToolError(`退出码 ${r.exitCode}\n${output}`);
      return `退出码 0\n${output}`;
    },
  },
};

export const toolDefinitions: Anthropic.Tool[] = Object.entries(TOOLS).map(([name, t]) => ({
  name,
  description: t.description,
  input_schema: { type: 'object', properties: t.properties, required: t.required, additionalProperties: false },
}));

function validate(tool: Tool, input: unknown): Input {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new ToolError('参数必须是对象');
  const given = input as Input;
  for (const key of tool.required) if (given[key] === undefined) throw new ToolError(`缺少参数 ${key}`);
  for (const [key, value] of Object.entries(given)) {
    const spec = tool.properties[key];
    if (!spec) throw new ToolError(`未知参数 ${key}`);
    const ok = spec.type === 'integer' ? Number.isInteger(value) : typeof value === spec.type;
    if (!ok) throw new ToolError(`参数 ${key} 应为 ${spec.type}`);
  }
  return given;
}

export function toolTitle(name: string, input: unknown): string {
  try {
    const tool = TOOLS[name];
    return tool ? tool.title(validate(tool, input)) : name;
  } catch {
    return name;
  }
}

export async function runTool(
  name: string,
  input: unknown,
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
    if (!tool) throw new ToolError(`没有名为 ${name} 的工具`);
    const r = await tool.run(validate(tool, input), ctx);
    return typeof r === 'string' ? { ok: true, output: clip(r, 100_000) } : { ok: true, output: clip(r.text, 100_000), image: r.image };
  } catch (e) {
    // Some compatible APIs ignore is_error, so the text itself must say that it failed.
    return { ok: false, output: `错误：${e instanceof Error ? e.message : String(e)}` };
  }
}
