import type Anthropic from '@anthropic-ai/sdk';
import { STEP_ACTIONS, type Check, type Plan, type Step } from '../../shared/plan.ts';
import { ToolError } from './workspace.ts';

export const PRESS_KEYS = ['Enter', 'Escape', 'Tab', 'Backspace', 'Delete', 'Space', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'];

const text = (description: string) => ({ type: 'string', description });

export const checkSchema = {
  type: 'object',
  required: ['type', 'name'],
  properties: {
    type: { type: 'string', enum: ['command', 'browser'] },
    name: text('用用户看得懂的话描述，如“能添加待办”'),
    command: text('type=command 时必填：PowerShell 命令，退出码 0 为通过，必须能自己结束'),
    page: text('type=browser 时必填：项目内的 HTML 文件路径，如 index.html。每条标准都在全新的浏览器环境中打开'),
    serve: text('type=browser 可选：需要先启动开发服务器时填，如 "npm run dev"。程序会启动它、等 url 可访问、验收完关掉'),
    url: text('type=browser 可选：配合 serve，服务器起来后打开的完整地址，如 http://localhost:5173/。不给则打开 page 文件'),
    steps: {
      type: 'array',
      description: 'type=browser 时必填：依次执行的操作和断言，至少一个 expect_*。页面有未捕获的异常也算不通过',
      items: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: [...STEP_ACTIONS],
            description:
              'click/type/select/scroll 需要 selector（type、select 还要 value；scroll 滚动到该元素）；press 需要 value；' +
              'reload 刷新页面；wait 可给毫秒数（value 为整数）或给 selector 等它出现；' +
              'expect_text 需要 selector 和 value（包含即可）；expect_visible/expect_hidden 需要 selector；' +
              'expect_count 需要 selector 和 count（只数看得见的元素）',
          },
          selector: text('CSS 选择器。优先用稳定的 id 或 data-testid，写代码时必须照此实现'),
          contains: text('可选：只匹配包含这段文字的元素'),
          value: text(`输入内容、期望文字，或按键名（${PRESS_KEYS.join('、')}）`),
          count: { type: 'integer' },
        },
      },
    },
  },
};

export const planTool: Anthropic.Tool = {
  name: 'submit_plan',
  description:
    '提交计划和验收标准，等待用户批准。修改文件前必须先获批。批准后标准由程序保存和执行，你无法修改；' +
    '你结束回复时程序会自动验收，不通过会把错误发回给你修复。标准写错了可以重新提交，但要用户再次批准。',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['summary', 'steps', 'checks'],
    properties: {
      summary: text('一句话说明要做什么'),
      steps: { type: 'array', items: { type: 'string' }, description: '实施步骤，简短' },
      checks: {
        type: 'array',
        description: '验收标准，至少一条，覆盖用户的每项要求',
        items: checkSchema,
      },
      retire: {
        type: 'array',
        items: { type: 'string' },
        description: '可选：用户这次的要求必然会改变的守护行为的名称。只有用户明确要求改变那个行为时才能填，用户会看到并审批',
      },
    },
  },
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, what: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new ToolError(`${what} 不能为空`);
  return v;
};

function parseStep(raw: unknown, where: string): Step {
  if (!isObject(raw)) throw new ToolError(`${where} 必须是对象`);
  const action = STEP_ACTIONS.find((a) => a === raw.action);
  if (!action) throw new ToolError(`${where} 的 action 无效：${String(raw.action)}`);
  const step: Step = { action };
  // reload needs nothing; wait may name a selector or just a delay; press takes a key name.
  if (action !== 'press' && action !== 'reload' && action !== 'wait') step.selector = str(raw.selector, `${where} 的 selector`);
  else if (action === 'wait') {
    if (typeof raw.selector === 'string' && raw.selector) step.selector = raw.selector;
  }
  if (typeof raw.contains === 'string' && raw.contains) step.contains = raw.contains;
  if (action === 'type') {
    if (typeof raw.value !== 'string') throw new ToolError(`${where} 缺少 value`);
    step.value = raw.value;
  } else if (action === 'press' || action === 'select' || action === 'expect_text') {
    step.value = str(raw.value, `${where} 的 value`);
  } else if (action === 'wait') {
    // A number is milliseconds; a string is treated as a selector wait handled above.
    if (typeof raw.value === 'number' && Number.isInteger(raw.value) && raw.value > 0) step.value = String(raw.value);
    else if (typeof raw.value === 'string' && raw.value.trim()) step.value = raw.value.trim();
  }
  if (action === 'press' && !PRESS_KEYS.includes(step.value!)) {
    throw new ToolError(`${where} 不支持按键 ${step.value}，可用：${PRESS_KEYS.join('、')}`);
  }
  if (action === 'expect_count') {
    if (!Number.isInteger(raw.count) || (raw.count as number) < 0) throw new ToolError(`${where} 的 count 必须是非负整数`);
    step.count = raw.count as number;
  }
  return step;
}

export function parseCheck(c: unknown, where: string): Check {
  if (!isObject(c)) throw new ToolError(`${where}必须是对象`);
  const name = str(c.name, `${where}的 name`);
  if (c.type === 'command') return { type: 'command', name, command: str(c.command, `${where}的 command`) };
  if (c.type !== 'browser') throw new ToolError(`${where}的 type 必须是 command 或 browser`);
  const serve = typeof c.serve === 'string' && c.serve.trim() ? c.serve.trim() : undefined;
  const url = typeof c.url === 'string' && c.url.trim() ? c.url.trim() : undefined;
  if (url) {
    if (!serve) throw new ToolError(`${where}的 url 必须和 serve 一起用`);
    if (!/^https?:\/\//.test(url)) throw new ToolError(`${where}的 url 必须以 http:// 或 https:// 开头`);
  }
  const page = str(c.page, `${where}的 page`);
  if (!url && !/\.html?$/i.test(page)) throw new ToolError(`${where}的 page 必须是项目内的 HTML 文件`);
  if (!Array.isArray(c.steps)) throw new ToolError(`${where}缺少 steps`);
  const steps = c.steps.map((s: unknown, n) => parseStep(s, `${where}第 ${n + 1} 步`));
  if (!steps.some((s) => s.action.startsWith('expect_'))) throw new ToolError(`${where}没有任何 expect_* 断言，无法判断对错`);
  const check: Extract<Check, { type: 'browser' }> = { type: 'browser', name, page, steps };
  if (serve) check.serve = serve;
  if (url) check.url = url;
  return check;
}

/** Validates the model's plan and copies only the known fields, so what runs is what the user was shown. */
export function parsePlan(raw: unknown): Plan {
  if (!isObject(raw)) throw new ToolError('参数必须是对象');
  if (!Array.isArray(raw.steps) || !Array.isArray(raw.checks)) throw new ToolError('steps 和 checks 必须是数组');
  if (raw.checks.length === 0) throw new ToolError('至少需要一条验收标准');
  if (raw.checks.length > 20) throw new ToolError('验收标准最多 20 条');
  const checks = raw.checks.map((c: unknown, i) => parseCheck(c, `第 ${i + 1} 条标准`));
  const plan: Plan = { summary: str(raw.summary, 'summary'), steps: raw.steps.map((s, i) => str(s, `第 ${i + 1} 个步骤`)), checks };
  if (Array.isArray(raw.retire) && raw.retire.length) plan.retire = raw.retire.map((n, i) => str(n, `第 ${i + 1} 个 retire`));
  return plan;
}
