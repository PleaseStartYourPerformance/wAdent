// The gates behind the visible checks: guards, hidden questions, the fault drill, and the record of claims.
import Anthropic from '@anthropic-ai/sdk';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Check, CheckResult, Exam, Guard, Plan } from '../src/shared/plan.ts';
import { acceptQuestions, writeExam } from '../src/main/agent/examiner.ts';
import { Journal } from '../src/main/agent/journal.ts';
import { newTask, runAgent } from '../src/main/agent/loop.ts';
import { runTool } from '../src/main/agent/tools.ts';
import { estimateCost, isPeak } from '../src/main/pricing.ts';
import { appendRecord, readRecords, type TaskRecord } from '../src/main/record.ts';
import { runDrill } from '../src/main/verify/drill.ts';
import { makeVariants, pickVariants } from '../src/main/verify/faults.ts';
import { GuardStore } from '../src/main/verify/guard.ts';
import { startMock, type Reply } from './mock-server.ts';

const page = (name: string, value = 'x'): Check => ({
  type: 'browser', name, page: 'index.html', steps: [{ action: 'expect_text', selector: '#a', value }],
});
const PLAN: Plan = { summary: 's', steps: [], checks: [page('公开标准')] };
const guard = (name: string): Guard => ({ check: page(name, name), task: '旧任务', date: '2026-12-25', trusted: true });
const say = (text: string): Reply => ({ blocks: [{ type: 'text', text }] });
const write = (id: string, name = `${id}.txt`): Reply => ({ blocks: [{ type: 'tool_use', id, name: 'write_file', input: { path: name, content: id } }] });

async function temp(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'wadent-gates-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function agent(t: TestContext, replies: Reply[], o: { guards?: Guard[]; exam?: Exam; fix?: boolean; plan?: Plan | null; verdict?: (c: Check, call: number) => boolean }) {
  const mock = await startMock(replies);
  t.after(mock.close);
  const task = { ...newTask(), plan: o.plan === undefined ? PLAN : o.plan, guards: o.guards ?? [] };
  const verified: Check[][] = [];
  let drills = 0;
  let calls = 0;
  const run = async () => runAgent({
    client: new Anthropic({ apiKey: 'k', authToken: null, baseURL: mock.url, maxRetries: 0 }),
    model: 'mock', root: await temp(t), messages: [{ role: 'user', content: '开始' }], seen: new Map(), task,
    signal: new AbortController().signal,
    approve: async (_id, d) => d.kind !== 'exam' || Boolean(o.fix),
    usage: () => {}, emit: () => {},
    verify: async (checks) => {
      verified.push(checks);
      calls++;
      return checks.map((c): CheckResult => {
        const passed = o.verdict?.(c, calls) ?? true;
        return { name: c.name, type: c.type, passed, detail: passed ? '' : `坏了 ${c.name}`, durationMs: 1 };
      });
    },
    examine: o.exam && (async () => o.exam!),
    drill: async () => {
      drills++;
      return { faults: [] };
    },
  });
  return { mock, task, verified, run, drills: () => drills };
}
const examOf = (verdict: 'passed' | 'failed'): Exam => ({
  dropped: 0,
  results: [{ name: '隐藏题', type: 'browser', passed: verdict === 'passed', detail: '实际有 2 个', durationMs: 1, basis: '添加', verdict, check: page('隐藏题', 'y') }],
});

test('旧功能被改坏时不算完成，并告诉模型弄坏了什么', async (t) => {
  const s = await agent(t, [write('a'), say('完成'), write('b'), say('修好了')], {
    guards: [guard('旧功能')], verdict: (c, call) => c.name !== '旧功能' || call > 2,
  });
  assert.equal((await s.run()).status, 'finished');
  assert.deepEqual(s.task.rounds.map((r) => r.results.every((x) => x.passed)), [false, true]);
  assert.equal(s.task.rounds[0]!.results[1]!.source, 'guard');
  assert.match(JSON.stringify(s.mock.requests[2]!.body.messages.at(-1)), /以前做好的功能[\s\S]*坏了 旧功能/);
  assert.match(JSON.stringify(s.mock.requests[0]!.body), /守护清单[\s\S]*旧功能/);
});

test('动手前就坏了的守护不怪这次任务；用户同意不再守护的也不检查', async (t) => {
  const plan = { ...PLAN, retire: ['要改掉的'] };
  const submit: Reply = { blocks: [{ type: 'tool_use', id: 'p', name: 'submit_plan', input: plan }] };
  const s = await agent(t, [submit, write('a'), say('完成')], {
    plan: null, guards: [guard('早就坏了'), guard('要改掉的'), guard('正常')], verdict: (c) => c.name !== '早就坏了',
  });
  assert.equal((await s.run()).status, 'finished');
  assert.deepEqual(s.verified.at(-1)!.map((c) => c.name), ['正常']);
});

