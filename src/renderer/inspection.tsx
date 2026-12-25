import { useState } from 'react';
import { describeStep, type Drill, type Exam, type Live } from '../shared/plan.ts';

/** The verification browser at work, with a pointer where it clicks. */
export function LivePane({ live }: { live: Live }) {
  return (
    <figure className="live">
      <figcaption><span className="dot" />{live.check}{live.step && <span className="hint">{live.step}</span>}</figcaption>
      <div className="screen">
        {live.image && <img src={live.image} alt="验收浏览器的实时画面" />}
        {live.at && <span className="pointer" style={{ left: `${live.at.x * 100}%`, top: `${live.at.y * 100}%` }} />}
      </div>
    </figure>
  );
}

const VERDICT = {
  passed: ['通过', 'good'],
  failed: ['未通过', 'bad'],
  invalid: ['不计入', ''],
} as const;

export function ExamView({ exam, asking }: { exam?: Exam; asking: boolean }) {
  const [answered, setAnswered] = useState(false);
  const answer = (fix: boolean) => {
    setAnswered(true);
    void window.wadent.answerApproval('exam', fix ? 'allow' : 'reject');
  };
  if (!exam) {
    return (
      <div className="verify">
        <h3>隐藏考题：考官正在出题…</h3>
        <p className="hint">另一个独立的 AI 按你的原话出几道题，写代码的 AI 事先看不到。</p>
      </div>
    );
  }
  const failed = exam.results.filter((r) => r.verdict === 'failed').length;
  const counted = exam.results.filter((r) => r.verdict !== 'invalid').length;
  return (
    <div className={`verify ${failed ? 'bad' : counted ? 'good' : ''}`}>
      <h3>隐藏考题：{counted === 0 ? '没有可用的题目' : failed ? `${counted} 道中 ${failed} 道未通过` : `${counted} 道全部通过`}</h3>
      {exam.note && <p className="hint">{exam.note}</p>}
      {exam.results.map((r, i) => (
        <details key={i} open={r.verdict === 'failed'}>
          <summary><span className={`state ${VERDICT[r.verdict][1]}`}>{VERDICT[r.verdict][0]}</span>{r.name}</summary>
          <p className="hint">依据你的原话：“{r.basis}”</p>
          <pre className="patch">{r.detail || (r.check.type === 'browser' ? r.check.steps.map(describeStep).join('\n') : '')}</pre>
          {r.screenshot && <img src={r.screenshot} alt={`${r.name} 的截图`} />}
        </details>
      ))}
      {exam.dropped > 0 && <p className="hint">另有 {exam.dropped} 道题在你的原话中找不到依据、重复或格式不对，已被程序作废。</p>}
      {asking && (
        <div className="approval">
          <p>考官也可能出错。上面未通过的情况，是你想修复的问题吗？</p>
          <div className="row">
            <button className="primary" disabled={answered} onClick={() => answer(true)}>确实是问题，让 AI 修复</button>
            <button disabled={answered} onClick={() => answer(false)}>题目不合理，忽略</button>
          </div>
        </div>
      )}
      {exam.decision && <p className="hint">{exam.decision === 'fix' ? '你确认了问题，这些题已加入正式标准。' : '你判断题目不合理，已忽略。'}</p>}
    </div>
  );
}

export function DrillView({ drill }: { drill?: Drill }) {
  if (!drill) {
    return (
      <div className="verify">
        <h3>故障演习：正在故意弄坏代码…</h3>
        <p className="hint">只改内存或临时副本，不动你的文件。如果弄坏了验收还能通过，说明标准有漏洞。</p>
      </div>
    );
  }
  const total = drill.faults.length;
  const caught = drill.faults.filter((f) => f.caughtBy).length;
  return (
    <div className={`verify ${total === 0 ? '' : caught === total ? 'good' : 'warn'}`}>
      <h3>故障演习：{total === 0 ? '跳过' : `弄坏 ${total} 处，发现了 ${caught} 处`}</h3>
      {total > 0 && (
        <div className="cells" aria-hidden="true">
          {drill.faults.map((f, i) => <span key={i} className={f.caughtBy ? 'good' : 'warn'} title={`${f.file} 第 ${f.line} 行`} />)}
        </div>
      )}
      {drill.note && <p className="hint">{drill.note}</p>}
      {drill.faults.map((f, i) => (
        <details key={i}>
          <summary><span className={`state ${f.caughtBy ? 'good' : 'wait'}`}>{f.caughtBy ? '发现' : '没发现'}</span>{f.file} 第 {f.line} 行：{f.what}</summary>
          <pre className="patch"><div className="del">- {f.before}</div>{f.after && <div className="add">+ {f.after}</div>}</pre>
          <p className="hint">{f.caughtBy ? `发现者：${f.caughtBy}` : '没有标准检查到这里，建议你亲自看一眼；也可能这处改动本来就不影响使用。'}</p>
        </details>
      ))}
    </div>
  );
}
