// ---------------------------------------------------------------------------
// 分身层 · 角色模板（开启分身的引导：选角色 → 回答几个问题 → 勾选推荐任务）
//
//   内置通用角色（开源，不含任何公司内容）+ 资产仓库 ~/.myhi/twin/assets/templates/*.json（公司专用，同结构）。
//   模板结构：
//     { id, name, icon, desc,
//       questions: [{ key, title, desc(进索引的一句话，缺省取回答首句), type(记忆类型), placeholder }],
//       tasks: [{ id, name, cron, prompt, desc, on(默认勾选) }] }
//   推荐任务只依赖「全局记忆 + 台账」就能跑，不要求连接器；有连接器时 AI 会从系统提示里看到并自己用。
// ---------------------------------------------------------------------------

import { join } from 'path';
import { readdirSync, readFileSync } from 'fs';
import { twinDir } from './twin.js';

// 所有推荐任务共用的约束（拼在每个任务 prompt 末尾）
const RULES = '数据只用全局记忆、台账（全局记忆里标题带「台账」的条目和分身目录下的 ledger/）以及已配置的只读连接器；没有的数据不要编造，列成「需要补充的信息」。只读：不改文件、不对外发消息（结果由 myhi 存档 / 推送）。';
const P = (s) => s + RULES;

