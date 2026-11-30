// ---------------------------------------------------------------------------
// 分身层 · M2 常驻调度器（跑在 myhi server 进程里；daemon 只负责把 server 拉起 / 重启）
//
//   每 15 秒一跳：读 scheduled.json（用户 / CLI 随时改，下一跳生效）→ 到点的任务交给它专属的
//   「🧬 分身·<名字>」agent 会话执行。用普通 agent 会话而不是裸 `claude -p`：网关 / 场景模型、
//   密钥 env 注入与脱敏（Layer A/B）、隐私护栏（Layer C）、死循环熔断、分身全局记忆全都自动生效；
//   会话在列表里看得到，手机上点进去就能看过程、接着追问。
//
//   补跑：server 启动（含 daemon 重启 server、机器开机）后第一跳就会发现错过的那一次——
//   周期任务只补最近一次（关机一周不会连跑 N 次周报），迟到超过 maxLateHours 跳过；一次性任务到了没跑就补。
//   幂等：scheduledFor 先写进 state 再开跑，跑到一半 server 崩了也不会重复触发同一次。
// ---------------------------------------------------------------------------

import { join } from 'path';
import { existsSync, readdirSync, rmSync, mkdirSync, writeFileSync, appendFileSync, readFileSync } from 'fs';
import { sendVia, fitBytes, loadChannels, publicChannels } from './twin-channels.js';
import { loadConnectors } from './twin-connectors.js';
import {
  twinExists, loadTwinConfig, twinOwnerName, isTwinOwner, loadTasks, loadSchedState, saveSchedState, dueCheck, nextRunAt, schedPaths, readRuns,
} from './twin.js';

const TICK_MS = 15_000;
const SUMMARY_MAX = 2000;
const BG_IDLE_GRACE_MS = 10 * 60_000;   // 有后台任务没回报时，空闲多久才放弃等待

export class TwinScheduler {
  /**
   * @param {object} deps
   * @param {import('./sessions.js').SessionManager} deps.manager
   * @param {() => void} deps.broadcastSessions
   * @param {(ev: object) => void} [deps.onRun]  一次运行结束（含推送结果）后的回调
   */
  constructor({ manager, broadcastSessions, onRun, webNotice, gateAsk } = {}) {
    this.gateAsk = gateAsk || null;   // 发给他人的推送先过审批闸门（server 注入）
    this.deps = { webNotice };   // myhi-web 通道：server 注入（往会话里落通知）
    this.manager = manager;
    this.broadcastSessions = broadcastSessions || (() => {});
    this.onRun = onRun || (() => {});
    this._timer = null;
    this._running = new Map();   // taskId → { startedAt, sessionId }
    this.lastErrors = [];
  }

  start() {
    if (this._timer) return;
    // 上次 server 退出（升级 / 重启 / 崩溃）时正在跑的任务：进程已经没了，状态别一直挂着「运行中」
    try {
      if (twinExists()) {
        const state = loadSchedState();
        let dirty = false;
        for (const [id, st] of Object.entries(state)) {
          if (st?.lastStatus !== 'running') continue;
          st.lastStatus = 'error'; st.lastNote = 'myhi 服务重启，这次运行被中断（结果看分身会话；需要的话手动立即运行）';
          this._log({ task: id, scheduledFor: st.lastFiredFor, status: 'error', note: st.lastNote });
          dirty = true;
        }
        if (dirty) saveSchedState(state);
      }
    } catch (e) { console.warn('[twin] 清理中断任务状态失败:', e.message); }
    // 第一跳稍等：server 刚起来，会话还在恢复
    setTimeout(() => this.tick(), 5_000).unref?.();
    this._timer = setInterval(() => this.tick(), TICK_MS);
    this._timer.unref?.();
    // CLI 的「立即运行 / 测试推送」请求：3 秒看一眼目录，不用等 15 秒的大跳
    this._reqTimer = setInterval(() => {
      const { reqDir, pushDir } = schedPaths();
      try { if (existsSync(reqDir) && readdirSync(reqDir).length) this.tick(); } catch {}
      if (!this._pushBusy) { this._pushBusy = true; this._servePushRequests().catch(() => {}).finally(() => { this._pushBusy = false; }); }
    }, 3000);
    this._reqTimer.unref?.();
  }
  stop() { clearInterval(this._timer); clearInterval(this._reqTimer); this._timer = null; }