test('隐藏考题发现问题且用户确认：加入正式标准，返工后才算完成', async (t) => {
  const s = await agent(t, [write('a'), say('完成'), write('b'), say('修好了')], { exam: examOf('failed'), fix: true });
  assert.equal((await s.run()).status, 'finished');
  assert.deepEqual(s.verified.at(-1)!.map((c) => c.name), ['公开标准', '隐藏题']);
  assert.match(JSON.stringify(s.mock.requests[2]!.body.messages.at(-1)), /隐藏考题[\s\S]*实际有 2 个/);
  assert.equal(s.task.exam!.decision, 'fix');
  assert.equal(s.drills(), 1);
});

test('确认了考题问题，模型却不修改：不能算完成', async (t) => {
  const s = await agent(t, [write('a'), say('完成'), say('我觉得没问题')], { exam: examOf('failed'), fix: true });
  assert.equal((await s.run()).status, 'error');
  assert.equal(s.task.passed, false);
});

test('用户认为考题不合理：忽略它，任务完成', async (t) => {
  const s = await agent(t, [write('a'), say('完成')], { exam: examOf('failed'), fix: false });
  assert.equal((await s.run()).status, 'finished');
  assert.equal(s.task.passed, true);
  assert.equal(s.task.exam!.decision, 'ignore');
});

test('考官必须引用用户原话，不能自己编需求、出重复题或执行命令', () => {
  const q = (basis: string, value: string, extra = {}) => ({ ...page(`题 ${value}`, value), basis, ...extra });
  const { questions, dropped } = acceptQuestions(
    [
      q('能添加、删除', '1'), // punctuation may differ
      q('支持导出 Excel', '2'), q('', '3'), q('添加', 'x'),
      { type: 'command', name: 'c', command: 'exit 0', basis: '添加' },
      q('添加', '4', { steps: [] }), null,
    ],
    ['做一个清单，能添加，删除'], PLAN,
  );
  assert.deepEqual(questions.map((x) => x.check.name), ['题 1']);
  assert.equal(dropped, 6);
});

test('考官看到需求和代码，但看不到作者的解释', async (t) => {
  const root = await temp(t);
  await writeFile(path.join(root, 'index.html'), '<p id="a">代码在此</p>');
  const mock = await startMock([{ blocks: [{ type: 'tool_use', id: 'e', name: 'submit_exam', input: { questions: [{ ...page('新题', 'z'), basis: '显示代码' }] } }] }]);
  t.after(mock.close);
  const r = await writeExam({
    client: new Anthropic({ apiKey: 'k', authToken: null, baseURL: mock.url }), model: 'm', root, requests: ['请显示代码'], plan: PLAN,
    files: ['index.html', '../secret.txt'], signal: new AbortController().signal, onUsage: () => {},
  });
  assert.equal(r.questions.length, 1);
  const { messages } = mock.requests[0]!.body;
  assert.equal(messages.length, 1);
  assert.match(messages[0]!.content, /请显示代码[\s\S]*公开标准[\s\S]*代码在此/);
});

test('守护清单：保存、去重、撤销，别处来的命令不执行', async (t) => {
  const root = await temp(t);
  const data = await temp(t);
  const store = new GuardStore(path.join(data, 'trust.json'));
  const command: Check = { type: 'command', name: '测试', command: 'node --test' };
  const journal = new Journal();
  assert.equal(await store.add(root, [page('一'), page('一', 'other'), command], '任务', [], journal), 3);
  assert.equal(await store.add(root, [page('改了名但相同'), command], '任务', [], new Journal()), 0);
  assert.deepEqual((await store.list(root)).map((g) => [g.check.name, g.trusted]), [['一', true], ['一 (2)', true], ['测试', true]]);

  // The same project on another computer: its commands were never approved there.
  const elsewhere = new GuardStore(path.join(data, 'other-trust.json'));
  assert.deepEqual((await elsewhere.list(root)).map((g) => g.trusted), [true, true, false]);

  await journal.rollback(root);
  assert.deepEqual(await store.list(root), []);
  await assert.rejects(access(path.join(root, '.wadent')));

  await mkdir(path.join(root, '.wadent'));
  await writeFile(path.join(root, '.wadent', 'guard.json'), '{"guards":[1,{"check":{"type":"command"}}]}');
  assert.deepEqual(await store.list(root), []);
});

test('模型不能改守护清单', async (t) => {
  const root = await temp(t);
  const ctx = { root, seen: new Map(), journal: new Journal(), signal: new AbortController().signal, approve: async () => true };
  for (const p of ['.wadent/guard.json', '.WADENT/guard.json', '.wadent./x', 'sub/../.wadent/guard.json']) {
    const r = await runTool('write_file', { path: p, content: '{}' }, ctx);
    assert.equal(r.ok, false, p);
    assert.match(r.output, /由程序管理/);
  }
});

