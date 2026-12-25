import { memo, useEffect, useLayoutEffect, useReducer, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { createRoot } from 'react-dom/client';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { AgentEvent, AppInfo, ApprovalAnswer, ApprovalDetail, SettingsView } from '../shared/api.ts';
import { describeStep, type CheckResult, type Drill, type Exam, type Live, type Plan } from '../shared/plan.ts';
import { Archive } from './archive.tsx';
import { DrillView, ExamView, LivePane } from './inspection.tsx';
import { messageOf } from './util.ts';

type Item =
  | { kind: 'user' | 'text' | 'thinking' | 'notice' | 'error'; text: string }
  | { kind: 'tool'; id: string; title: string; ok?: boolean; output?: string; image?: string; approval?: ApprovalDetail; plan?: Plan }
  | { kind: 'verify'; round: number; names: string[]; results?: CheckResult[] }
  | { kind: 'exam'; exam?: Exam; asking: boolean }
  | { kind: 'drill'; drill?: Drill };

interface State {
  items: Item[];
  running: boolean;
  input: number;
  output: number;
  /** Yuan; null once any part of it is unknown. */
  cost: number | null;
  /** The verification browser, while it is working. */
  live: Live | null;
  /** Files the last task changed and that can be restored. */
  changed: number;
  hasReport: boolean;
}

type Action = AgentEvent | { type: 'sent'; text: string } | { type: 'failed'; text: string } | { type: 'cleared' } | { type: 'note'; text: string };

const EMPTY: State = { items: [], running: false, input: 0, output: 0, cost: 0, live: null, changed: 0, hasReport: false };

function reduce(s: State, a: Action): State {
  const add = (item: Item, rest: Partial<State> = {}): State => ({ ...s, ...rest, items: [...s.items, item] });
  const patchTool = (id: string, patch: Partial<Extract<Item, { kind: 'tool' }>>): State => ({
    ...s,
    items: s.items.map((i) => (i.kind === 'tool' && i.id === id ? { ...i, ...patch } : i)),
  });
  switch (a.type) {
    case 'sent':
      return add({ kind: 'user', text: a.text }, { running: true });
    case 'failed':
      return add({ kind: 'error', text: a.text }, { running: false });
    case 'cleared':
      return EMPTY;
    case 'text':
    case 'thinking': {
      const last = s.items.at(-1);
      return last?.kind === a.type
        ? { ...s, items: [...s.items.slice(0, -1), { kind: a.type, text: last.text + a.delta }] }
        : add({ kind: a.type, text: a.delta });
    }
    case 'tool-start':
      return add({ kind: 'tool', id: a.id, title: a.title });
    case 'approval':
      if (a.detail.kind === 'exam') return { ...s, live: null, items: s.items.map((i, n) => (n === s.items.length - 1 && i.kind === 'exam' ? { ...i, asking: true } : i)) };
      return patchTool(a.id, { approval: a.detail, ...(a.detail.kind === 'plan' && { plan: a.detail.plan }) });
    case 'tool-end':
      return patchTool(a.id, { ok: a.ok, output: a.output, image: a.image, approval: undefined });
    case 'note':
      return add({ kind: 'notice', text: a.text });
    case 'verify-start':
      return add({ kind: 'verify', round: a.round, names: a.names });
    case 'live':
      // A new check starts with an empty screen and no pointer.
      return { ...s, live: s.live?.check === a.live.check ? { ...s.live, ...a.live } : a.live };
    case 'exam-start':
      return add({ kind: 'exam', asking: false });
    case 'exam-end': {
      const at = s.items.findLastIndex((i) => i.kind === 'exam');
      return { ...s, live: null, items: s.items.with(at, { kind: 'exam', exam: a.exam, asking: false }) };
    }
    case 'drill-start':
      return add({ kind: 'drill' });
    case 'drill-end': {
      const at = s.items.findLastIndex((i) => i.kind === 'drill');
      return { ...s, items: s.items.with(at, { kind: 'drill', drill: a.drill }) };
    }
    case 'guarded':
      return add({ kind: 'notice', text: `已把 ${a.added} 条通过的标准加入守护清单（共 ${a.total} 条），以后的任务都会自动复查。` });
    case 'verify-end':
      return {
        ...s,
        live: null,
        hasReport: true,
        items: s.items.map((i) => (i.kind === 'verify' && i.round === a.round && !i.results ? { ...i, results: a.results } : i)),
      };
    case 'changes':
      return { ...s, changed: a.files };
    case 'usage':
      return { ...s, input: s.input + a.input, output: s.output + a.output, cost: a.cost === null || s.cost === null ? null : s.cost + a.cost };
    case 'compacted':
      return add({ kind: 'notice', text: `历史过长，已压缩较早的 ${a.dropped} 条消息（前 10 轮仍保留原文）。` });
    case 'done':
      if (a.status === 'finished') return { ...s, running: false, live: null };
      return add(
        { kind: a.status === 'error' ? 'error' : 'notice', text: a.message ?? '任务已停止' },
        { running: false, live: null },
      );
  }
}

function Patch({ text }: { text: string }) {
  const lines = text.split('\n').filter((l) => !/^(Index: |={10,}|--- |\+\+\+ |\\ No newline)/.test(l));
  const cls = (l: string) => (l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : l.startsWith('@@') ? 'hunk' : undefined);
  return (
    <pre className="patch">
      {lines.map((l, i) => (
        <div key={i} className={cls(l)}>{l || ' '}</div>
      ))}
    </pre>
  );
}

function PlanView({ plan }: { plan: Plan }) {
  return (
    <div className="plan">
      <p><b>{plan.summary}</b></p>
      <ol>{plan.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
      {plan.retire && <p className="retire"><b>不再守护的旧行为：</b>{plan.retire.join('、')}</p>}
      <p><b>验收标准</b></p>
      {plan.checks.map((c, i) => (
        <details key={i} open={c.type === 'command'}>
          <summary>{c.type === 'browser' ? '浏览器' : '命令'} · {c.name}</summary>
          <pre className="patch">
            {c.type === 'command'
              ? c.command
              : [c.serve ? `启动 ${c.serve}` : '', c.url ?? `打开 ${c.page}`, ...c.steps.map(describeStep)].filter(Boolean).join('\n')}
          </pre>
        </details>
      ))}
    </div>
  );
}

function VerifyView({ item }: { item: Extract<Item, { kind: 'verify' }> }) {
  const passed = item.results?.filter((r) => r.passed).length ?? 0;
  const ok = item.results && passed === item.results.length;
  const baseline = item.round === 0; // Failing before the work starts is expected, not an error.
  return (
    <div className={`verify ${item.results ? (ok ? 'good' : baseline ? '' : 'bad') : ''}`}>
      <h3>
        {baseline ? '动手前先检查一遍' : `第 ${item.round} 轮验收`}：
        {!item.results ? '程序正在检查…' : ok ? '全部通过' : `${item.results.length - passed} 条未通过`}
      </h3>
      {item.results
        ? item.results.map((r, i) => (
            <details key={i} open={!r.passed && !baseline}>
              <summary><span className={`state ${r.passed ? 'good' : 'bad'}`}>{r.passed ? '通过' : '未通过'}</span>{r.source === 'guard' && <span className="tag">旧功能</span>}{r.name}</summary>
              <pre className="patch">{r.detail}</pre>
              {r.screenshot && <img src={r.screenshot} alt={`${r.name} 的截图`} />}
            </details>
          ))
        : item.names.map((n, i) => <p key={i} className="hint">{n}</p>)}
    </div>
  );
}

function Approval({ id, detail }: { id: string; detail: ApprovalDetail }) {
  const [answered, setAnswered] = useState(false);
  const answer = (a: ApprovalAnswer) => {
    setAnswered(true);
    void window.wadent.answerApproval(id, a);
  };
  return (
    <div className="approval">
      {detail.kind === 'plan' ? (
        <>
          <PlanView plan={detail.plan} />
          <p className="hint">批准后，程序会按这些标准自动验收；其中的命令会直接执行，不再逐条询问，故障演习时还会在临时副本里重复执行。通过的标准会存进项目的 .wadent 文件夹，以后每次复查。</p>
        </>
      ) : detail.kind === 'edit' ? (
        <>
          <p>{detail.isNew ? '新建文件' : '修改文件'} <b>{detail.path}</b>，是否允许？</p>
          <Patch text={detail.patch} />
        </>
      ) : detail.kind === 'command' && (
        <>
          <p>在 {detail.cwd} 执行命令，是否允许？</p>
          <pre className="patch">{detail.command}</pre>
          <p className="hint">命令以你的账户权限运行，可以影响项目以外的文件，请看清楚再允许。</p>
        </>
      )}
      <div className="row">
        <button className="primary" disabled={answered} onClick={() => answer('allow')}>
          {detail.kind === 'plan' ? '批准计划' : '允许'}
        </button>
        {detail.kind !== 'command' && (
          <button disabled={answered} onClick={() => answer('allow-edits')}>
            {detail.kind === 'plan' ? '批准，且改文件不再询问' : '本次对话都允许改文件'}
          </button>
        )}
        {detail.kind === 'command' && (
          <button disabled={answered} onClick={() => answer('allow-run')}>
            本次对话都允许命令
          </button>
        )}
        <button disabled={answered} onClick={() => answer('reject')}>拒绝</button>
      </div>
    </div>
  );
}

/** Live pictures redraw the window many times a second; items that did not change are left alone. */
const ItemView = memo(function ItemView({ item }: { item: Item }) {
  if (item.kind === 'thinking') {
    return <details className="thinking"><summary>思考过程</summary><p>{item.text}</p></details>;
  }
  if (item.kind === 'verify') return <VerifyView item={item} />;
  if (item.kind === 'exam') return <ExamView exam={item.exam} asking={item.asking} />;
  if (item.kind === 'drill') return <DrillView drill={item.drill} />;
  if (item.kind === 'text') {
    // Links stay plain text: the window never leaves its own page.
    return (
      <div className="markdown">
        <Markdown remarkPlugins={[remarkGfm]} components={{ a: (p) => <u title={p.href}>{p.children}</u>, img: () => null }}>
          {item.text}
        </Markdown>
      </div>
    );
  }
  if (item.kind !== 'tool') return <div className={`msg ${item.kind}`}>{item.text}</div>;
  const state = item.approval ? '待审批' : item.ok === undefined ? '进行中' : item.ok ? '完成'
    : /^错误：用户(拒绝|没有批准)/.test(item.output ?? '') ? '已拒绝' : '失败';
  return (
    <div className="tool">
      <details>
        <summary>
          <span className={`state ${item.approval ? 'wait' : item.ok === false ? 'bad' : item.ok ? 'good' : ''}`}>{state}</span>
          <span className="title">{item.title}</span>
        </summary>
        {item.plan && !item.approval && <PlanView plan={item.plan} />}
        {item.output && <pre className="patch">{item.output}</pre>}
      </details>
      {item.image && <img className="seen" src={item.image} alt="AI 看到的网页" />}
      {item.approval && <Approval id={item.id} detail={item.approval} />}
    </div>
  );
});

function SettingsDialog(p: { settings: SettingsView; onSaved(s: SettingsView): void; onClose(): void }) {
  const [baseUrl, setBaseUrl] = useState(p.settings.baseUrl);
  const [model, setModel] = useState(p.settings.model);
  const [apiKey, setApiKey] = useState('');
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      p.onSaved(await window.wadent.saveSettings({ baseUrl, model, apiKey }));
      p.onClose();
    } catch (err) {
      setError(messageOf(err));
    }
  };
  return (
    <div className="overlay">
      <form className="dialog" onSubmit={submit}>
        <h2>设置</h2>
        <label>
          API Key
          <input id="api-key" type="password" autoFocus autoComplete="off" value={apiKey}
            placeholder={p.settings.hasKey ? '已保存，留空表示不修改' : '粘贴你的 Key'}
            onChange={(e) => setApiKey(e.target.value)} />
        </label>
        <p className="hint">加密后只保存在这台电脑上。</p>
        <label>
          接口地址（Anthropic 格式）
          <input id="base-url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
        </label>
        <label>
          模型
          <input id="model" value={model} onChange={(e) => setModel(e.target.value)} />
        </label>
        {error && <p className="msg error">{error}</p>}
        <div className="row end">
          <button type="button" onClick={p.onClose}>取消</button>
          <button id="save-settings" className="primary">保存</button>
        </div>
      </form>
    </div>
  );
}

