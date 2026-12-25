import Anthropic from '@anthropic-ai/sdk';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgentEvent, ApprovalDetail } from '../src/shared/api.ts';
import type { Check, Drill, Exam, Guard, Plan } from '../src/shared/plan.ts';
import { MAX_ROUNDS, newTask, runAgent, type TaskState } from '../src/main/agent/loop.ts';
import { parsePlan } from '../src/main/agent/plan.ts';
import { buildReport } from '../src/main/verify/report.ts';
import { startMock, type Reply } from './mock-server.ts';

const PLAN: Plan = { summary: '写文件', steps: ['写'], checks: [{ type: 'command', name: '能运行', command: 'exit 0' }] };

interface Extra {
  plan?: Plan | null;
  verdicts?: boolean[];
  approve?: (d: ApprovalDetail) => boolean;
  guards?: Guard[];
  guardVerdicts?: boolean[];
  exam?: Exam;
  drill?: Drill;
}

async function setup(t: TestContext, replies: Reply[], extra: Extra = {}) {
  const mock = await startMock(replies);
  const root = await mkdtemp(path.join(tmpdir(), 'wadent-loop-'));
  t.after(async () => {
    mock.close();
    await rm(root, { recursive: true, force: true });
  });
  const events: AgentEvent[] = [];
  const verified: Check[][] = [];
  const guardVerdicts = extra.guardVerdicts ?? [];
  const verdicts = extra.verdicts ?? [];
  const controller = new AbortController();
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: '开始' }];
  const task: TaskState = {
    ...newTask(), plan: extra.plan === undefined ? PLAN : extra.plan, guards: extra.guards ?? [],
  };
  const run = (onEvent?: (e: AgentEvent) => void) =>
    runAgent({
      client: new Anthropic({ apiKey: 'k', authToken: null, baseURL: mock.url, maxRetries: 0 }),
      model: 'mock',
      root,
      messages,
      seen: new Map(),
      task,
      signal: controller.signal,
      approve: async (_id, d) => extra.approve?.(d) ?? true,
      usage: () => {},
      examine: extra.exam && (async () => extra.exam!),
      drill: extra.drill && (async () => extra.drill!),
      verify: async (checks, source) => {
        if (source === 'guard') {
          const passed = guardVerdicts.shift() ?? true;
          return checks.map((c) => ({ name: c.name, type: c.type, passed, detail: passed ? '' : '回归 R7', durationMs: 1 }));
        }
        verified.push(checks);
        const passed = verdicts.shift() ?? true;
        return [{ name: '能运行', type: 'command', passed, detail: passed ? '' : '错误详情 E42', durationMs: 1 }];
      },
      emit: (e) => {
        events.push(e);
        onEvent?.(e);
      },
    });
  return { mock, root, events, controller, messages, task, verified, run };
}
const write = (id: string, name: string) =>
  ({ type: 'tool_use', id, name: 'write_file', input: { path: name, content: `内容 ${name}` } }) as const;
const submit = (id: string) => ({ type: 'tool_use', id, name: 'submit_plan', input: PLAN }) as const;
const say = (text: string): Reply => ({ blocks: [{ type: 'text', text }] });

test('执行工具、回传结果，直到模型给出答复', async (t) => {
  const s = await setup(t, [
    { blocks: [{ type: 'thinking', thinking: '想一想' }, { type: 'text', text: '先写文件' }, write('t1', 'a.txt'), write('t2', '../b.txt')] },
    say('完成了'),
  ]);
  assert.deepEqual(await s.run(), { type: 'done', status: 'finished' });
  assert.equal(await readFile(path.join(s.root, 'a.txt'), 'utf8'), '内容 a.txt');

  const [, assistant, results] = s.mock.requests[1]!.body.messages;
  assert.equal(assistant!.content[0].signature, 'mock-signature'); // thinking goes back unchanged
  assert.deepEqual(results!.content.map((r: any) => [r.tool_use_id, r.is_error]), [['t1', false], ['t2', true]]);
  const text = s.events.map((e) => (e.type === 'text' ? e.delta : '')).join('');
  assert.equal(text, '先写文件完成了');
});

