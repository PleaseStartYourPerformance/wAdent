import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { ApprovalDetail } from '../src/shared/api.ts';
import { Journal } from '../src/main/agent/journal.ts';
import { runTool, type ToolContext } from '../src/main/agent/tools.ts';

let base: string;
let root: string;
before(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'wadent-测试-'));
  root = path.join(base, 'project');
  await mkdir(root);
  await writeFile(path.join(base, 'secret.txt'), 'outside');
});
after(() => rm(base, { recursive: true, force: true }));

function context(answer: boolean | (() => Promise<boolean>) = true) {
  const asked: ApprovalDetail[] = [];
  const ctx: ToolContext = {
    root,
    seen: new Map(),
    journal: new Journal(),
    signal: new AbortController().signal,
    approve: async (d) => {
      asked.push(d);
      return typeof answer === 'function' ? answer() : answer;
    },
  };
  return { ctx, asked };
}
const put = (name: string, text: string) => writeFile(path.join(root, name), text);
const get = (name: string) => readFile(path.join(root, name), 'utf8');

describe('文件边界', () => {
  test('拒绝项目外路径、链接逃逸和 .git', async () => {
    await symlink(base, path.join(root, 'link'), 'junction');
    await mkdir(path.join(root, '.git'));
    const { ctx, asked } = context();
    for (const p of ['../secret.txt', path.join(base, 'secret.txt'), 'link/secret.txt', 'C:/Windows/win.ini']) {
      const r = await runTool('read_file', { path: p }, ctx);
      assert.equal(r.ok, false, p);
      assert.doesNotMatch(r.output, /outside/);
    }
    for (const p of ['../new.txt', 'link/new.txt', '.git/config', '.GIT/hooks/x', '.git./config', 'a.txt:stream']) {
      assert.equal((await runTool('write_file', { path: p, content: 'x' }, ctx)).ok, false, p);
    }
    assert.equal(asked.length, 0);
  });

  test('列目录和搜索不跟随链接，跳过 node_modules', async () => {
    await mkdir(path.join(root, 'node_modules'));
    await put('node_modules/x.js', 'needle');
    await put('中文.txt', '第一行\n有 needle 的行');
    const { ctx } = context();
    const list = (await runTool('list_files', {}, ctx)).output;
    assert.match(list, /中文\.txt/);
    assert.doesNotMatch(list, /secret|node_modules/);
    assert.equal((await runTool('search_text', { query: 'NEEDLE', ignore_case: true }, ctx)).output, '中文.txt:2: 有 needle 的行');
  });
});

describe('修改文件', () => {
  test('必须先读取，读取后被改动则拒绝', async () => {
    await put('a.txt', 'one');
    const { ctx } = context();
    assert.match((await runTool('write_file', { path: 'a.txt', content: 'x' }, ctx)).output, /先用 read_file/);
    await runTool('read_file', { path: 'a.txt' }, ctx);
    await put('a.txt', 'user edit');
    assert.match((await runTool('write_file', { path: 'a.txt', content: 'x' }, ctx)).output, /重新读取/);
    assert.equal(await get('a.txt'), 'user edit');
  });

  test('用户拒绝，或审批期间文件变化，都不写入', async () => {
    await put('b.txt', 'one');
    const no = context(false);
    await runTool('read_file', { path: 'b.txt' }, no.ctx);
    assert.equal((await runTool('write_file', { path: 'b.txt', content: 'two' }, no.ctx)).ok, false);
    assert.equal(await get('b.txt'), 'one');

    const race = context(async () => {
      await put('b.txt', 'changed meanwhile');
      return true;
    });
    await runTool('read_file', { path: 'b.txt' }, race.ctx);
    assert.equal((await runTool('write_file', { path: 'b.txt', content: 'two' }, race.ctx)).ok, false);
    assert.equal(await get('b.txt'), 'changed meanwhile');
  });

  test('替换要求唯一匹配，保留 CRLF 和特殊字符', async () => {
    await put('c.txt', 'x = 1\r\ny = 1\r\nz = 1\r\n');
    const { ctx, asked } = context();
    await runTool('read_file', { path: 'c.txt' }, ctx);
    assert.match((await runTool('edit_file', { path: 'c.txt', old_text: '= 1', new_text: '' }, ctx)).output, /多次/);
    const r = await runTool('edit_file', { path: 'c.txt', old_text: 'x = 1\ny = 1', new_text: "x = '$&'\ny = 2" }, ctx);
    assert.equal(r.ok, true, r.output);
    assert.equal(await get('c.txt'), "x = '$&'\r\ny = 2\r\nz = 1\r\n");
    assert.match((asked[0] as { patch: string }).patch, /\+y = 2/);
  });

  test('非 UTF-8 文件不处理', async () => {
    await writeFile(path.join(root, 'gbk.txt'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]));
    assert.match((await runTool('read_file', { path: 'gbk.txt' }, context().ctx)).output, /UTF-8/);
  });
});