function App() {
  const [info, setInfo] = useState<AppInfo>();
  const [settings, setSettings] = useState<SettingsView>();
  const [showSettings, setShowSettings] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  const [state, dispatch] = useReducer(reduce, EMPTY);
  const [draft, setDraft] = useState('');
  const [confirmUndo, setConfirmUndo] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const lastTop = useRef(0);

  useEffect(() => {
    void window.wadent.getAppInfo().then(setInfo);
    void window.wadent.getSettings().then(setSettings);
    return window.wadent.onEvent(dispatch);
  }, []);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [state.items, state.running, state.changed, state.live !== null]); // The task bar shrinks the list when it appears.

  if (!settings) return null;

  const attempt = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch (e) {
      dispatch({ type: 'failed', text: messageOf(e) });
    }
  };
  const send = () => {
    const text = draft.trim();
    if (!text || state.running) return;
    setDraft('');
    pinned.current = true;
    dispatch({ type: 'sent', text });
    void attempt(() => window.wadent.send(text));
  };
  const onKey = (e: KeyboardEvent) => {
    // Enter also confirms a Chinese input method candidate; that must not send.
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    send();
  };
  const pick = () =>
    attempt(async () => {
      const next = await window.wadent.pickWorkspace();
      if (next.workspace !== settings.workspace) dispatch({ type: 'cleared' });
      setSettings(next);
    });
  const setOption = (option: Partial<Pick<SettingsView, 'strict' | 'slow'>>) =>
    attempt(async () => setSettings(await window.wadent.setOptions({ strict: settings.strict, slow: settings.slow, ...option })));
  const reset = () =>
    attempt(async () => {
      await window.wadent.reset();
      dispatch({ type: 'cleared' });
    });
  const undo = () =>
    attempt(async () => {
      setConfirmUndo(false);
      const { restored, skipped } = await window.wadent.rollback();
      const kept = skipped.length ? `；以下文件之后又被改动过，没有动它们：${skipped.join('、')}` : '';
      dispatch({ type: 'note', text: `已撤销 ${restored} 个文件的修改${kept}` });
    });
  const exportReport = () =>
    attempt(async () => {
      const file = await window.wadent.exportReport();
      if (file) dispatch({ type: 'note', text: `报告已保存到 ${file}` });
    });
  const ready = settings.hasKey && settings.workspace !== null;

  return (
    <div className="app">
      <header>
        <b>wAdent</b>
        <button className="folder" disabled={state.running} onClick={pick} title={settings.workspace ?? ''}>
          {settings.workspace ?? '选择项目文件夹'}
        </button>
        <span className="usage">{state.output > 0 && `${((state.input + state.output) / 1000).toFixed(1)}k tokens${state.cost ? ` · 约 ¥${state.cost.toFixed(3)}` : ''}`}</span>
        <button disabled={state.running || state.items.length === 0} onClick={reset}>新对话</button>
        <button onClick={() => setShowArchive(true)}>档案</button>
        <button id="open-settings" disabled={state.running} onClick={() => setShowSettings(true)}>设置</button>
      </header>

      <div className="stream" ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          // Content may have grown since this event was queued, so only moving up counts as leaving the end.
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 40) pinned.current = true;
          else if (el.scrollTop < lastTop.current) pinned.current = false;
          lastTop.current = el.scrollTop;
        }}>
        {state.items.length === 0 ? (
          <div className="empty">
            <h1>想做点什么？</h1>
            <ol>
              <li className={settings.hasKey ? 'ok' : ''}>在设置中填写 API Key</li>
              <li className={settings.workspace ? 'ok' : ''}>选择项目文件夹</li>
              <li>描述你的需求；批准计划和验收标准后，它才会动手</li>
            </ol>
            {info && (
              <footer>v{info.version} · Electron {info.electron} · Node {info.node} · Chromium {info.chrome}</footer>
            )}
          </div>
        ) : (
          state.items.map((item, i) => <ItemView key={item.kind === 'tool' ? item.id : i} item={item} />)
        )}
        {state.live && <LivePane live={state.live} />}
      </div>

      {!state.running && (state.changed > 0 || state.hasReport) && (
        <div className="taskbar">
          {state.changed > 0 && <span className="hint">本次任务修改了 {state.changed} 个文件</span>}
          {state.changed > 0 && !confirmUndo && <button onClick={() => setConfirmUndo(true)}>撤销修改</button>}
          {confirmUndo && (
            <>
              <span>恢复到任务开始前？命令产生的改动不会撤销。</span>
              <button onClick={undo}>确认撤销</button>
              <button onClick={() => setConfirmUndo(false)}>取消</button>
            </>
          )}
          {state.hasReport && <button onClick={exportReport}>导出验收报告</button>}
        </div>
      )}

      <div className="composer">
        <textarea id="prompt" value={draft} rows={3} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey}
          placeholder={ready ? '描述需求，Enter 发送，Shift+Enter 换行' : '请先填写 API Key 并选择项目文件夹'} />
        {state.running
          ? <button id="stop" onClick={() => void window.wadent.stop()}>停止</button>
          : <button id="send" className="primary" disabled={!ready || !draft.trim()} onClick={send}>发送</button>}
      </div>

      <div className="options">
        <label title="验收通过后，再用隐藏考题和故障演习检查一遍。会多花一些时间和费用">
          <input type="checkbox" checked={settings.strict} disabled={state.running} onChange={(e) => void setOption({ strict: e.target.checked })} />
          严格验收（隐藏考题 + 故障演习）
        </label>
        <label title="放慢验收时的操作，方便看清每一步">
          <input type="checkbox" checked={settings.slow} disabled={state.running} onChange={(e) => void setOption({ slow: e.target.checked })} />
          慢放验收过程
        </label>
      </div>

      {showArchive && <Archive hasProject={settings.workspace !== null} onClose={() => setShowArchive(false)} />}
      {showSettings && (
        <SettingsDialog settings={settings} onSaved={setSettings} onClose={() => setShowSettings(false)} />
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