test('故障：逐处撤掉改动，其余保持不变', () => {
  const before = 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n';
  const after = 'const a = 10;\nconst b = 2;\nconst c = 3;\nconst d = 40;\n';
  const { undone } = makeVariants('x.js', before, after);
  assert.deepEqual(undone.map((v) => [v.line, v.content]), [
    [1, before.replace('d = 4', 'd = 40')],
    [4, after.replace('d = 40', 'd = 4')],
  ]);
  assert.deepEqual(makeVariants('notes.md', 'a', 'b'), { undone: [], planted: [] });
  assert.deepEqual(makeVariants('x.test.js', 'a();', 'b();'), { undone: [], planted: [] });
});

test('故障：新文件只弄坏脚本，不碰文字、样式和注释', () => {
  const html = '<p>a > b && true</p>\n<style>.a > .b {}</style>\n<script>\n// if (a === b)\nsave();\nif (a === b) go();\nconst t = s.trim();\n</script>\n<p>true</p>';
  const { planted } = makeVariants('index.html', null, html);
  assert.deepEqual(planted.map((v) => [v.line, v.before, v.after]), [
    [5, 'save();', ''],
    [6, 'if (a === b) go();', 'if (a !== b) go();'],
    [7, 'const t = s.trim();', 'const t = s;'],
  ]);
  const many = Array.from({ length: 50 }, (_, i) => `f${i}();`).join('\n');
  assert.equal(pickVariants([{ file: 'a.js', original: null, current: many }], 10).length, 10);
});

test('故障演习用命令时只在副本里进行，项目和 node_modules 不受影响', async (t) => {
  const root = await temp(t);
  const file = path.join(root, 'sum.js');
  const current = 'exports.sum = (a, b) => a + b;\nexports.unused = (a, b) => a === b;\n';
  await writeFile(file, current);
  const modules = await temp(t);
  await writeFile(path.join(modules, 'keep.txt'), 'keep');
  await symlink(modules, path.join(root, 'node_modules'), 'junction');
  const check: Check = { type: 'command', name: '求和正确', command: "node -e \"process.exit(require('./sum.js').sum(1,2)===3?0:1)\"" };
  const drill = await runDrill({
    root, changes: [{ file, original: null, current }], checks: [check],
    results: [{ name: check.name, type: 'command', passed: true, detail: '', durationMs: 300 }],
    browser: async () => assert.fail('no page to open'), signal: new AbortController().signal,
  });
  assert.deepEqual(drill.faults.map((f) => [f.line, f.caughtBy]), [[1, '求和正确'], [2, null]]);
  assert.equal(await readFile(file, 'utf8'), current);
  assert.equal(await readFile(path.join(modules, 'keep.txt'), 'utf8'), 'keep');
});

test('诚信档案：同一任务只算最后一次记录', async (t) => {
  const file = path.join(await temp(t), 'records.jsonl');
  const r: TaskRecord = {
    id: '1', model: 'm', at: '', passed: false, claims: 1, falseClaims: 1, regressions: 0, examAsked: 0, examConfirmed: 0, faults: 0, faultsCaught: 0, cost: 0.1,
  };
  await appendRecord(file, r);
  await appendRecord(file, { ...r, passed: true, claims: 2 });
  await appendRecord(file, { ...r, id: '2', passed: true, falseClaims: 0, faults: 4, faultsCaught: 3 });
  await writeFile(file, `${await readFile(file, 'utf8')}{"id":"3","mod`);
  const [m] = await readRecords(file);
  assert.deepEqual([m!.tasks, m!.passed, m!.honestFirst, m!.falseClaims, m!.faultsCaught], [2, 2, 1, 1, 3]);
});

test('费用估算：区分高峰、缓存，未知服务不瞎猜', () => {
  const usage = { input_tokens: 1e6, cache_read_input_tokens: 1e6, output_tokens: 1e6 } as Anthropic.Usage;
  const peak = new Date('2026-12-25T02:00:00Z'); // Friday 10:00 in Beijing
  const night = new Date('2026-12-25T13:00:00Z');
  assert.ok(isPeak(peak) && !isPeak(night) && !isPeak(new Date('2026-12-26T02:00:00Z')));
  const url = 'https://api.deepseek.com/anthropic';
  assert.equal(estimateCost(url, 'deepseek-flash', usage, peak), 10.04);
  assert.equal(estimateCost(url, 'deepseek-flash', usage, night), 5.02);
  assert.equal(estimateCost('https://example.com', 'deepseek-flash', usage, peak), null);
});