export const BUILTIN_TEMPLATES = [
  {
    id: 'gm', name: '总经理', icon: '🏢', desc: '经营目标、团队、关键指标；每周重点与风险、每天待跟进',
    questions: [
      { key: 'company', title: '公司与业务概况', type: 'project', placeholder: '公司做什么、主要产品 / 客户、规模、所处阶段' },
      { key: 'goals', title: '本季度重点目标', type: 'project', placeholder: '3～5 个目标，最好带数字和截止时间' },
      { key: 'team', title: '核心团队与分工', type: 'project', placeholder: '谁负责什么、向谁汇报' },
      { key: 'ledger', title: '经营跟进台账', type: 'project', placeholder: '正在跟进的事项：事项 / 负责人 / 截止日期 / 当前状态，一行一项' },
      { key: 'prefs', title: '汇报偏好', type: 'feedback', placeholder: '比如：结论先行、必须有数字、一页以内、风险单独列' },
    ],
    tasks: [
      { id: 'gm-weekly-focus', name: '本周重点与风险', cron: '30 8 * * 1', on: true, desc: '每周一早上：本周必须推进的事、逾期 / 临期事项、需要你拍板的决定',
        prompt: P('对照季度目标和经营跟进台账，列出：① 本周必须推进的 3～5 件事（为什么、找谁）；② 已逾期和 7 天内到期的事项；③ 需要我拍板的决定。按汇报偏好写，一页以内。') },
      { id: 'gm-daily-followup', name: '今日待跟进整理', cron: '0 18 * * 1-5', on: true, desc: '工作日傍晚：明天要跟进的人和事',
        prompt: P('检查经营跟进台账里今天到期或已逾期的事项，生成「明天待跟进清单」（找谁、什么事、截止时间），并提醒哪些台账项超过 7 天没更新状态。') },
      { id: 'gm-monthly-review', name: '上月复盘提纲', cron: '0 9 1 * *', on: false, desc: '每月 1 日：上月目标完成情况与复盘提纲',
        prompt: P('对照季度目标和台账，起草上月复盘提纲：目标进度、做得好的、问题与原因、下月调整建议。') },
    ],
  },
  {
    id: 'cto', name: 'CTO / 技术负责人', icon: '🛠', desc: '系统与仓库、研发团队、技术问题台账；代码动态晨报、周简报',
    questions: [
      { key: 'systems', title: '系统与代码仓库清单', type: 'reference', placeholder: '主要系统、本机仓库路径、部署环境（不要写密码 / token）' },
      { key: 'team', title: '研发团队与负责人', type: 'project', placeholder: '谁负责哪个系统 / 模块' },
      { key: 'ledger', title: '技术管理跟进台账', type: 'project', placeholder: '在跟进的技术 / 管理问题：问题 / 负责人 / 截止 / 状态，一行一项' },
      { key: 'focus', title: '研发管理关注点', type: 'feedback', placeholder: '比如：交付节奏、线上故障、代码评审、红线（禁止直接改生产库）' },
    ],
    tasks: [
      { id: 'cto-daily-repos', name: '代码动态晨报', cron: '0 9 * * 1-5', on: true, desc: '工作日早上：各仓库过去 24 小时的提交、长期没合并的分支',
        prompt: P('按「系统与代码仓库清单」里的本机仓库路径，用 git 汇总每个仓库过去 24 小时的提交（作者、条数、要点）和超过 7 天没合并的分支。可以 git fetch，不要 pull / push / 切分支 / 改任何文件；路径不存在的列出来。') },
      { id: 'cto-weekly-brief', name: '技术管理周简报', cron: '3 9 * * 1', on: true, desc: '每周一：上周代码动态、台账问题进展、风险与待决策事项',
        prompt: P('写技术管理周简报：上周各仓库代码动态概览、技术管理跟进台账每项的进展、风险与需要我决策的事项。有只读连接器时可用它补充数据。') },
      { id: 'cto-ledger-check', name: '台账周检', cron: '0 17 * * 5', on: false, desc: '每周五：超过 7 天没更新的台账项',
        prompt: P('检查技术管理跟进台账，列出超过 7 天没更新状态、或已过截止日期的事项，并给出下周建议的处理顺序。') },
    ],
  },
  {
    id: 'sales', name: '销售', icon: '🤝', desc: '客户与商机台账、产品报价、目标；每天该跟进的客户、周报草稿',
    questions: [
      { key: 'products', title: '产品与报价要点', type: 'reference', placeholder: '卖什么、价格区间、卖点、常见异议怎么回' },
      { key: 'ledger', title: '客户与商机台账', type: 'project', placeholder: '客户 / 商机 / 阶段 / 下一步 / 下次联系日期，一行一项' },
      { key: 'goals', title: '本月 / 本季度目标', type: 'project', placeholder: '签约额、回款、新客户数等' },
      { key: 'style', title: '沟通风格与禁忌', type: 'feedback', placeholder: '比如：称呼习惯、不能承诺的事项、价格底线（别写机密）' },
    ],
    tasks: [
      { id: 'sales-daily-followup', name: '今日跟进清单', cron: '30 8 * * 1-5', on: true, desc: '工作日早上：今天该联系的客户、沉默太久的商机、沟通要点',
        prompt: P('读客户与商机台账，列出：① 今天该联系的客户（下次联系日期 ≤ 今天），每个给一句沟通要点；② 超过 7 天没有进展的商机；③ 离本月目标还差多少。只起草，不外发。') },
      { id: 'sales-weekly-report', name: '销售周报草稿', cron: '0 17 * * 5', on: true, desc: '每周五：新增 / 推进 / 成交 / 丢单、下周计划',
        prompt: P('根据客户与商机台账起草本周销售周报：新增商机、推进情况、成交与丢单（原因）、离目标的差距、下周计划。') },
    ],
  },
  {
    id: 'pm', name: '项目经理', icon: '📋', desc: '项目里程碑、干系人、风险清单；每天逾期与风险检查、项目周报',
    questions: [
      { key: 'projects', title: '项目与里程碑', type: 'project', placeholder: '项目名称、关键里程碑和日期、当前阶段' },
      { key: 'stakeholders', title: '干系人与沟通方式', type: 'reference', placeholder: '客户方 / 内部负责人、各自关心什么、怎么联系' },
      { key: 'ledger', title: '项目风险与问题台账', type: 'project', placeholder: '风险 / 问题 / 负责人 / 截止 / 状态，一行一项' },
      { key: 'report', title: '汇报格式要求', type: 'feedback', placeholder: '周报给谁看、固定格式、红黄绿灯规则' },
    ],
    tasks: [
      { id: 'pm-daily-risk', name: '逾期与风险检查', cron: '0 9 * * 1-5', on: true, desc: '工作日早上：已逾期、7 天内到期、需要升级的风险',
        prompt: P('对照项目里程碑和项目风险与问题台账，列出：已逾期的、7 天内到期的、需要向上升级的风险（为什么）。') },
      { id: 'pm-weekly-report', name: '项目周报草稿', cron: '0 16 * * 5', on: true, desc: '每周五：进度、风险、下周计划（按你的汇报格式）',
        prompt: P('按汇报格式要求起草项目周报：本周进度（对照里程碑）、风险与问题（红黄绿灯）、需要协调的事、下周计划。') },
    ],
  },
];

/** 内置 + 资产仓库 templates/*.json（同 id 时资产仓库的覆盖内置，方便公司定制） */
export function listTemplates() {
  const map = new Map(BUILTIN_TEMPLATES.map((t) => [t.id, { ...t, source: '内置' }]));
  const dir = join(twinDir(), 'assets', 'templates');
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch {}
  for (const f of files) {
    try {
      const t = JSON.parse(readFileSync(join(dir, f), 'utf8').replace(/^﻿/, ''));
      if (!t?.id || !/^[a-z0-9_-]{1,32}$/i.test(t.id) || !t.name) continue;
      t.questions = (Array.isArray(t.questions) ? t.questions : []).filter((q) => q?.key && q?.title);
      t.tasks = (Array.isArray(t.tasks) ? t.tasks : []).filter((x) => x?.id && x?.name && x?.prompt && (x.cron || x.at));
      map.set(t.id, { ...t, source: '资产仓库' });
    } catch {}
  }
  return [...map.values()];
}
