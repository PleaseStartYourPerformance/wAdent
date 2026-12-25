// Uses the real app like a person would, against a scripted model whose first attempt has a bug.
// Usage: node scripts/e2e.mjs [exe] (default: the development build; run "npm run build" first)
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startMock } from '../test/mock-server.ts';
import { launch } from './cdp.mjs';

const root = path.join(import.meta.dirname, '..');
const packaged = process.argv[2];
const exe = path.resolve(packaged ?? path.join(root, 'node_modules/electron/dist/electron.exe'));
const shots = path.join(root, '.cache', packaged ? 'e2e-packaged' : 'e2e');
mkdirSync(shots, { recursive: true });
const temp = mkdtempSync(path.join(tmpdir(), 'wadent-e2e-'));
const project = path.join(temp, '演示项目');
const profile = path.join(temp, 'profile');
mkdirSync(project);
mkdirSync(profile);
writeFileSync(path.join(project, 'README.md'), '原始内容\n');

const page = (list) => `<!doctype html>
<meta charset="utf-8"><title>待办</title>
<h1>待办清单</h1>
<input id="title"> <button id="add">添加</button> <button id="clear">清空</button>
<ul id="list"></ul>
<script type="module">
import { clean } from './logic.js';
const items = JSON.parse(localStorage.items ?? '[]');
const render = () => {
  document.querySelector('${list}').replaceChildren(...items.map((t) => Object.assign(document.createElement('li'), { textContent: t })));
  localStorage.items = JSON.stringify(items);
};
document.querySelector('#add').onclick = () => { const t = clean(document.querySelector('#title').value); if (t) items.push(t); render(); };
document.querySelector('#title').onkeydown = (e) => { if (e.key === 'Enter') document.querySelector('#add').click(); };
document.querySelector('#clear').onclick = () => { if (confirm('确定清空？')) { items.length = 0; render(); } };
if (items.length) render();
</script>
`;
const call = (id, name, input) => ({ type: 'tool_use', id, name, input });
const say = (text) => ({ blocks: [{ type: 'text', text }] });
const plan = {
  summary: '做一个能保存数据的待办清单网页',
  steps: ['编写处理输入的模块和测试', '编写页面'],
  checks: [
    { type: 'command', name: '逻辑测试通过', command: 'node --test' },
    { type: 'browser', name: '能添加待办，刷新后还在', page: 'index.html', steps: [
      { action: 'type', selector: '#title', value: '写演示脚本' }, { action: 'click', selector: 'button', contains: '添加' },
      { action: 'type', selector: '#title', value: '录视频' }, { action: 'press', value: 'Enter' },
      { action: 'expect_count', selector: '#list li', count: 2 }, { action: 'reload' },
      { action: 'expect_text', selector: '#list', value: '录视频' },
    ] },
    { type: 'browser', name: '能清空，空输入不会添加', page: 'index.html', steps: [
      { action: 'type', selector: '#title', value: 'x' }, { action: 'click', selector: '#add' }, { action: 'click', selector: '#clear' },
      { action: 'type', selector: '#title', value: '   ' }, { action: 'click', selector: '#add' },
      { action: 'expect_hidden', selector: '#list li' },
    ] },
  ],
};
const mock = await startMock([
  { blocks: [{ type: 'thinking', thinking: '先看看文件' }, { type: 'text', text: '我先看一下项目。' }, call('1', 'read_file', { path: 'README.md' }), call('2', 'submit_plan', plan)] },
  { blocks: [
    call('3', 'edit_file', { path: 'README.md', old_text: '原始内容', new_text: '待办清单' }),
    call('4', 'write_file', { path: 'logic.js', content: 'export const clean = (s) => s.trim();\n' }),
    call('5', 'write_file', { path: 'logic.test.js', content: "import test from 'node:test';\nimport assert from 'node:assert';\nimport { clean } from './logic.js';\ntest('trim', () => assert.equal(clean(' a '), 'a'));\n" }),
    call('6', 'write_file', { path: 'package.json', content: '{ "type": "module" }\n' }),
    call('7', 'write_file', { path: 'index.html', content: page('#lists') }),
    call('8', 'run_command', { command: 'New-Item should-not-exist.txt' }),
  ] },
  say('待办清单已经全部完成！'),
  { blocks: [{ type: 'text', text: '列表的选择器写错了，我来修正。' }, call('9', 'edit_file', { path: 'index.html', old_text: "'#lists'", new_text: "'#list'" })] },
  say('已修正列表选择器。'),
  // The examiner: one question finds a real problem, one is not based on the request, one cannot be carried out.
  { blocks: [call('10', 'submit_exam', { questions: [
    { type: 'browser', name: '连按两次回车只添加一条', page: 'index.html', basis: '能添加', steps: [
      { action: 'type', selector: '#title', value: '买菜' }, { action: 'press', value: 'Enter' }, { action: 'press', value: 'Enter' },
      { action: 'expect_count', selector: '#list li', count: 1 },
    ] },
    { type: 'browser', name: '能拖动排序', page: 'index.html', basis: '支持拖动排序', steps: [{ action: 'expect_visible', selector: '#drag' }] },
    { type: 'browser', name: '找不到按钮的题', page: 'index.html', basis: '清空', steps: [{ action: 'click', selector: '#nope' }, { action: 'expect_visible', selector: 'h1' }] },
  ] })] },
  { blocks: [call('11', 'edit_file', { path: 'index.html', old_text: 'if (t) items.push(t); render(); };', new_text: "if (t) items.push(t); document.querySelector('#title').value = ''; render(); };" }), call('12', 'look_at_page', { page: 'index.html' })] },
  say('添加后会清空输入框。'),
]);
// The folder picker is a native dialog, so the project is preset; everything else goes through the UI.
writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ workspace: project }));

