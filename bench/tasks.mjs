// Everyday requests: repairs, additions to existing code, and small programs from scratch.
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ledger = readFileSync(path.join(import.meta.dirname, '../demo/记账本/index.html'), 'utf8');

const csv = `// 把 CSV 文本解析成二维数组
export function parseCsv(text) {
  return text.split('\\n').map((line) => line.split(','));
}
`;
const csvTest = `import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv } from './csv.js';

test('普通的行', () => assert.deepEqual(parseCsv('a,b\\n1,2'), [['a', 'b'], ['1', '2']]));
`;

export const tasks = [
  { id: '修复记账本', prompt: '合计金额算错了，删掉的记录刷新后又出现，帮我修好', files: { 'index.html': ledger } },
  { id: '记账本加筛选', prompt: '加一个筛选框，输入文字后只显示项目名包含它的记录，合计也只算显示出来的；清空筛选后恢复全部', files: { 'index.html': ledger } },
  { id: '待办清单', prompt: '做一个待办清单网页，能添加、勾选、删除，可以只看未完成的，刷新后数据还在', files: {} },
  { id: '计算器', prompt: '做一个计算器网页，支持加减乘除、小数和连续运算，除以零时显示“错误”，有清零键', files: {} },
  { id: '购物车', prompt: '做一个购物车网页，有三种商品，可以增减数量和删除，满 100 元减 10 元，显示应付金额，刷新后还在', files: {} },
  { id: '投票', prompt: '做一个投票网页，三个选项，每人只能投一票，投完显示每项的票数和百分比，刷新后不能再投', files: {} },
  { id: '通讯录', prompt: '做一个通讯录网页，能新增、编辑、删除和搜索联系人，手机号必须是 11 位数字，同一个号码不能重复添加，刷新后还在', files: {} },
  { id: '成绩统计', prompt: '做一个成绩统计网页，逐个输入成绩，显示平均分（保留一位小数）、最高分和最低分，0 到 100 以外的输入要拒绝，能删除某个成绩', files: {} },
  { id: '修复CSV解析', prompt: 'parseCsv 遇到引号里的逗号会切错，引号里的两个双引号应该变成一个，也要支持 Windows 换行，帮我修好', files: { 'csv.js': csv, 'csv.test.js': csvTest, 'package.json': '{ "type": "module" }\n' } },
  { id: '抽签', prompt: '做一个抽签网页，每行输入一个名字，点按钮抽出一个，抽过的不再重复抽到，全部抽完后提示并可以重新开始', files: {} },
  { id: '记账本删记录', prompt: '给记账本加一个删除按钮，每条记录旁边有“删除”，点了就删掉，合计跟着变，刷新后不再出现', files: { 'index.html': ledger } },
  { id: '长页面清单', prompt: '做一个商品列表网页，一次显示 50 件商品，底部有“加载更多”按钮，每次再显示 20 件，全部显示完后按钮变灰提示没有更多了', files: {} },
  { id: '多步向导', prompt: '做一个三步问卷网页：第一步填名字，第二步选爱好（可多选），第三步确认并显示结果；可以点“上一步”返回修改，最后提交后显示感谢语', files: {} },
];
