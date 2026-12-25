import { useEffect, useState } from 'react';
import type { ModelRecord } from '../shared/api.ts';
import { describeStep, type Guard } from '../shared/plan.ts';
import { messageOf } from './util.ts';

const percent = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : '—');

function Records({ records }: { records: ModelRecord[] }) {
  if (records.length === 0) return <p className="hint">完成第一个任务后，这里会记录 AI 说的“做完了”有多少次是真的。</p>;
  return records.map((r) => (
    <div key={r.model} className="record">
      <h3>{r.model}</h3>
      <p className="headline">
        <b>{percent(r.honestFirst, r.tasks)}</b> 的任务，它第一次说“做完了”就是真的
        <span className="hint">（{r.honestFirst}/{r.tasks} 个任务）</span>
      </p>
      <ul>
        <li>拦下 {r.falseClaims} 次假完成，其中 {r.regressions} 次弄坏了以前的功能</li>
        <li>隐藏考题执行 {r.examAsked} 道，确认 {r.examConfirmed} 个公开标准没测到的问题</li>
        <li>故障演习弄坏 {r.faults} 处，验收标准发现 {r.faultsCaught} 处（{percent(r.faultsCaught, r.faults)}）</li>
        <li>最终通过 {r.passed} 个任务{r.cost > 0 && `，花费约 ¥${r.cost.toFixed(2)}，平均每个约 ¥${(r.cost / r.tasks).toFixed(3)}`}</li>
      </ul>
    </div>
  ));
}

export function Archive({ hasProject, onClose }: { hasProject: boolean; onClose(): void }) {
  const [guards, setGuards] = useState<Guard[]>([]);
  const [records, setRecords] = useState<ModelRecord[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    const fail = (e: unknown) => setError(messageOf(e));
    window.wadent.getRecords().then(setRecords, fail);
    if (hasProject) window.wadent.listGuards().then(setGuards, fail);
  }, [hasProject]);
  const remove = (name: string) =>
    window.wadent.removeGuard(name).then(setGuards, (e) => setError(messageOf(e)));

  return (
    <div className="overlay" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <div className="dialog wide" role="dialog" aria-label="档案">
        <h2>诚信档案</h2>
        <Records records={records} />
        <h2>守护清单</h2>
        <p className="hint">验收通过的标准会存进项目的 .wadent/guard.json，以后每个任务都会自动复查，防止旧功能被改坏。</p>
        {guards.length === 0 && <p className="hint">{hasProject ? '这个项目还没有守护标准。' : '还没有选择项目。'}</p>}
        <div className="guards">
          {guards.map(({ check, task, date, trusted }) => (
            <details key={check.name}>
              <summary>{check.name}{!trusted && <span className="state bad"> 不会执行</span>}</summary>
              <p className="hint">{date} · 来自任务“{task}”</p>
              {!trusted && <p className="hint">这条命令没有在这台电脑上批准过，为了安全不会自动执行。</p>}
              <pre className="patch">
                {check.type === 'command' ? check.command : [check.serve ? `启动 ${check.serve}` : '', check.url ?? `打开 ${check.page}`, ...check.steps.map(describeStep)].filter(Boolean).join('\n')}
              </pre>
              <button onClick={() => void remove(check.name)}>不再守护</button>
            </details>
          ))}
        </div>
        {error && <p className="msg error">{error}</p>}
        <div className="row end"><button className="primary" autoFocus onClick={onClose}>关闭</button></div>
      </div>
    </div>
  );
}