  _enabled() {
    if (!twinExists()) return false;
    const c = loadTwinConfig();
    return !!c && c.enabled !== false && c.schedule?.enabled !== false;
  }

  tick(now = new Date()) {
    if (!this._enabled()) return;
    let tasks, errors;
    try { ({ tasks, errors } = loadTasks()); } catch (e) { console.warn('[twin] 读 scheduled.json 失败:', e.message); return; }
    if (errors.join('|') !== this.lastErrors.join('|') && errors.length) console.warn('[twin] scheduled.json 有问题：\n  ' + errors.join('\n  '));
    this.lastErrors = errors;

    const state = loadSchedState();
    let dirty = false;
    const manual = this._takeRunRequests();
    for (const t of tasks) {
      const st = state[t.id] || (state[t.id] = {});
      // created：CLI 添加时写的 createdAt（server 关着时加的任务，开机后照样能补跑那次）；手写的没有就取第一次看到的时间
      if (!st.created) { st.created = t.createdAt && new Date(t.createdAt) < now ? t.createdAt : now.toISOString(); dirty = true; }
      if (manual.has(t.id)) {
        manual.delete(t.id);
        if (this._running.has(t.id)) { console.log(`[twin] 「${t.name}」正在跑，忽略这次立即运行`); continue; }
        this._fire(t, st, { scheduledFor: now, late: 0, manual: true });
        dirty = true;
        continue;
      }
      if (!t.enabled || this._running.has(t.id)) continue;
      const d = dueCheck(t, st, now);
      if (d.skip) {
        st.lastFiredFor = d.scheduledFor.toISOString();
        st.lastStatus = 'skipped';
        st.lastNote = `错过了 ${fmt(d.scheduledFor)} 那次，迟到 ${Math.round(d.late / 3600_000)} 小时超过补跑上限，跳过`;
        console.log(`[twin] 「${t.name}」${st.lastNote}`);
        this._log({ task: t.id, name: t.name, scheduledFor: st.lastFiredFor, status: 'skipped', note: st.lastNote });
        dirty = true;
      } else if (d.due) {
        this._fire(t, st, d);
        dirty = true;
      }
    }
    for (const id of manual) console.log(`[twin] 立即运行：没有 id 为 ${id} 的任务（或任务配置有误）`);
    if (dirty) saveSchedState(state);
  }

  _takeRunRequests() {
    const { reqDir } = schedPaths();
    const ids = new Set();
    if (!existsSync(reqDir)) return ids;
    for (const f of readdirSync(reqDir)) {
      ids.add(f);
      try { rmSync(join(reqDir, f), { force: true }); } catch {}
    }
    return ids;
  }

  /** 找到 / 建出这个任务专属的会话 */
  _session(t, st) {
    let s = st.sessionId && this.manager.get(st.sessionId);
    if (s && s.mode === 'agent') {
      if (s.cwd !== t.cwd) s = null;   // 改了 cwd：旧会话的上下文属于旧目录，换个新会话
      else if (!isTwinOwner(s.owner)) s = null;   // 会话被转给了别人（或账号变了）：分身产出不能落进别人的会话
    } else s = null;
    if (!s) {
      mkdirSync(t.cwd, { recursive: true });
      s = this.manager.createAgent({ title: `🧬 分身·${t.name}`, cwd: t.cwd, tags: ['分身'], owner: twinOwnerName(), permissionMode: 'bypassPermissions', modelId: t.model || undefined });
      st.sessionId = s.id;
      this.broadcastSessions();
    }
    return s;
  }