describe('删除文件', () => {
  test('删除要批准，撤销能还原，被改过就不覆盖', async () => {
    await put('doomed.txt', 'goodbye');
    const { ctx, asked } = context();
    await runTool('read_file', { path: 'doomed.txt' }, ctx);
    assert.equal((await runTool('write_file', { path: 'doomed.txt', content: 'x' }, context(false).ctx)).ok, false);
    const r = await runTool('delete_file', { path: 'doomed.txt' }, ctx);
    assert.equal(r.ok, true, r.output);
    assert.equal(asked.length, 1);
    assert.match((asked[0] as { patch: string }).patch, /-goodbye/);
    await assert.rejects(get('doomed.txt'));
    assert.equal((await runTool('task_diff', {}, ctx)).output.includes('已被删除'), true);
    assert.deepEqual(await ctx.journal.rollback(root), { restored: 1, skipped: [] });
    assert.equal(await get('doomed.txt'), 'goodbye');

    // Deleting a file the tools created leaves nothing behind on rollback.
    const c2 = context();
    await runTool('write_file', { path: 'temp.txt', content: 'tmp' }, c2.ctx);
    await runTool('delete_file', { path: 'temp.txt' }, c2.ctx);
    assert.deepEqual(await c2.ctx.journal.rollback(root), { restored: 1, skipped: [] });
    await assert.rejects(get('temp.txt'));

    // Someone recreated the file while the agent worked: rollback must not delete their version.
    const c3 = context();
    await put('keep.txt', 'mine');
    await runTool('read_file', { path: 'keep.txt' }, c3.ctx);
    await runTool('delete_file', { path: 'keep.txt' }, c3.ctx);
    await put('keep.txt', 'user version');
    const res = await c3.ctx.journal.rollback(root);
    assert.equal(res.restored, 0);
    assert.deepEqual(res.skipped, ['keep.txt']);
    assert.equal(await get('keep.txt'), 'user version');
  });

  test('删除受保护路径和不存在的文件', async () => {
    const { ctx } = context();
    for (const p of ['../x', '.wadent/guard.json', 'no-such.txt']) {
      assert.equal((await runTool('delete_file', { path: p }, ctx)).ok, false, p);
    }
  });
});

test('撤销：恢复原内容，删除新建的文件和空文件夹，不碰别人改过的', async () => {
  await put('old.txt', 'v0');
  const { ctx } = context();
  await runTool('read_file', { path: 'old.txt' }, ctx);
  await runTool('write_file', { path: 'old.txt', content: 'v1' }, ctx);
  await runTool('write_file', { path: 'old.txt', content: 'v2' }, ctx);
  await runTool('write_file', { path: 'new/deep/a.txt', content: 'a' }, ctx);
  await runTool('write_file', { path: 'mine.txt', content: 'agent' }, ctx);
  await put('mine.txt', 'user');
  assert.deepEqual(await ctx.journal.rollback(root), { restored: 2, skipped: ['mine.txt'] });
  assert.equal(await get('old.txt'), 'v0');
  assert.equal(await get('mine.txt'), 'user');
  await assert.rejects(readdir(path.join(root, 'new')));
});

describe('执行命令', { concurrency: true }, () => {
  test('中文输出、退出码和拒绝', async () => {
    const ok = await runTool('run_command', { command: "Write-Output '你好'; cmd /c exit 0" }, context().ctx);
    assert.deepEqual(ok, { ok: true, output: '退出码 0\n你好' });
    const bad = await runTool('run_command', { command: 'cmd /c exit 3' }, context().ctx);
    assert.match(bad.output, /退出码 3/);
    const err = await runTool('run_command', { command: 'Get-Item no-such-file' }, context().ctx);
    assert.equal(err.ok, false);
    assert.doesNotMatch(err.output, /CLIXML/);
    const refused = await runTool('run_command', { command: 'New-Item refused.txt' }, context(false).ctx);
    assert.equal(refused.ok, false);
    await assert.rejects(get('refused.txt'));
  });

  test('超时会结束整个进程树', async () => {
    const started = Date.now();
    const r = await runTool('run_command', { command: 'ping -n 30 127.0.0.1', timeout_seconds: 2 }, context().ctx);
    assert.match(r.output, /已终止/);
    assert.ok(Date.now() - started < 10_000);
  });
});

test('参数不合法时不执行', async () => {
  const { ctx, asked } = context();
  for (const input of [{}, { command: 1 }, { command: 'x', extra: 1 }, null]) {
    assert.equal((await runTool('run_command', input, ctx)).ok, false);
  }
  assert.equal((await runTool('toString', {}, ctx)).ok, false);
  assert.equal(asked.length, 0);
});
