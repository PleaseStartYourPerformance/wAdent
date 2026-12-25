import Anthropic from '@anthropic-ai/sdk';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AgentEvent, ApprovalAnswer, ApprovalDetail } from '../shared/api.ts';
import type { Exam, Guard } from '../shared/plan.ts';
import { writeExam } from './agent/examiner.ts';
import { Journal } from './agent/journal.ts';
import { addUserText, newTask, runAgent } from './agent/loop.ts';
import { estimateCost } from './pricing.ts';
import { appendRecord } from './record.ts';
import { readApiKey, viewSettings } from './settings.ts';
import { runBrowserCheck } from './verify/browser.ts';
import { runChecks, type BrowserOptions } from './verify/checks.ts';
import { runDrill } from './verify/drill.ts';
import { GuardStore } from './verify/guard.ts';
import { buildReport } from './verify/report.ts';

/** The one conversation the window shows: its history, the running task, and open approvals. */
export class Session {
  private messages: Anthropic.MessageParam[] = [];
  private seen = new Map<string, string>();
  private task = newTask();
  private taskId = randomUUID();
  private taskCost = 0;
  private request = '';
  /** Everything the user said about the current task; the examiner may only ask about this. */
  private said: string[] = [];
  /** Kept apart from the task's own changes, which the user sees counted. */
  private guardJournal = new Journal();
  private report: string | null = null;
  private editsAllowed = false;
  private note = '';
  private running: AbortController | null = null;
  private pending = new Map<string, (answer: ApprovalAnswer) => void>();
  private readonly emit: (event: AgentEvent) => void;
  private readonly dataDir: string;
  private readonly guards: GuardStore;

  constructor(emit: (event: AgentEvent) => void, dataDir: string) {
    this.emit = emit;
    this.dataDir = dataDir;
    this.guards = new GuardStore(path.join(dataDir, 'trusted-commands.json'));
  }

  get busy() {
    return this.running !== null;
  }

  /** Checks that the task can start, then lets it run; progress arrives as events. */
  send(text: string) {
    if (this.running) throw new Error('上一个任务还在进行');
    const { baseUrl, model, workspace, strict, slow } = viewSettings();
    const apiKey = readApiKey();
    if (!workspace) throw new Error('请先选择项目文件夹');
    if (!apiKey) throw new Error('请先在设置中填写 API Key');
    if (!text.trim()) throw new Error('请输入内容');

    // An unfinished plan stays in force; a finished one does not cover the next request.
    if (this.task.passed) {
      this.task.plan = null;
      this.task.passed = false;
      this.said = [];
      this.taskId = randomUUID();
      this.taskCost = 0;
    }
    this.said = [...this.said, text].slice(-6);
    if (!this.task.plan) this.request = text;
    this.task.dirty &&= this.task.plan !== null;
    addUserText(this.messages, this.note + text);
    this.note = '';

    const controller = new AbortController();
    this.running = controller;
    const { signal } = controller;
    // authToken: null keeps a token in the user's environment from being sent to this server.
    const client = new Anthropic({ apiKey, authToken: null, baseURL: baseUrl });
    const usage = (u: Anthropic.Usage) => {
      const cost = estimateCost(baseUrl, model, u);
      this.taskCost += cost ?? 0;
      const input = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      this.emit({ type: 'usage', input, output: u.output_tokens, cost });
    };
    const watch = { slow, onLive: (live: Parameters<NonNullable<BrowserOptions['onLive']>>[0]) => this.emit({ type: 'live', live }) };
    const run = async () => {
      if (!this.task.plan) this.task.guards = (await this.guards.list(workspace)).filter((g) => g.trusted);
      return runAgent({
        client,
        model,
        root: workspace,
        messages: this.messages,
        seen: this.seen,
        task: this.task,
        signal,
        usage,
        emit: this.emit,
        approve: (id, detail) => this.approve(id, detail, signal),
        verify: (checks, source) =>
          source === 'plan'
            ? runChecks(workspace, checks, runBrowserCheck, signal, watch)
            : runChecks(workspace, checks, runBrowserCheck, signal, {}, 3),
        look: (page, width) =>
          runBrowserCheck(workspace, { type: 'browser', name: page, page, steps: [] }, signal, { width, text: true }),
        examine: !strict ? undefined : async (plan): Promise<Exam> => {
          if (!plan.checks.some((c) => c.type === 'browser')) return { results: [], dropped: 0, note: '这次没有网页可以操作，跳过隐藏考题' };
          const files = this.task.journal.files(workspace);
          const { questions, dropped } = await writeExam({ client, model, root: workspace, requests: this.said, plan, files, signal, onUsage: usage });
          const results = await runChecks(workspace, questions.map((q) => q.check), runBrowserCheck, signal, watch);
          return {
            dropped,
            results: results.map((r, i) => ({ ...r, ...questions[i]!, verdict: r.passed ? 'passed' : r.stuck ? 'invalid' : 'failed' })),
            note: questions.length ? undefined : '考官没有找到值得追加的题目',
          };
        },
        drill: !strict ? undefined : async (plan, results) =>
          runDrill({ root: workspace, changes: await this.task.journal.changes(), checks: plan.checks, results, browser: runBrowserCheck, signal }),
      });
    };
    void run()
      .catch((e): AgentEvent => ({ type: 'done', status: 'error', message: String(e) }))
      .then(async (done) => {
        const { plan, rounds, baseline, journal, exam, drill } = this.task;
        if (plan && (baseline || rounds.length)) {
          this.report = buildReport({ request: this.request, project: workspace, plan, baseline, rounds, exam, drill, files: journal.files(workspace) });
        }
        // Bookkeeping must not turn a finished task into a failed one.
        await this.remember(workspace, model).catch((e) => console.error(e));
        this.running = null;
        this.emit(done);
      });
  }