  _fire(t, st, { scheduledFor, late, manual = false }) {
    // 先记下「这一次已触发」再开跑：中途崩了也不会被下一跳重复触发
    st.lastFiredFor = scheduledFor.toISOString();
    let sess;
    try { sess = this._session(t, st); } catch (e) {
      st.lastStatus = 'error'; st.lastNote = '建会话失败：' + e.message;
      this._log({ task: t.id, name: t.name, scheduledFor: st.lastFiredFor, status: 'error', note: st.lastNote });
      return;
    }
    if (sess.isBusy) {
      // 用户正在这个会话里追问：不抢，记一笔（周期任务下次照常；想补就手动立即运行）
      st.lastStatus = 'skipped'; st.lastNote = '分身会话正忙（有人在用），这次没跑';
      console.log(`[twin] 「${t.name}」${st.lastNote}`);
      this._log({ task: t.id, name: t.name, scheduledFor: st.lastFiredFor, status: 'skipped', note: st.lastNote });
      return;
    }
    if (t.fresh) sess.reset();
    if (t.model && sess.modelId !== t.model) sess.modelId = t.model;

    st.lastRunAt = new Date().toISOString();
    st.lastStatus = 'running'; st.lastNote = '';
    const kind = manual ? '手动立即运行' : late > 2 * 60_000 ? `补跑（原定 ${fmt(scheduledFor)}，迟了 ${humanDur(late)}）` : `定时触发（${fmt(scheduledFor)}）`;
    console.log(`[twin] 开跑「${t.name}」· ${kind}`);
    const prompt =
      `【分身定时任务「${t.name}」· ${kind}】这是无人值守的自动执行，没人在看：不要提问、不要等确认，按最佳判断做完；` +
      `做不了的地方写清原因。最后用一段简洁的中文总结产出（会作为本次运行结果存档 / 推送）。\n\n${t.prompt}`;
    this._run(t, sess, prompt, { scheduledFor, kind });
  }