test('没有获批的计划就不能改文件；获批后才能写并触发验收', async (t) => {
  const s = await setup(t, [{ blocks: [write('t1', 'a.txt')] }, { blocks: [submit('p'), write('t2', 'a.txt')] }, say('好了')], { plan: null });
  assert.equal((await s.run()).status, 'finished');
  const ends = s.events.filter((e) => e.type === 'tool-end').map((e) => e.ok);
  assert.deepEqual(ends, [false, true, true]);
  assert.deepEqual(s.verified, [PLAN.checks, PLAN.checks]); // once before the work, once after
  assert.equal(s.task.rounds.length, 1);
  assert.equal(s.task.passed, true);
});

test('动手前就全部通过的标准，会提醒模型它证明不了什么', async (t) => {
  const s = await setup(t, [{ blocks: [submit('p')] }, say('不需要修改')], { plan: null, verdicts: [true] });
  assert.equal((await s.run()).status, 'finished');
  assert.match(s.mock.requests[1]!.body.messages.at(-1)!.content[0].content, /已经满足全部标准/);
  assert.equal(s.task.rounds.length, 0);
});

test('AGENTS.md 会作为项目约定发给模型', async (t) => {
  const s = await setup(t, [say('好')], { plan: null });
  await writeFile(path.join(s.root, 'AGENTS.md'), '缩进用两个空格');
  await s.run();
  assert.match(JSON.stringify(s.mock.requests[0]!.body), /缩进用两个空格/);
});

test('计划被拒绝时不能动手，也不验收', async (t) => {
  const s = await setup(t, [{ blocks: [submit('p'), write('t1', 'a.txt')] }, say('想怎么改？')], { plan: null, approve: (d) => d.kind !== 'plan' });
  assert.equal((await s.run()).status, 'finished');
  assert.equal(s.verified.length, 0);
  await assert.rejects(readFile(path.join(s.root, 'a.txt')));
});

test('模型说完成但验收失败：带着错误返工，直到通过', async (t) => {
  const s = await setup(t, [{ blocks: [write('t1', 'a.txt')] }, say('全部完成！'), { blocks: [write('t2', 'b.txt')] }, say('修好了')], { verdicts: [false, true] });
  assert.equal((await s.run()).status, 'finished');
  assert.match(JSON.stringify(s.mock.requests[2]!.body.messages.at(-1)), /E42/);
  assert.deepEqual(s.task.rounds.map((r) => r.results[0]!.passed), [false, true]);
});

test('返工次数用完就停止，并如实报告没有完成', async (t) => {
  const replies = Array.from({ length: MAX_ROUNDS + 1 }, (_, i) => [{ blocks: [write(`t${i}`, `${i}.txt`)] }, say('完成！')]).flat();
  const s = await setup(t, replies, { verdicts: Array(9).fill(false) });
  const done = await s.run();
  assert.equal(done.status, 'error');
  assert.match(done.message!, /没有完成/);
  assert.equal(s.verified.length, MAX_ROUNDS);
});

test('验收失败后模型什么都不改，不能算完成', async (t) => {
  const s = await setup(t, [{ blocks: [write('t1', 'a.txt')] }, say('完成'), say('我觉得没问题')], { verdicts: [false] });
  assert.equal((await s.run()).status, 'error');
});

test('只是提问时不需要计划和验收', async (t) => {
  const s = await setup(t, [say('答案')], { plan: null });
  assert.deepEqual(await s.run(), { type: 'done', status: 'finished' });
  assert.equal(s.verified.length, 0);
});

