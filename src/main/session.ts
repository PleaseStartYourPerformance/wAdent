import Anthropic from '@anthropic-ai/sdk';
import type { AgentEvent, ApprovalAnswer, ApprovalDetail } from '../shared/api.ts';
import { Journal } from './agent/journal.ts';
import { addUserText, runAgent, type TaskState } from './agent/loop.ts';
import { readApiKey, viewSettings } from './settings.ts';
import { runBrowserCheck } from './verify/browser.ts';
import { runChecks } from './verify/checks.ts';
import { buildReport } from './verify/report.ts';

const newTask = (): TaskState => ({ plan: null, dirty: false, passed: false, baseline: null, rounds: [], journal: new Journal() });

/** The one conversation the window shows: its history, the running task, and open approvals. */
export class Session {
  private messages: Anthropic.MessageParam[] = [];
  private seen = new Map<string, string>();
  private task = newTask();
  private request = '';
  private report: string | null = null;
  private editsAllowed = false;
  private note = '';
  private running: AbortController | null = null;
  private pending = new Map<string, (answer: ApprovalAnswer) => void>();
  private readonly emit: (event: AgentEvent) => void;

  constructor(emit: (event: AgentEvent) => void) {
    this.emit = emit;
  }

  get busy() {
    return this.running !== null;
  }

  /** Checks that the task can start, then lets it run; progress arrives as events. */
  send(text: string) {
    if (this.running) throw new Error('上一个任务还在进行');
    const { baseUrl, model, workspace } = viewSettings();
    const apiKey = readApiKey();
    if (!workspace) throw new Error('请先选择项目文件夹');
    if (!apiKey) throw new Error('请先在设置中填写 API Key');
    if (!text.trim()) throw new Error('请输入内容');

    // An unfinished plan stays in force; a finished one does not cover the next request.
    if (this.task.passed) {
      this.task.plan = null;
      this.task.passed = false;
    }
    if (!this.task.plan) this.request = text;
    this.task.dirty &&= this.task.plan !== null;
    addUserText(this.messages, this.note + text);
    this.note = '';

    const controller = new AbortController();
    this.running = controller;
    void runAgent({
      // authToken: null keeps a token in the user's environment from being sent to this server.
      client: new Anthropic({ apiKey, authToken: null, baseURL: baseUrl }),
      model,
      root: workspace,
      messages: this.messages,
      seen: this.seen,
      task: this.task,
      signal: controller.signal,
      emit: this.emit,
      approve: (id, detail) => this.approve(id, detail, controller.signal),
      verify: (plan, signal) => runChecks(workspace, plan, runBrowserCheck, signal),
    })
      .catch((e): AgentEvent => ({ type: 'done', status: 'error', message: String(e) }))
      .then((done) => {
        const { plan, rounds, baseline, journal } = this.task;
        if (plan && (baseline || rounds.length)) {
          this.report = buildReport({ request: this.request, project: workspace, plan, baseline, rounds, files: journal.files(workspace) });
        }
        this.running = null;
        this.emit(done);
      });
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
    if (answer === 'allow-edits' && detail.kind !== 'command') this.editsAllowed = true;
    return answer === 'allow' || (answer === 'allow-edits' && detail.kind !== 'command');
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
    this.report = null;
    this.note = '';
    this.editsAllowed = false;
  }
}