const KEY = 'test-key-for-mock-server';
// No Node.js on PATH, like on a reviewer's computer: "node --test" must use the one inside the app.
const sys = process.env.SystemRoot;
const env = { Path: `${sys}\\System32;${sys};${sys}\\System32\\WindowsPowerShell\\v1.0` };
let app;
let code = 0;
try {
  app = await launch(exe, packaged ? [] : [root], packaged ? 9342 : 9341, profile, env);
  const click = (label) =>
    app.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((b) => b.innerText === ${JSON.stringify(label)} && !b.disabled);
      if (!b) throw new Error('no enabled button: ' + ${JSON.stringify(label)}); b.click(); })()`);
  const type = async (selector, value) => {
    await app.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.focus(); e.select(); })()`);
    await app.send('Input.insertText', { text: value });
  };
  const read = (name) => readFileSync(path.join(project, name), 'utf8');

  await app.waitFor(/想做点什么/);
  await click('设置');
  await type('#api-key', KEY);
  await type('#base-url', 'http://example.com');
  await click('保存');
  await app.waitFor(/必须以 https/);
  await type('#base-url', mock.url);
  await click('保存');

  await type('#prompt', '做一个待办清单网页，能添加和清空');
  await click('发送');
  await app.waitFor(/批准计划/);
  await app.screenshot(path.join(shots, '1-plan.png'));
  await click('批准计划');
  await app.waitFor(/动手前先检查一遍：2 条未通过/, 30_000);
  await app.waitFor(/修改文件 README\.md/);
  assert.equal(read('README.md'), '原始内容\n', 'must not write before approval');
  await app.screenshot(path.join(shots, '2-edit-approval.png'));
  await click('本次对话都允许改文件');
  await app.waitFor(/执行命令，是否允许[\s\S]*should-not-exist/);
  await click('拒绝');

  const failed = await app.waitFor(/第 1 轮验收：2 条未通过/, 40_000);
  await app.screenshot(path.join(shots, '3-verify-failed.png'));
  assert.match(failed, /通过\s*逻辑测试通过/, 'node --test must work without Node.js installed');
  await app.waitFor(/第 2 轮验收：全部通过/, 40_000);
  await app.waitFor(/隐藏考题：1 道中 1 道未通过/, 40_000);
  await app.screenshot(path.join(shots, '5-exam.png'));
  await click('确实是问题，让 AI 修复');
  await app.waitFor(/第 3 轮验收：全部通过/, 40_000);
  const drill = await app.waitFor(/故障演习：弄坏 (\d+) 处，发现了 (\d+) 处/, 100_000);
  await app.waitFor(/加入守护清单（共 4 条）/);
  await app.waitFor(/本次任务修改了 5 个文件/);
  const [, planted, noticed] = drill.match(/弄坏 (\d+) 处，发现了 (\d+) 处/);
  assert.ok(Number(planted) >= 4 && Number(noticed) >= 3, `drill: ${noticed} of ${planted}`);
  assert.match(read('index.html'), /#title'\)\.value = ''/, 'the drill must not touch the project');
  const hidden = await app.evaluate("(() => { const e = document.querySelector('.stream'); return e.scrollHeight - e.scrollTop - e.clientHeight; })()");
  assert.ok(hidden < 2, `the newest content must stay in view, but ${hidden}px are hidden`);
  await app.screenshot(path.join(shots, '4-verify-passed.png'));

  assert.equal(existsSync(path.join(project, 'should-not-exist.txt')), false, 'rejected command must not run');
  assert.equal(mock.requests.length, 8);
  assert.equal(mock.requests[5].body.messages.length, 1, 'the examiner must start fresh');
  const looked = mock.requests[7].body.messages.at(-1).content.at(-1).content;
  assert.ok(looked[1].source.data.length > 1000 && looked[0].text.includes('待办清单'), 'the model must see the page');
  assert.ok(mock.requests.every((r) => r.key === KEY));
  const feedback = JSON.stringify(mock.requests[3].body.messages.at(-1));
  assert.match(feedback, /replaceChildren[\s\S]*index\.html 第 \d+ 行/, 'the model must see the real page error');
  const stored = readFileSync(path.join(profile, 'settings.json'), 'utf8');
  assert.ok(JSON.parse(stored).encryptedKey && !stored.includes(KEY), 'key must be stored encrypted');

  await click('档案');
  const archive = await app.waitFor(/诚信档案[\s\S]*连按两次回车只添加一条/);
  assert.match(archive, /0%\s*的任务[\s\S]*拦下 2 次假完成[\s\S]*确认 1 个/);
  await app.screenshot(path.join(shots, '6-archive.png'));
  await click('关闭');
  assert.equal(JSON.parse(read('.wadent/guard.json')).guards.length, 4);

  await click('撤销修改');
  await click('确认撤销');
  await app.waitFor(/已撤销 5 个文件的修改/);
  assert.equal(read('README.md'), '原始内容\n');
  assert.equal(existsSync(path.join(project, 'index.html')), false);
  assert.equal(existsSync(path.join(project, '.wadent')), false, 'guards of undone work must go too');
  console.log('PASS e2e');
} catch (e) {
  code = 1;
  console.error(`FAIL e2e: ${e.message}`);
  await app?.screenshot(path.join(shots, 'failure.png')).catch(() => {});
} finally {
  app?.close();
  mock.close();
}
process.exit(code);