  _run(t, sess, prompt, { scheduledFor, kind }) {
    const startedAt = Date.now();
    const histStart = sess._history?.length || 0;
    this._running.set(t.id, { startedAt, sessionId: sess.id });
    let result = null, finished = false, timer = null, idleTimer = null;
    // 后台任务：claude 不让前台长等（sleep / 长构建会被转到后台），它会先结束这一轮，后台跑完收到
    // <task-notification> 再自己开一轮接着干。所以「一轮结束」≠「任务做完」：本次运行发起的后台
    // Bash / Monitor / 后台子代理还没回报时，空闲了也接着等（总时长仍受 timeoutMin 约束）
    const bgPending = new Set();
    const onMsg = (m) => {
      if (m?.type === 'result') result = m;
      if (m?.type === 'assistant' && Array.isArray(m.message?.content)) {
        for (const b of m.message.content) {
          if (b?.type === 'tool_use' && (b.name === 'Monitor' || b.input?.run_in_background === true)) bgPending.add(b.id);
        }
      }
    };
    // 后台任务完成通知走原始消息（myhi 会把它当 --replay 回显吞掉，agent:message 里看不到）：
    // 实测（CLI 2.x）是 system/task_notification {tool_use_id, status:'completed'}；老版本是用户消息「<task-notification>…<tool-use-id>…」，两种都认
    const onRaw = (m) => {
      if (!bgPending.size) return;
      const sysDone = m?.type === 'system' && /task/i.test(m.subtype || '') && m.tool_use_id && !/start|running/i.test(String(m.status || m.subtype));
      if (sysDone) { bgPending.delete(m.tool_use_id); return; }
      if (m?.type !== 'user') return;
      const str = JSON.stringify(m.message?.content ?? '');
      if (!str.includes('<task-notification>')) return;
      for (const id of bgPending) if (str.includes('<tool-use-id>' + id)) bgPending.delete(id);
    };
    const onBusy = (busy) => {
      clearTimeout(idleTimer);
      if (busy) return;
      // 还有后台任务没回报：多等一会儿（它回报后 claude 会自己开新一轮 → busy 又变 true，取消这个计时）
      const wait = bgPending.size ? BG_IDLE_GRACE_MS : 300;
      idleTimer = setTimeout(() => {
        if (sess.isBusy) return;
        finish(null, bgPending.size ? `还有 ${bgPending.size} 个后台任务 ${Math.round(BG_IDLE_GRACE_MS / 60_000)} 分钟没回报，按现有结果收尾` : '');
      }, wait);
      idleTimer.unref?.();
    };
    const finish = (forced = null, warn = '') => {
      if (finished) return;
      finished = true;
      clearTimeout(timer); clearTimeout(idleTimer);
      sess.off('agent:message', onMsg);
      sess.off('agent:busy', onBusy);
      sess.off('agent:raw', onRaw);
      this._running.delete(t.id);
      const text = lastAssistantText(sess._history || [], histStart);
      const status = forced ? 'error' : result?.is_error ? 'error' : text ? 'ok' : 'error';
      const note = forced || (result?.is_error ? (result.result || 'AI 返回错误').toString().slice(0, 300) : text ? warn : '没有拿到 AI 的文字回复');
      const ev = {
        task: t.id, name: t.name, scheduledFor: scheduledFor.toISOString(), kind, status, note,
        startedAt: new Date(startedAt).toISOString(), durationSec: Math.round((Date.now() - startedAt) / 1000),
        costUSD: result?.total_cost_usd ?? null, sessionId: sess.id,
        summary: text.slice(0, SUMMARY_MAX), file: text ? this._saveOutput(t, startedAt, text) : null,
      };
      console.log(`[twin] 「${t.name}」${status === 'ok' ? '完成' : '失败'}（${ev.durationSec}s）${note ? '：' + note : ''}`);
      // myhi-web：落进分身会话（进历史 + 首页卡片亮「新完成」），所有任务都有
      const notice = `🧬 分身任务「${t.name}」${status === 'ok' ? '已完成' : '失败：' + note}${ev.file ? `，产出已存档 ${ev.file}` : ''}`;
      if (typeof sess.notice === 'function') sess.notice(notice); else sess.emit('agent:message', { type: 'system', subtype: 'info', message: notice });
      this.broadcastSessions();
      this._pushRun(t, ev, text).catch((e) => [{ channel: '?', ok: false, error: e.message }]).then((push) => {
        if (push.length) ev.push = push;
        const state = loadSchedState();
        const st = state[t.id] || (state[t.id] = {});
        const pushFail = push.filter((p) => !p.ok);
        Object.assign(st, {
          lastStatus: status, lastDurationSec: ev.durationSec, lastFile: ev.file, sessionId: sess.id,
          lastNote: [note, pushFail.length ? '推送失败：' + pushFail.map((p) => `${p.channel}（${p.error}）`).join('；') : ''].filter(Boolean).join('；'),
          lastPush: push.length ? push.map((p) => `${p.channel}:${p.ok ? 'ok' : 'fail'}`).join(' ') : undefined,
        });
        saveSchedState(state);
        this._log(ev);
        try { this.onRun(ev); } catch (e) { console.warn('[twin] onRun 回调出错:', e.message); }
      });
    };
    sess.on('agent:message', onMsg);
    sess.on('agent:busy', onBusy);
    sess.on('agent:raw', onRaw);
    timer = setTimeout(() => {
      try { sess.interrupt(); } catch {}
      finish(`超时（${t.timeoutMin} 分钟）已中断`);
    }, t.timeoutMin * 60_000);
    timer.unref?.();
    Promise.resolve()
      .then(() => sess.query(prompt, { display: `🧬 ${kind}：${t.prompt}`.slice(0, 500), actor: { name: '分身调度', via: 'twin' } }))
      .catch((e) => finish('启动失败：' + (e?.message || e)))
      // query 没真正跑起来就返回了（目录不可用 / AI 启动失败 / 撞上正忙）：没有 result 就算失败；有 result 交给 onBusy 收尾
      .then(() => { setTimeout(() => { if (!finished && !result && !sess.isBusy) finish('没有开始执行（会话目录不可用或 AI 启动失败，详见会话里的提示）'); }, 500); });
  }

