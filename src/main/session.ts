import Anthropic from '@anthropic-ai/sdk';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AgentEvent, ApprovalAnswer, ApprovalDetail } from '../shared/api.ts';
import type { Exam, Guard } from '../shared/plan.ts';
import { writeExam } from './agent/examiner.ts';
import { Journal } from './agent/journal.ts';
import { addUserText, newTask, runAgent } from './agent/loop.ts';
import { clip } from './agent/command.ts';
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
  /** Commands in this conversation the user chose not to be asked about again. */
  private readonly allowedCommands = new Set<string>();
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
    // A finished task releases its blanket approvals; an unfinished plan keeps them.
    if (this.task.passed) {
      this.editsAllowed = false;
      this.allowedCommands.clear();
    }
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
        verify: async (checks, source) => {
          if (source === 'plan') return runChecks(workspace, checks, runBrowserCheck, signal, watch);
          // Guards run several at once; serve commands must be ones approved on this computer.
          const trusted = new Set((await this.guards.list(workspace)).filter((g) => g.trusted)
            .map((g) => (g.check.type === 'command' ? g.check.command : (g.check.serve ?? ''))).filter(Boolean));
          return runChecks(workspace, checks, runBrowserCheck, signal, { trusted }, 3);
        },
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
        compact: async (messages) => this.compact(client, model, messages, signal, usage),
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

  /**
   * Replaces older history with a summary. Keeps the newest messages verbatim and the first user
   * message (the task), so the conversation stays valid and the model remembers what it was asked.
   */
  private async compact(
    client: Anthropic,
    model: string,
    messages: Anthropic.MessageParam[],
    signal: AbortSignal,
    usage: (u: Anthropic.Usage) => void,
  ): Promise<Anthropic.MessageParam[] | null> {
    const KEEP = 8; // newest messages stay verbatim
    const head = messages.slice(0, Math.max(1, messages.length - KEEP));
    // The kept tail must start on a user message and must not begin with a tool_result
    // whose tool_use was summarized away; otherwise the roles or pairs would be invalid.
    let tail = messages.slice(-KEEP);
    while (tail.length > 2 && (tail[0]!.role !== 'user' ||
           (typeof tail[0]!.content !== 'string' && tail[0]!.content.some((b) => b.type === 'tool_result')))) {
      tail = tail.slice(1);
    }
    // Tool results dominate the size; flatten everything older to readable text.
    const flat = head.map((m) => {
      const text = typeof m.content === 'string'
        ? m.content
        : m.content.map((b) => {
            if (b.type === 'text') return b.text;
            if (b.type === 'tool_use') return `[调用工具 ${b.name}]`;
            if (b.type === 'tool_result') {
              const body = typeof b.content === 'string' ? b.content : (b.content ?? []).map((c) => (c.type === 'text' ? c.text : '[图片]')).join('');
              return `[工具结果${b.is_error ? '（失败）' : ''}] ${clip(body, 4_000)}`;
            }
            if (b.type === 'thinking') return '[思考]';
            if (b.type === 'image') return '[图片]';
            return '';
          }).join('\n');
      return `${m.role === 'user' ? '用户' : '助手'}：${clip(text, 30_000)}`;
    }).join('\n\n');
    const reply = await client.messages.create(
      {
        model,
        max_tokens: 4_000,
        system: '把下面的编程智能体工作记录压缩成一段摘要，供同一个智能体继续工作。必须保留：用户的每个要求、已批准的计划和验收标准、已修改的文件、验收结果、还没做完的事。不要编造。用中文。',
        messages: [{ role: 'user', content: flat.slice(0, 400_000) }],
      },
      { signal },
    );
    usage(reply.usage);
    const summary = reply.content.find((b) => b.type === 'text')?.text?.trim();
    if (!summary) return null;
    const first = messages[0];
    return [
      { role: 'user', content: typeof first?.content === 'string' ? first.content : JSON.stringify(first?.content) },
      { role: 'assistant', content: `（以下是较早历史的摘要，之后是最近的原文）\n\n${summary}` },
      ...tail,
    ];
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
    if (detail.kind === 'command' && this.allowedCommands.has(detail.command)) return true;
    const answer = await new Promise<ApprovalAnswer>((resolve) => {
      this.pending.set(id, resolve);
      signal.addEventListener('abort', () => resolve('reject'), { once: true });
      this.emit({ type: 'approval', id, detail });
    });
    this.pending.delete(id);
    // For a plan this means: approve it, and do not ask again for each file.
    const editsToo = answer === 'allow-edits' && (detail.kind === 'plan' || detail.kind === 'edit');
    if (editsToo) this.editsAllowed = true;
    if (answer === 'allow-run' && detail.kind === 'command') this.allowedCommands.add(detail.command);
    return answer !== 'reject';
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
    this.allowedCommands.clear();
  }
}