  /** Turns what passed into guards for later tasks, and notes how truthful the model's claims were. */
  private async remember(workspace: string, model: string) {
    const { plan, passed, rounds, exam, drill } = this.task;
    if (!plan || rounds.length === 0) return;
    if (passed) {
      this.guardJournal.clear();
      const asked = exam?.results.filter((r) => r.verdict === 'passed').map((r) => r.check) ?? [];
      const added = await this.guards.add(workspace, [...plan.checks, ...asked], this.request, plan.retire ?? [], this.guardJournal);
      const total = (await this.guards.list(workspace)).length;
      if (added) this.emit({ type: 'guarded', added, total });
    }
    const confirmed = exam?.decision === 'fix' ? exam.results.filter((r) => r.verdict === 'failed').length : 0;
    const failed = rounds.filter((r) => r.results.some((c) => !c.passed));
    await appendRecord(path.join(this.dataDir, 'records.jsonl'), {
      id: this.taskId, model, at: new Date().toISOString(), passed,
      claims: rounds.length,
      falseClaims: failed.length + Number(confirmed > 0),
      regressions: failed.filter((r) => r.results.some((c) => c.source === 'guard' && !c.passed)).length,
      examAsked: exam?.results.filter((r) => r.verdict !== 'invalid').length ?? 0,
      examConfirmed: confirmed,
      faults: drill?.faults.length ?? 0,
      faultsCaught: drill?.faults.filter((f) => f.caughtBy).length ?? 0,
      cost: this.taskCost,
    });
  }

  private project(): string {
    const { workspace } = viewSettings();
    if (!workspace) throw new Error('请先选择项目文件夹');
    return workspace;
  }

  listGuards(): Promise<Guard[]> {
    return this.guards.list(this.project());
  }

  async removeGuard(name: string): Promise<Guard[]> {
    if (this.running) throw new Error('请先停止当前任务');
    await this.guards.remove(this.project(), name);
    return this.listGuards();
  }

  private async approve(id: string, detail: ApprovalDetail, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    if (detail.kind === 'edit' && this.editsAllowed) return true;
    const answer = await new Promise<ApprovalAnswer>((resolve) => {
      this.pending.set(id, resolve);
      signal.addEventListener('abort', () => resolve('reject'), { once: true });
      this.emit({ type: 'approval', id, detail });
    });
    this.pending.delete(id);
    // For a plan this means: approve it, and do not ask again for each file.
    const editsToo = answer === 'allow-edits' && (detail.kind === 'plan' || detail.kind === 'edit');
    if (editsToo) this.editsAllowed = true;
    return answer === 'allow' || editsToo;
  }

  answer(id: string, answer: ApprovalAnswer) {
    this.pending.get(id)?.(answer);
  }

  stop() {
    this.running?.abort();
  }

  async rollback() {
    if (this.running) throw new Error('请先停止当前任务');
    const { workspace } = viewSettings();
    if (!workspace) throw new Error('项目文件夹不存在');
    const result = await this.task.journal.rollback(workspace);
    await this.guardJournal.rollback(workspace);
    const left = this.task.journal;
    this.task = { ...newTask(), journal: left };
    this.note = '（系统提示：用户刚刚撤销了上一个任务对文件的修改，动手前请重新读取文件并提交计划。）\n\n';
    this.emit({ type: 'changes', files: left.size });
    return result;
  }

  getReport(): string {
    if (!this.report) throw new Error('还没有验收报告');
    return this.report;
  }

  reset() {
    if (this.running) throw new Error('请先停止当前任务');
    this.messages = [];
    this.seen.clear();
    this.task = newTask();
    this.said = [];
    this.taskId = randomUUID();
    this.taskCost = 0;
    this.guardJournal.clear();
    this.report = null;
    this.note = '';
    this.editsAllowed = false;
  }
}