  /** 按任务的 push / pushOn 把结果推出去。审批闸门（M4）上线前只推「发给机主本人」（self）的通道 */
  async _pushRun(t, ev, text) {
    if (!t.push.length) return [];
    if (t.pushOn === 'ok' && ev.status !== 'ok') return [];
    if (t.pushOn === 'error' && ev.status === 'ok') return [];
    const chans = loadChannels();
    const when = new Date(ev.startedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const head = `### 🧬 ${t.name}${ev.status === 'ok' ? '' : ' · 失败'}\n> ${when} · ${ev.kind}\n\n`;
    const bodyText = ev.status === 'ok' ? text : (ev.note || '失败') + (text ? '\n\n' + text : '');
    const out = [];
    for (const name of t.push) {
      const ch = chans[name];
      if (!ch) { out.push({ channel: name, ok: false, error: '没有这个通道' }); continue; }
      const md = fitBytes(head + bodyText, ch.maxBytes, `\n\n…（内容过长已截断，全文见 myhi「🧬 分身·${t.name}」）`);
      if (!ch.self) {
        // 收件人不是机主本人：外发必须过审批闸门（R2），批准了才发；驳回 / 超时就不发
        if (!this.gateAsk) { out.push({ channel: name, ok: false, error: '收件人不是机主本人，审批闸门不可用，没有发' }); continue; }
        const g = await this.gateAsk(ev.sessionId, { tool: 'push:' + name, rule: `推送给他人（通道 ${name}）`, summary: md.slice(0, 1500), kind: 'push' });
        if (!g.approve) { out.push({ channel: name, ok: false, error: `审批未通过（${g.by}${g.reason ? '：' + g.reason : ''}）` }); continue; }
      }
      const r = await sendVia(name, { markdown: md, title: t.name, sessionId: ev.sessionId }, this.deps);
      console.log(`[twin] 推送「${t.name}」→ ${name}：${r.ok ? 'ok' : '失败 ' + r.error}`);
      out.push({ channel: name, ok: !!r.ok, errcode: r.errcode ?? null, error: r.ok ? undefined : r.error });
    }
    return out;
  }

  /** CLI 测试推送：.push/<id>.req.json → 发 → .push/<id>.res.json */
  async _servePushRequests() {
    const { pushDir } = schedPaths();
    if (!existsSync(pushDir)) return;
    for (const f of readdirSync(pushDir)) {
      if (!f.endsWith('.req.json')) {
        // 结果文件 CLI 读完会删；没人取的（CLI 早退了）放 10 分钟后清掉
        if (f.endsWith('.res.json')) { try { const p = join(pushDir, f); if (Date.now() - Number(readFileSync(p, 'utf8').match(/"at":(\d+)/)?.[1] || 0) > 600_000) rmSync(p, { force: true }); } catch {} }
        continue;
      }
      const p = join(pushDir, f);
      let req = null;
      try { req = JSON.parse(readFileSync(p, 'utf8')); } catch {}
      try { rmSync(p, { force: true }); } catch {}
      if (!req) continue;
      const r = await this.testPush(req.channel, req.text);
      try { writeFileSync(join(pushDir, f.replace('.req.json', '.res.json')), JSON.stringify({ ...r, at: Date.now() }), { mode: 0o600 }); } catch {}
    }
  }

  /** 发给机主本人的提醒（审批提醒等）：只走 self 通道，不再过闸门 */
  async notifySelf(channel, markdown) {
    const ch = loadChannels()[channel];
    if (!ch) return { ok: false, error: '没有这个通道' };
    if (!ch.self) return { ok: false, error: '不是发给本人的通道（self），提醒不发' };
    return sendVia(channel, { markdown: fitBytes(markdown, ch.maxBytes) }, this.deps);
  }

  /** 测试推送（UI / CLI）：机主亲手触发，不受 self 限制 */
  async testPush(channel, text) {
    const md = String(text || '').trim() || `### 🧬 myhi 分身 · 推送测试\n> ${new Date().toLocaleString('zh-CN')}\n\n收到这条说明通道 **${channel}** 配置正确。`;
    const r = await sendVia(String(channel || ''), { markdown: md, title: '推送测试' }, this.deps);
    console.log(`[twin] 测试推送 → ${channel}：${r.ok ? 'ok' : '失败 ' + r.error}`);
    return r;
  }

  _saveOutput(t, startedAt, text) {
    try {
      const dir = join(schedPaths().runDir, t.id);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const f = join(dir, new Date(startedAt).toISOString().replace(/[:.]/g, '-') + '.md');
      writeFileSync(f, `# ${t.name}\n\n> ${new Date(startedAt).toLocaleString('zh-CN')}\n\n${text}\n`, { mode: 0o600 });
      return f;
    } catch (e) { console.warn('[twin] 存档产出失败:', e.message); return null; }
  }

  _log(ev) {
    try {
      mkdirSync(join(schedPaths().runs, '..'), { recursive: true });
      appendFileSync(schedPaths().runs, JSON.stringify({ ts: new Date().toISOString(), ...ev }) + '\n', { mode: 0o600 });
    } catch (e) { console.warn('[twin] 写运行日志失败:', e.message); }
  }

  /** 给 API / UI：任务 + 状态 + 下次时间 + 最近运行 */
  overview() {
    if (!twinExists()) return { exists: false, tasks: [], runs: [], errors: [] };
    const { tasks, errors } = loadTasks();
    const state = loadSchedState();
    const now = new Date();
    return {
      exists: true, enabled: this._enabled(), errors, channels: publicChannels(),
      connectors: (() => { try { const { connectors, shadowed } = loadConnectors(); return connectors.map((c) => ({ name: c.name, title: c.title || '', type: c.type, source: c.source, error: c.error || null, adhoc: !!c.adhoc,
        queries: Object.entries((c.type === 'http' ? c.endpoints : c.queries) || {}).map(([k, v]) => ({ name: k, desc: v?.desc || '' })) })).concat(shadowed.map((x) => ({ name: x.name, source: x.source, error: `被${x.by}的同名连接器盖住了`, queries: [] }))); } catch { return []; } })(),
      tasks: tasks.map((t) => {
        const st = state[t.id] || {};
        const n = nextRunAt(t, st, now);
        return { ...t, state: { ...st, running: this._running.has(t.id) }, nextRunAt: n ? n.toISOString() : null };
      }),
      runs: readRuns(30),
    };
  }
}

function lastAssistantText(history, from) {
  // 本次运行里 AI 最后一条（主线程，不含子代理）文字回复
  for (let i = history.length - 1; i >= from; i--) {
    const m = history[i];
    if (m?.type !== 'assistant' || m.parent_tool_use_id) continue;
    const t = (m.message?.content || []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim();
    if (t) return t;
  }
  return '';
}
const pad = (n) => String(n).padStart(2, '0');
function fmt(d) { return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`; }
function humanDur(ms) { const h = ms / 3600_000; return h >= 1 ? `${Math.round(h)} 小时` : `${Math.max(1, Math.round(ms / 60_000))} 分钟`; }
