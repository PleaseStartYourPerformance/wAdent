import type { CheckResult, Drill, Exam, Plan, Round } from '../../shared/plan.ts';

export interface ReportData {
  request: string;
  project: string;
  plan: Plan;
  baseline: CheckResult[] | null;
  rounds: Round[];
  exam?: Exam | null;
  drill?: Drill | null;
  /** Files changed through the file tools. */
  files: string[];
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** One self-contained HTML file, screenshots included, that can be sent to anyone. */
export function buildReport(d: ReportData, date = new Date()): string {
  const stages = [...(d.baseline ? [{ round: 0, results: d.baseline }] : []), ...d.rounds];
  const passed = stages.at(-1)?.results.every((r) => r.passed) ?? false;
  const rounds = stages.map((round) => `
  <section>
    <h2>${round.round === 0 ? '动手前' : `第 ${round.round} 轮`}：${round.results.filter((r) => r.passed).length}/${round.results.length} 通过</h2>
    ${round.results.map((r) => `<details${r.passed || round.round === 0 ? '' : ' open'}>
      <summary class="${r.passed ? 'ok' : 'bad'}">${r.passed ? '通过' : '未通过'} · ${r.source === 'guard' ? '[旧功能] ' : ''}${esc(r.name)} <small>${(r.durationMs / 1000).toFixed(1)} 秒</small></summary>
      <pre>${esc(r.detail)}</pre>
      ${r.screenshot ? `<img src="${esc(r.screenshot)}" alt="${esc(r.name)} 的截图">` : ''}
    </details>`).join('\n    ')}
  </section>`).join('');
  const verdicts = { passed: '通过', failed: '未通过', invalid: '无法执行，不计入' };
  const exam = d.exam && `
  <section>
    <h2>隐藏考题${d.exam.decision === 'fix' ? '（未通过的已交给 AI 修复，并加入正式标准）' : d.exam.decision === 'ignore' ? '（用户判断未通过的题目不成立）' : ''}</h2>
    ${d.exam.note ? `<p>${esc(d.exam.note)}</p>` : ''}
    ${d.exam.results.map((r) => `<details><summary class="${r.verdict === 'failed' ? 'bad' : 'ok'}">${verdicts[r.verdict]} · ${esc(r.name)}</summary>
      <p>依据用户原话：“${esc(r.basis)}”</p><pre>${esc(r.detail)}</pre>
      ${r.screenshot ? `<img src="${esc(r.screenshot)}" alt="${esc(r.name)} 的截图">` : ''}</details>`).join('\n    ')}
  </section>`;
  const drill = d.drill && `
  <section>
    <h2>故障演习：故意弄坏 ${d.drill.faults.length} 处，发现 ${d.drill.faults.filter((f) => f.caughtBy).length} 处</h2>
    ${d.drill.note ? `<p>${esc(d.drill.note)}</p>` : ''}
    ${d.drill.faults.map((f) => `<details><summary class="${f.caughtBy ? 'ok' : 'bad'}">${f.caughtBy ? '已发现' : '没发现'} · ${esc(f.file)} 第 ${f.line} 行：${esc(f.what)}</summary>
      <pre>- ${esc(f.before)}\n+ ${esc(f.after)}</pre>${f.caughtBy ? `<p>发现者：${esc(f.caughtBy)}</p>` : '<p>没有标准检查到这里，也可能是这处改动不影响使用。</p>'}</details>`).join('\n    ')}
  </section>`;
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>wAdent 验收报告</title>
<style>
  body { max-width: 860px; margin: 40px auto; padding: 0 20px; font: 16px/1.6 'Segoe UI', 'Microsoft YaHei UI', sans-serif; color: #1d2126; }
  .ok { color: #17693f; } .bad { color: #b3261e; } small { color: #667; }
  details { border: 1px solid #d5d9df; border-radius: 8px; padding: 8px 14px; margin: 10px 0; } summary { cursor: pointer; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; background: #f4f5f7; padding: 10px; border-radius: 6px; font: 13px/1.5 Consolas, 'Microsoft YaHei UI', monospace; }
  img { max-width: 100%; border: 1px solid #d5d9df; }
</style>
<h1>验收报告：<span class="${passed ? 'ok' : 'bad'}">${passed ? '通过' : '未通过'}</span></h1>
<p><b>需求：</b>${esc(d.request)}</p>
<p><b>计划：</b>${esc(d.plan.summary)}</p>
<p><b>项目：</b>${esc(d.project)}<br><b>时间：</b>${esc(date.toLocaleString('zh-CN'))}</p>
<p><b>修改的文件：</b>${d.files.length ? d.files.map(esc).join('、') : '没有通过文件工具修改任何文件，以下检查的是已有内容'}</p>
<p><small>以上结论由 wAdent 按用户批准的验收标准实际执行得出，不是模型的自我评价。</small></p>
${rounds}${exam || ''}${drill || ''}
</html>
`;
}
