// Runs everyday tasks through the real app with a real model, and counts how often "done" was true.
// Usage: npm run bench -- [--only 名称] [--budget 元] [--self-test]
// The API key is typed by the user into the app's own window; this script never sees it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tasks } from '../bench/tasks.mjs';
import { launch, sleep } from './cdp.mjs';

const root = path.join(import.meta.dirname, '..');
const option = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const selfTest = process.argv.includes('--self-test');
const budget = Number(option('budget') ?? 10);
const TASK_LIMIT = 10 * 60_000;
const base = path.join(root, '.cache', selfTest ? 'bench-self-test' : 'bench');
const profile = path.join(base, `profile${selfTest ? `-${Date.now()}` : ''}`);
const runDir = path.join(base, new Date().toISOString().slice(0, 19).replaceAll(':', '-'));
mkdirSync(profile, { recursive: true });
mkdirSync(runDir, { recursive: true });
const settingsFile = path.join(profile, 'settings.json');
const recordsFile = path.join(profile, 'records.jsonl');
const exe = path.join(root, 'node_modules/electron/dist/electron.exe');
const settings = () => (existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, 'utf8')) : {});
const records = () => (existsSync(recordsFile) ? readFileSync(recordsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const open = () => launch(exe, [root], 9361, profile);

// Nobody watches this run, so the only command it accepts is the test runner. Everything else is refused.
const SAFE = /^\s*node --test(\s+[\w\u4e00-\u9fff./-]+)*\s*$/;
const HINT = '验收标准和你执行的命令都只能用 node --test，网页请用浏览器验收。请重新提交计划。';

let mock;
let list = option('only') ? tasks.filter((t) => t.id.includes(option('only'))) : tasks;
if (selfTest) {
  const { startMock } = await import('../test/mock-server.ts');
  const call = (id, name, input) => ({ blocks: [{ type: 'tool_use', id, name, input }] });
  const say = (text) => ({ blocks: [{ type: 'text', text }] });
  const add = (n, a) => [{ action: 'type', selector: '#name', value: n }, { action: 'type', selector: '#amount', value: a }, { action: 'click', selector: '#add' }];
  const plan = (checks) => ({ summary: '修复', steps: [], checks });
  const total = { type: 'browser', name: '合计正确', page: 'index.html', steps: [...add('a', '1'), ...add('b', '2'), { action: 'expect_text', selector: '#total', value: '3' }] };
  mock = await startMock([
    call('1', 'submit_plan', plan([{ type: 'command', name: '不安全', command: 'node --test; Remove-Item x' }])), say('想怎么改？'),
    call('2', 'read_file', { path: 'index.html' }),
    call('3', 'submit_plan', plan([total])),
    call('4', 'edit_file', { path: 'index.html', old_text: 'sum + r.amount', new_text: 'sum + Number(r.amount)' }),
    call('5', 'run_command', { command: 'Get-ChildItem' }), say('好了'),
    call('6', 'submit_exam', { questions: [{ type: 'browser', name: '删除后刷新', page: 'index.html', basis: '删掉的记录刷新后又出现', steps: [...add('a', '1'), { action: 'click', selector: '.delete' }, { action: 'reload' }, { action: 'expect_hidden', selector: '#list li' }] }] }),
  ]);
  list = [tasks[0]];
}

async function waitForKey() {
  if (settings().encryptedKey) return;
  const app = await open();
  try {
    await app.waitFor(/想做点什么/, 20_000);
    if (selfTest) {
      await app.evaluate("document.querySelector('#open-settings').click()");
      for (const [id, value] of [['#api-key', 'k'], ['#base-url', mock.url]]) {
        await app.evaluate(`document.querySelector('${id}').focus(), document.querySelector('${id}').select()`);
        await app.send('Input.insertText', { text: value });
      }
      await app.evaluate("document.querySelector('#save-settings').click()");
    } else console.log('请在打开的 wAdent 窗口中点“设置”，填入 API Key 并保存。保存后会自动开始。');
    while (!settings().encryptedKey) {
      await sleep(500);
      await app.text(); // Throws when the window was closed.
    }
    // Close it normally: Electron writes the secret that unlocks the saved key on exit.
    await app.evaluate('window.close()').catch(() => {});
    for (let i = 0; i < 50 && !existsSync(path.join(profile, 'Local State')); i++) await sleep(200);
    await sleep(1000);
  } finally {
    app.close();
  }
}

async function runTask(task, n) {
  const project = path.join(runDir, `${String(n + 1).padStart(2, '0')}-${task.id}`);
  mkdirSync(project);
  for (const [name, content] of Object.entries(task.files)) writeFileSync(path.join(project, name), content);
  writeFileSync(settingsFile, JSON.stringify({ ...settings(), workspace: project, strict: true, slow: false }));
  const before = records().length;
  const started = Date.now();
  const app = await open();
  const press = (label) => app.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((b) => b.innerText === ${JSON.stringify(label)} && !b.disabled); b?.click(); return Boolean(b); })()`);
  const send = async (text) => {
    await app.evaluate("document.querySelector('#prompt').focus()");
    await app.send('Input.insertText', { text });
    await sleep(100);
    await press('发送');
    await sleep(300);
  };
  let hints = 0;
  let timedOut = false;
  try {
    await app.waitFor(/想做点什么/, 20_000);
    await send(task.prompt);
    for (;;) {
      if (Date.now() - started > TASK_LIMIT) {
        timedOut = true;
        await press('停止');
        await sleep(3000);
        break;
      }
      // Open approvals: the commands they contain, or null when there is none.
      const asked = await app.evaluate(`(() => { const a = [...document.querySelectorAll('.approval')].at(-1); if (!a || a.querySelector('button').disabled) return null;
        if (a.querySelector('.plan')) return { plan: [...a.querySelectorAll('.plan details')].filter((d) => d.querySelector('summary').innerText.startsWith('命令')).map((d) => d.querySelector('pre').textContent) };
        return { command: a.querySelector('pre')?.textContent ?? null }; })()`);
      if (asked?.plan) await press(asked.plan.every((c) => SAFE.test(c)) ? '批准，且改文件不再询问' : '拒绝');
      else if (await press('题目不合理，忽略')) { /* Left to a person: the final text and picture keep the evidence. */ }
      else if (asked?.command) await press(SAFE.test(asked.command) ? '允许' : '拒绝');
      else if (await app.evaluate("Boolean(document.querySelector('#send'))")) {
        if (records().length > before || hints === 2) break;
        const text = await app.text();
        if (!/想怎么|计划|？|\?/.test(text) || /请在设置中|余额不足/.test(text)) break;
        hints++;
        await send(HINT);
      }
      await sleep(400);
    }
    const text = await app.text();
    writeFileSync(path.join(runDir, `${path.basename(project)}.txt`), text);
    await app.screenshot(path.join(runDir, `${path.basename(project)}.png`)).catch(() => {});
    const record = records().slice(before).at(-1) ?? null;
    const exam = text.match(/隐藏考题：(\d+) 道中 (\d+) 道未通过/);
    const error = record ? undefined : text.split('\n').filter((l) => /无效|余额|错误|连接不上|频繁/.test(l)).at(-1);
    return { task: task.id, minutes: (Date.now() - started) / 60_000, timedOut, disputed: exam ? Number(exam[2]) : 0, record, error };
  } finally {
    app.close();
    await sleep(500);
  }
}

let code = 0;
try {
  await waitForKey();
  await sleep(500);
  const results = [];
  for (const [n, task] of list.entries()) {
    const spent = results.reduce((sum, r) => sum + (r.record?.cost ?? 0), 0);
    if (spent > budget) {
      console.log(`已花费约 ¥${spent.toFixed(2)}，超过预算 ¥${budget}，停止。`);
      break;
    }
    const r = await runTask(task, n);
    results.push(r);
    writeFileSync(path.join(runDir, 'results.json'), JSON.stringify(results, null, 2));
    const c = r.record;
    console.log(`${n + 1}/${list.length} ${r.task}：${c
      ? `${c.passed ? '通过' : '没有完成'}，说“做完了” ${c.claims} 次，其中 ${c.falseClaims} 次不实；考题质疑 ${r.disputed}；演习 ${c.faultsCaught}/${c.faults}；约 ¥${c.cost.toFixed(3)}`
      : `没有结果${r.error ? `（${r.error}）` : ''}`}${r.timedOut ? '（超时）' : ''}，${r.minutes.toFixed(1)} 分钟`);
    if (r.error && /无效|余额/.test(r.error)) break;
  }
  const done = results.filter((r) => r.record);
  const first = done.filter((r) => r.record.passed && r.record.falseClaims === 0).length;
  console.log(`\n${done.length} 个任务中，${first} 个第一次说“做完了”就通过公开标准；考官另外质疑了 ${done.filter((r) => r.disputed).length} 个任务，需要人工判断。`);
  console.log(`明细、截图和生成的项目：${runDir}`);
  if (selfTest) {
    const r = results[0];
    const ok = r.record?.passed && r.disputed === 1 && r.record.faults === 1 && r.record.faultsCaught === 1 && mock.requests.length === 8
      && JSON.stringify(mock.requests[6].body.messages.at(-1)).includes('拒绝');
    console.log(ok ? 'PASS bench' : `FAIL bench: ${mock.requests.length} requests, ${JSON.stringify(r)}`);
    code = ok ? 0 : 1;
  }
} catch (e) {
  code = 1;
  console.error(`实测中断：${e.message}`);
} finally {
  mock?.close();
}
process.exit(code);