test('输出被截断时不执行工具，而是让模型重试', async (t) => {
  const s = await setup(t, [{ blocks: [write('t1', 'cut.txt')], stop: 'max_tokens' }, say('好的')]);
  assert.equal((await s.run()).status, 'finished');
  await assert.rejects(readFile(path.join(s.root, 'cut.txt')));
  assert.match(s.mock.requests[1]!.body.messages[2]!.content[0].content, /截断/);
});

test('流式输出中可以停止', async (t) => {
  const s = await setup(t, [{ blocks: [{ type: 'text', text: '很长' }], hang: true }]);
  const done = await s.run((e) => e.type === 'text' && s.controller.abort());
  assert.equal(done.status, 'stopped');
  assert.equal(s.messages.length, 1);
});

test('执行工具途中停止，历史仍然完整', async (t) => {
  const s = await setup(t, [{ blocks: [write('t1', 'a.txt'), write('t2', 'b.txt')] }]);
  const done = await s.run((e) => e.type === 'tool-end' && s.controller.abort());
  assert.equal(done.status, 'stopped');
  assert.equal((s.messages.at(-1)!.content as unknown[]).length, 2);
  await assert.rejects(readFile(path.join(s.root, 'b.txt')));
});

test('接口错误转成看得懂的提示', async (t) => {
  for (const [status, expected] of [[401, /Key 无效/], [402, /余额不足/], [404, /模型名/]] as const) {
    const s = await setup(t, [{ status }]);
    assert.match((await s.run()).message!, expected);
  }
});

test('计划校验：拒绝空标准、没有断言的检查和无效步骤', () => {
  const browser = (steps: unknown) => ({ summary: 's', steps: [], checks: [{ type: 'browser', name: 'n', page: 'index.html', steps }] });
  for (const bad of [
    null,
    { summary: 's', steps: [], checks: [] },
    browser([{ action: 'click', selector: '#a' }]),
    browser([{ action: 'expect_text', selector: '#a' }]),
    browser([{ action: 'press', value: 'F13' }, { action: 'expect_visible', selector: '#a' }]),
    { summary: 's', steps: [], checks: [{ type: 'browser', name: 'n', page: 'https://example.com', steps: [] }] },
  ]) assert.throws(() => parsePlan(bad));
  assert.equal(parsePlan(browser([{ action: 'expect_count', selector: 'li', count: 0, extra: 1 }])).checks.length, 1);
});

test('开发服务器标准：serve+url 合法，单独 url 或非法 page 被拒', () => {
  const base = { summary: 's', steps: [], checks: [{ type: 'browser', name: 'n', page: '/', steps: [{ action: 'expect_visible', selector: '#a' }] }] };
  assert.throws(() => parsePlan(base), /page/); // "/" is not an HTML file and there is no url
  const dev = structuredClone(base);
  (dev.checks[0] as Record<string, unknown>).serve = 'npm run dev';
  (dev.checks[0] as Record<string, unknown>).url = 'http://localhost:5173/';
  const plan = parsePlan(dev);
  const check = plan.checks[0] as Extract<Plan['checks'][number], { type: 'browser' }>;
  assert.equal(check.serve, 'npm run dev');
  assert.equal(check.url, 'http://localhost:5173/');
  const bad = structuredClone(dev);
  (bad.checks[0] as Record<string, unknown>).url = 'javascript:alert(1)';
  assert.throws(() => parsePlan(bad));
  const noServe = structuredClone(base);
  (noServe.checks[0] as Record<string, unknown>).url = 'http://localhost:5173/';
  assert.throws(() => parsePlan(noServe), /serve/);
});

test('报告会转义内容', () => {
  const html = buildReport({
    request: '<script>alert(1)</script>', project: 'p', plan: PLAN, baseline: null, files: ['<i>.js'],
    rounds: [{ round: 1, results: [{ name: 'n', type: 'command', passed: false, detail: '<b>', durationMs: 5 }] }],
  });
  assert.doesNotMatch(html, /<script>|<i>|<b><\/pre>/);
  assert.match(html, /未通过/);
});
