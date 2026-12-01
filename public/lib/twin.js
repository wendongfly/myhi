// 🧬 分身面板（首页 设置 → 工具 → 分身）：开启 / 概览 / 记忆 / 定时任务 / 推送通道 / 审批闸门 / 资产仓库
// 依赖首页的全局函数：migSheet（底部弹窗）、esc（转义）、openSession（打开会话）。接口见 src/server.js「分身层」。
(function () {
  const css = `
    .tw-tabs { display: flex; gap: 0.3rem; overflow-x: auto; margin: 0 0 0.6rem; scrollbar-width: none; }
    .tw-tab { flex-shrink: 0; border: 1px solid var(--border); background: var(--bg); color: var(--muted); border-radius: 999px; padding: 0.28rem 0.75rem; font-size: 0.78rem; cursor: pointer; }
    .tw-tab.on { background: var(--accent); border-color: var(--accent); color: #fff; }
    .tw-f label { display: block; font-size: 0.74rem; color: var(--muted); margin: 0.55rem 0 0.2rem; }
    .tw-f input[type=text], .tw-f input[type=number], .tw-f input[type=time], .tw-f input[type=datetime-local], .tw-f select, .tw-f textarea {
      width: 100%; box-sizing: border-box; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 0.45rem 0.55rem; font-size: 0.85rem; font-family: inherit; }
    .tw-f textarea { resize: vertical; min-height: 4.5rem; }
    .tw-f .tw-check { display: flex; align-items: center; gap: 0.45rem; margin-top: 0.5rem; font-size: 0.82rem; color: var(--text); }
    .tw-btn { border: none; border-radius: 8px; padding: 0.42rem 0.8rem; font-size: 0.78rem; cursor: pointer; background: var(--accent); color: #fff; flex-shrink: 0; white-space: nowrap; }
    .tw-btn.sec { background: var(--border); color: var(--text); }
    .tw-btn.ok { background: #2ea043; } .tw-btn.danger { background: #d9534f; }
    .tw-btn:disabled { opacity: 0.5; cursor: default; }
    .tw-row { display: flex; gap: 0.4rem; align-items: center; flex-wrap: wrap; margin-top: 0.35rem; }
    .tw-item { display: flex; gap: 0.5rem; align-items: flex-start; justify-content: space-between; padding: 0.45rem 0; border-top: 1px dashed var(--border); }
    .tw-item:first-of-type { border-top: none; }
    .tw-item > div:first-child { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .tw-tag { display: inline-block; font-size: 0.68rem; padding: 0 0.4rem; border-radius: 6px; background: var(--border); color: var(--muted); margin-left: 0.3rem; vertical-align: 1px; }
    .tw-msg { font-size: 0.76rem; margin-top: 0.4rem; min-height: 1em; }
    .tw-msg.err { color: #d9534f; } .tw-msg.ok { color: #2ea043; }
    .tw-roles { display: grid; grid-template-columns: 1fr 1fr; gap: 0.5rem; margin-top: 0.4rem; }
    .tw-role { border: 1.5px solid var(--border); border-radius: 12px; padding: 0.6rem; cursor: pointer; background: var(--bg); text-align: left; color: var(--text); font: inherit; }
    .tw-role.on { border-color: var(--accent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 25%, transparent); }
    .tw-role b { display: block; font-size: 0.9rem; } .tw-role small { color: var(--muted); font-size: 0.72rem; line-height: 1.45; display: block; margin-top: 0.2rem; }
    .tw-step { font-size: 0.74rem; color: var(--muted); margin-bottom: 0.3rem; }
    .tw-pre { white-space: pre-wrap; word-break: break-all; font-size: 0.74rem; margin: 0.3rem 0; max-height: 9rem; overflow: auto; background: var(--bg); border-radius: 6px; padding: 0.4rem; }
  `;
  function injectCss() { if (document.getElementById('tw-css')) return; const s = document.createElement('style'); s.id = 'tw-css'; s.textContent = css; document.head.appendChild(s); }

  const ST = { ok: '✅ 完成', error: '❌ 失败', skipped: '⏭ 跳过', running: '⏳ 运行中' };
  const MEM_T = { user: '我是谁', feedback: '做事偏好', project: '工作 / 项目', reference: '外部资料' };
  const CH_T = { 'myhi-web': 'myhi 网页', command: '本机脚本', 'wecom-app': '企业微信应用' };
  const WD = ['日', '一', '二', '三', '四', '五', '六'];
  const TABS = [['home', '概览'], ['memory', '记忆'], ['tasks', '定时任务'], ['channels', '推送通道'], ['gates', '审批闸门'], ['assets', '资产仓库'], ['help', '❓ 说明']];

  function when(iso) {
    if (!iso) return '—';
    const d = new Date(iso), now = new Date();
    const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === now.toDateString() ? '今天 ' + hm : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;
  }
  async function api(method, url, body) {
    let r;
    try {
      r = await fetch(url, { method, cache: 'no-store', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      const d = await r.json().catch(() => ({}));
      if (!r.ok && d.ok === undefined) d.ok = false;
      if (!r.ok && !d.error) d.error = 'HTTP ' + r.status;
      return d;
    } catch (e) { return { ok: false, error: e.message }; }
  }
  const h = (s) => esc(s == null ? '' : String(s));

  // ── 定时规则 ⇄ cron ──
  const pad = (n) => String(n).padStart(2, '0');
  function schedFromCron(cron) {
    const p = String(cron || '').trim().split(/\s+/);
    if (p.length === 5) {
      const [mi, hr, dom, mon, dow] = p;
      const isN = (x) => /^\d+$/.test(x);
      const time = isN(mi) && isN(hr) ? pad(hr) + ':' + pad(mi) : null;
      if (time && dom === '*' && mon === '*' && dow === '*') return { mode: 'daily', time };
      if (time && dom === '*' && mon === '*' && dow === '1-5') return { mode: 'weekdays', time };
      if (time && dom === '*' && mon === '*' && /^[0-7]$/.test(dow)) return { mode: 'weekly', time, wd: Number(dow) % 7 };
      if (time && isN(dom) && mon === '*' && dow === '*') return { mode: 'monthly', time, day: Number(dom) };
      if (/^\*\/\d+$/.test(mi) && hr === '*' && dom === '*' && mon === '*' && dow === '*') return { mode: 'everyMin', n: Number(mi.slice(2)) };
      if (isN(mi) && /^\*\/\d+$/.test(hr) && dom === '*' && mon === '*' && dow === '*') return { mode: 'everyHour', n: Number(hr.slice(2)), min: Number(mi) };
    }
    return { mode: 'cron', cron: cron || '' };
  }
  function cronFromForm(f) {
    const [hh, mm] = String(f.time || '09:00').split(':').map(Number);
    switch (f.mode) {
      case 'daily': return `${mm} ${hh} * * *`;
      case 'weekdays': return `${mm} ${hh} * * 1-5`;
      case 'weekly': return `${mm} ${hh} * * ${f.wd}`;
      case 'monthly': return `${mm} ${hh} ${f.day} * *`;
      case 'everyMin': return `*/${f.n} * * * *`;
      case 'everyHour': return `${f.min || 0} */${f.n} * * *`;
      default: return String(f.cron || '').trim();
    }
  }
  function describeTask(t) {
    if (t.at) return '一次性 · ' + new Date(t.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const s = schedFromCron(t.cron);
    return { daily: `每天 ${s.time}`, weekdays: `工作日 ${s.time}`, weekly: `每周${WD[s.wd]} ${s.time}`, monthly: `每月 ${s.day} 日 ${s.time}`,
      everyMin: `每 ${s.n} 分钟`, everyHour: `每 ${s.n} 小时` }[s.mode] || 'cron ' + t.cron;
  }

  let D = null, box = null, body = null, tab = 'home';

  window.openTwin = async function (toTab) {
    injectCss();
    if (toTab) tab = toTab;
    box = migSheet(`<h3>🧬 分身<button data-mig-close>✕</button></h3><div class="tw-tabs" id="tw-tabs"></div><div id="twin-body"><span class="mig-dim">读取中…</span></div>`);
    body = box.querySelector('#twin-body');
    box.querySelector('#tw-tabs').onclick = (e) => { const b = e.target.closest('[data-tab]'); if (b) { tab = b.dataset.tab; render(); } };
    await reload();
  };
  async function reload() {
    D = await api('GET', '/api/twin');
    if (box?.isConnected) render();
  }
  function render() {
    body.onclick = null;   // 各分页自己挂点击处理，切页时清掉上一页的
    const tabs = box.querySelector('#tw-tabs');
    if (!D.ok) { tabs.innerHTML = ''; body.innerHTML = `<div class="mig-card mig-warn">${h(D.error || '读取失败')}</div>`; return; }
    if (!D.exists) { tabs.innerHTML = ''; return tab === 'help' ? renderHelp() : renderEnable(); }
    tabs.innerHTML = TABS.map(([k, n]) => `<button class="tw-tab ${k === tab ? 'on' : ''}" data-tab="${k}">${n}${k === 'home' && D.gates?.length ? ` 🛡${D.gates.length}` : ''}</button>`).join('');
    ({ home: renderHome, memory: renderMemory, tasks: renderTasks, channels: renderChannels, gates: renderGates, assets: renderAssets, help: renderHelp }[tab] || renderHome)();
  }
  function msg(el, text, ok) { if (!el) return; el.textContent = text || ''; el.className = 'tw-msg ' + (text ? (ok ? 'ok' : 'err') : ''); }

  // ── 引导：选角色 → 回答几个问题 → 勾选推荐任务（没开启时就是开启流程；开启后在概览里「引导设置」再走）──
  function renderEnable() { wizard(); }
  async function wizard() {
    const exists = !!D.exists;
    body.innerHTML = '<span class="mig-dim">读取中…</span>';
    const [T, M] = await Promise.all([api('GET', '/api/twin/templates'), exists ? api('GET', '/api/twin/memory') : Promise.resolve(null)]);
    if (!box.isConnected) return;
    if (!T.ok) { body.innerHTML = `<div class="mig-card mig-warn">${h(T.error)}</div>`; return; }
    const tpls = T.templates || [];
    // 已有记忆按标题预填（重新走引导时能看到上次写的）
    const prev = {};
    if (M?.ok) for (const e of M.entries) { const t = (M.index.match(new RegExp('\\[([^\\]]*)\\]\\(' + e.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\)')) || [])[1]; if (t) prev[t] = e.body; }
    const haveTasks = new Set((D.tasks || []).map((t) => t.id));
    const W = { step: 1, tpl: tpls.find((t) => t.id === T.role) || null, name: D.config?.name || '', answers: {}, tasks: new Set() };
    const pickTpl = (t) => {
      W.tpl = t; W.answers = {};
      for (const q of t?.questions || []) if (prev[q.title]) W.answers[q.key] = prev[q.title];
      W.tasks = new Set((t?.tasks || []).filter((x) => x.on && !haveTasks.has(x.id)).map((x) => x.id));
    };
    if (W.tpl) pickTpl(W.tpl);
    const steps = () => (W.tpl?.id === 'custom' ? 1 : 3);
    const draw = () => {
      if (W.step === 1) {
        body.innerHTML = `${exists ? '' : '<div class="mig-intro">分身 = 你个人的<b>跨项目记忆</b> + <b>常驻定时任务</b>（myhi 服务在跑就按时执行，不用开着会话）+ 推送 + 危险操作<b>审批</b>。只属于这台电脑的主人。<a href="#" id="wz-help">先看看使用说明 →</a></div>'}
          <div class="mig-card tw-f"><div class="tw-step">第 1 / ${steps()} 步 · 你是谁</div>
          <label>怎么称呼你</label><input type="text" id="wz-name" maxlength="40" value="${h(W.name)}" placeholder="比如：闻东">
          <label>你的角色（按角色给你推荐要记住的事和定时任务，之后都能改）</label>
          <div class="tw-roles">${tpls.map((t) => `<button class="tw-role ${W.tpl?.id === t.id ? 'on' : ''}" data-tpl="${h(t.id)}"><b>${h(t.icon || '')} ${h(t.name)}</b><small>${h(t.desc || '')}${t.source && t.source !== '内置' ? '（' + h(t.source) + '）' : ''}</small></button>`).join('')}
            <button class="tw-role ${W.tpl?.id === 'custom' ? 'on' : ''}" data-tpl="custom"><b>⚙️ 自定义</b><small>不用模板，${exists ? '保持现状' : '只开启'}，自己在各页设置</small></button></div>
          <div class="tw-row" style="margin-top:0.7rem"><button class="tw-btn" id="wz-next" ${W.tpl ? '' : 'disabled'}>${W.tpl?.id === 'custom' ? (exists ? '保存' : '开启分身') : '下一步'}</button>${exists ? '<button class="tw-btn sec" id="wz-cancel">取消</button>' : ''}</div>
          <div class="tw-msg" id="wz-m"></div></div>`;
        body.querySelectorAll('[data-tpl]').forEach((el) => el.onclick = () => {
          W.name = body.querySelector('#wz-name').value;
          pickTpl(el.dataset.tpl === 'custom' ? { id: 'custom' } : tpls.find((t) => t.id === el.dataset.tpl)); draw();
        });
        body.querySelector('#wz-next').onclick = () => { W.name = body.querySelector('#wz-name').value; if (W.tpl.id === 'custom') return finish(); W.step = 2; draw(); };
        const hl = body.querySelector('#wz-help'); if (hl) hl.onclick = (e) => { e.preventDefault(); tab = 'help'; render(); };
      } else if (W.step === 2) {
        body.innerHTML = `<div class="mig-card tw-f"><div class="tw-step">第 2 / 3 步 · ${h(W.tpl.icon || '')} ${h(W.tpl.name)}：让分身记住这些（都能跳过，以后在「记忆」里补）</div>
          ${(W.tpl.questions || []).map((q) => `<label>${h(q.title)}</label><textarea data-q="${h(q.key)}" rows="3" placeholder="${h(q.placeholder || '')}">${h(W.answers[q.key] || '')}</textarea>`).join('')}
          <div class="mig-dim" style="margin-top:0.4rem">别写密码 / token，凭证放「🔑 密钥」。</div>
          <div class="tw-row" style="margin-top:0.7rem"><button class="tw-btn sec" id="wz-back">上一步</button><button class="tw-btn" id="wz-next">下一步</button></div></div>`;
        const save = () => body.querySelectorAll('[data-q]').forEach((el) => { W.answers[el.dataset.q] = el.value; });
        body.querySelector('#wz-back').onclick = () => { save(); W.step = 1; draw(); };
        body.querySelector('#wz-next').onclick = () => { save(); W.step = 3; draw(); };
      } else {
        body.innerHTML = `<div class="mig-card tw-f"><div class="tw-step">第 3 / 3 步 · 推荐的定时任务（到点由 myhi 自动跑，结果落进「🧬 分身」会话，首页亮红点）</div>
          ${(W.tpl.tasks || []).map((t) => { const had = haveTasks.has(t.id); return `<label class="tw-check" style="align-items:flex-start"><input type="checkbox" data-t="${h(t.id)}" ${had ? 'disabled' : W.tasks.has(t.id) ? 'checked' : ''} style="margin-top:0.25rem">
            <span><b>${h(t.name)}</b> <small class="mig-dim">${h(describeTask(t))}${had ? ' · 已添加' : ''}</small><br><small class="mig-dim">${h(t.desc || '')}</small></span></label>`; }).join('') || '<div class="mig-dim">这个模板没有推荐任务</div>'}
          <div class="mig-dim" style="margin-top:0.5rem">之后可在「定时任务」里改时间和内容；想推到企业微信，到「推送通道」添加后在任务里勾选。</div>
          <div class="tw-row" style="margin-top:0.7rem"><button class="tw-btn sec" id="wz-back">上一步</button><button class="tw-btn" id="wz-done">${exists ? '保存' : '完成，开启分身'}</button></div>
          <div class="tw-msg" id="wz-m"></div></div>`;
        body.querySelectorAll('[data-t]').forEach((el) => el.onchange = () => { el.checked ? W.tasks.add(el.dataset.t) : W.tasks.delete(el.dataset.t); });
        body.querySelector('#wz-back').onclick = () => { W.step = 2; draw(); };
        body.querySelector('#wz-done').onclick = finish;
      }
      const c = body.querySelector('#wz-cancel'); if (c) c.onclick = () => { tab = 'home'; render(); };
    };
    const finish = async (ev) => {
      const btn = ev?.target || body.querySelector('#wz-next'); if (btn) btn.disabled = true;
      const r = await api('POST', '/api/twin/apply-template', { templateId: W.tpl.id, name: W.name, answers: W.answers, tasks: [...W.tasks] });
      if (!r.ok) { if (btn) btn.disabled = false; return msg(body.querySelector('#wz-m'), r.error); }
      tab = 'home'; await reload();
      const parts = [r.memory ? `记住了 ${r.memory} 件事` : '', r.added?.length ? `添加了 ${r.added.length} 个定时任务` : '', r.skipped?.length ? `${r.skipped.length} 个任务已存在，没覆盖` : ''].filter(Boolean);
      const top = body.querySelector('#tw-m'); if (top) msg(top, '✓ ' + (parts.join('，') || '已保存'), true);
    };
    draw();
  }

  // ── 概览 ──
  function renderHome() {
    const c = D.config || {};
    const gates = (D.gates || []).map(g => `<div class="mig-card" style="border-color:#d29922">
        <div class="tw-item"><div><b>🛡 ${h(g.rule)}</b> <small>${h(g.sessionTitle)}</small></div></div>
        <pre class="tw-pre">${h(g.summary)}</pre>
        <div class="mig-dim">${Math.max(0, Math.ceil((g.deadline - Date.now()) / 60000))} 分钟内不处理自动驳回</div>
        <div class="tw-row"><button class="tw-btn ok" data-gate="${h(g.id)}" data-approve="1">✅ 批准</button><button class="tw-btn danger" data-gate="${h(g.id)}" data-approve="">⛔ 驳回</button></div></div>`).join('');
    const tasks = (D.tasks || []).map(t => {
      const st = t.state || {};
      return `<div class="tw-item"><div><b>${t.enabled ? '' : '⏸ '}${h(t.name)}</b> <small>${h(describeTask(t))}</small>
        <div class="mig-dim">下次 ${when(t.nextRunAt)} · 上次 ${when(st.lastRunAt)} ${st.running ? ST.running : (ST[st.lastStatus] || '')}</div>
        ${st.lastNote ? `<div class="mig-dim mig-warn">${h(st.lastNote)}</div>` : ''}</div>
        <div class="tw-row" style="margin:0"><button class="tw-btn" data-run="${h(t.id)}" ${st.running ? 'disabled' : ''}>▶ 运行</button>${st.sessionId ? `<button class="tw-btn sec" data-open="${h(st.sessionId)}">会话</button>` : ''}</div></div>`;
    }).join('');
    const runs = (D.runs || []).slice(0, 8).map(r => `<div class="tw-item"><div>${ST[r.status] || h(r.status)} <b>${h(r.name || r.task)}</b> <small>${when(r.ts)}${r.durationSec != null ? ' · ' + r.durationSec + 's' : ''}</small>
      ${r.summary ? `<div class="mig-dim">${h(r.summary.slice(0, 160))}${r.summary.length > 160 ? '…' : ''}</div>` : r.note ? `<div class="mig-dim">${h(r.note)}</div>` : ''}
      ${(r.push || []).length ? `<div class="mig-dim">推送：${r.push.map(p => h(p.channel) + (p.ok ? ' ✓' : ' ✗')).join('　')}</div>` : ''}</div></div>`).join('');
    const roleName = c.role && c.role !== 'custom' ? (c.roleName || c.role) : '';
    body.innerHTML = gates
      + `<div class="mig-card"><div class="tw-item"><div><b>${h(c.name || '分身')}</b>${roleName ? `<span class="tw-tag">${h(roleName)}</span>` : ''}<div class="mig-dim">按角色引导：补充要记住的事、添加推荐任务</div></div><button class="tw-btn sec" id="tw-wizard">引导设置</button></div></div>`
      + `<div class="mig-card tw-f">
          <label class="tw-check"><input type="checkbox" id="tw-en" ${c.enabled ? 'checked' : ''}> 分身启用 <small class="mig-dim">（关掉后记忆不注入、定时任务不跑、闸门不管）</small></label>
          <label class="tw-check"><input type="checkbox" id="tw-inj" ${c.inject ? 'checked' : ''}> 把全局记忆告诉 AI <small class="mig-dim">（你的所有会话都知道你是谁）</small></label>
          <label>称呼</label><div class="tw-row" style="margin:0"><input type="text" id="tw-name" value="${h(c.name)}" maxlength="40" style="flex:1"><button class="tw-btn sec" id="tw-save-name">保存</button></div>
          <div class="tw-msg" id="tw-m"></div></div>`
      + `<div class="mig-card"><div class="tw-item"><div><b>定时任务</b></div><button class="tw-btn sec" data-tab="tasks">管理</button></div>${tasks || '<div class="mig-dim">还没有。到「定时任务」里添加</div>'}</div>`
      + (runs ? `<div class="mig-card"><b>最近运行</b>${runs}</div>` : '')
      + ((D.errors || []).length ? `<div class="mig-card mig-warn">任务清单里有写错的（已忽略）：<br>${D.errors.map(h).join('<br>')}</div>` : '');
    const m = body.querySelector('#tw-m');
    const saveCfg = async (patch) => { const r = await api('PUT', '/api/twin/config', patch); msg(m, r.ok ? '已保存（新开 / 重启的会话生效）' : r.error, r.ok); if (r.ok) D = await api('GET', '/api/twin'); };
    body.querySelector('#tw-en').onchange = (e) => saveCfg({ enabled: e.target.checked });
    body.querySelector('#tw-inj').onchange = (e) => saveCfg({ inject: e.target.checked });
    body.querySelector('#tw-save-name').onclick = () => saveCfg({ name: body.querySelector('#tw-name').value });
    body.querySelector('#tw-wizard').onclick = () => wizard();
    body.onclick = async (e) => {
      const t = e.target.closest('[data-tab]'); if (t && !t.classList.contains('tw-tab')) { tab = t.dataset.tab; return render(); }
      const g = e.target.closest('[data-gate]');
      if (g) {
        const approve = !!g.dataset.approve;
        if (!approve && !confirm('驳回这个操作？AI 会收到「被驳回」并停止这一步')) return;
        g.disabled = true;
        const r = await api('POST', '/api/twin/gates/' + encodeURIComponent(g.dataset.gate), { approve });
        if (!r.ok) alert(r.error || '操作失败');
        return reload();
      }
      const run = e.target.closest('[data-run]');
      if (run) {
        run.disabled = true; run.textContent = '已提交…';
        const r = await api('POST', '/api/twin/tasks/' + encodeURIComponent(run.dataset.run) + '/run');
        if (!r.ok) { run.textContent = '失败'; return alert(r.error); }
        return setTimeout(() => box.isConnected && reload(), 2500);
      }
      const o = e.target.closest('[data-open]');
      if (o) { document.getElementById('mig-ov')?.remove(); openSession(o.dataset.open); }
    };
  }

  // ── 记忆 ──
  async function renderMemory() {
    body.innerHTML = '<span class="mig-dim">读取中…</span>';
    const M = await api('GET', '/api/twin/memory');
    if (!box.isConnected || tab !== 'memory') return;
    if (!M.ok) { body.innerHTML = `<div class="mig-card mig-warn">${h(M.error)}</div>`; return; }
    const titleOf = (e) => (M.index.match(new RegExp('\\[([^\\]]*)\\]\\(' + e.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\)')) || [])[1] || e.name;
    const limit = 1500;
    const list = M.entries.map(e => `<div class="tw-item"><div><b>${h(titleOf(e))}</b><span class="tw-tag">${h(MEM_T[e.type] || e.type || '未分类')}</span>${e.inIndex ? '' : '<span class="tw-tag" style="color:#d29922">不在索引里</span>'}
        <div class="mig-dim">${h(e.description)}</div></div>
        <div class="tw-row" style="margin:0"><button class="tw-btn sec" data-edit="${h(e.file)}">编辑</button></div></div>`).join('');
    body.innerHTML = `<div class="mig-intro">你所有会话（任何项目）都会带上这份记忆的<b>索引</b>（每条一句话说明），正文 AI 需要时才读。适合放：你是谁、做事偏好、管理台账、外部系统怎么查。项目技术细节还是放项目里。</div>
      <div class="mig-card"><div class="tw-item"><div><b>全部记忆</b> <small class="mig-dim">索引 ${M.indexChars} / ${limit} 字${M.indexChars > limit ? '（超出部分 AI 看不到，精简一下说明）' : ''}</small></div><button class="tw-btn" data-new="1">＋ 新建</button></div>
      ${list || '<div class="mig-dim">还没有记忆。先写一条「我是谁」</div>'}</div><div id="tw-edit"></div>`;
    body.onclick = (e) => {
      const n = e.target.closest('[data-new]'); if (n) return memForm(null, '');
      const ed = e.target.closest('[data-edit]'); if (ed) { const en = M.entries.find(x => x.file === ed.dataset.edit); return memForm(en, titleOf(en)); }
    };
  }
  function memForm(e, title) {
    const w = body.querySelector('#tw-edit');
    w.innerHTML = `<div class="mig-card tw-f"><b>${e ? '编辑记忆' : '新建记忆'}</b>
      <label>标题</label><input type="text" id="mf-t" maxlength="80" value="${h(title)}" placeholder="比如：我的身份">
      <label>一句话说明（进索引，AI 靠它判断要不要读正文）</label><input type="text" id="mf-d" maxlength="150" value="${h(e?.description)}" placeholder="比如：2026-11 起任公司 CTO，开发 + 管理双线">
      <label>类型</label><select id="mf-y">${Object.entries(MEM_T).map(([k, v]) => `<option value="${k}" ${(e?.type || 'user') === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <label>正文</label><textarea id="mf-b" rows="8" placeholder="详细内容（可选）">${h(e?.body)}</textarea>
      <div class="tw-row"><button class="tw-btn" id="mf-save">保存</button><button class="tw-btn sec" id="mf-cancel">取消</button>${e ? '<span style="flex:1"></span><button class="tw-btn danger" id="mf-del">删除</button>' : ''}</div>
      <div class="tw-msg" id="mf-m"></div></div>`;
    w.scrollIntoView({ behavior: 'smooth', block: 'start' });
    w.querySelector('#mf-cancel').onclick = () => { w.innerHTML = ''; };
    w.querySelector('#mf-save').onclick = async (ev) => {
      ev.target.disabled = true;
      const r = await api('PUT', '/api/twin/memory', { file: e?.file, title: w.querySelector('#mf-t').value, description: w.querySelector('#mf-d').value, type: w.querySelector('#mf-y').value, body: w.querySelector('#mf-b').value });
      ev.target.disabled = false;
      if (!r.ok) return msg(w.querySelector('#mf-m'), r.error);
      renderMemory();
    };
    const del = w.querySelector('#mf-del');
    if (del) del.onclick = async () => {
      if (!confirm('删除这条记忆？')) return;
      const r = await api('DELETE', '/api/twin/memory/' + encodeURIComponent(e.file));
      if (!r.ok) return msg(w.querySelector('#mf-m'), r.error);
      renderMemory();
    };
  }

  // ── 定时任务 ──
  function renderTasks() {
    const list = (D.tasks || []).map(t => {
      const st = t.state || {};
      return `<div class="tw-item"><div><b>${t.enabled ? '' : '⏸ '}${h(t.name)}</b> <small>${h(describeTask(t))}</small>
        <div class="mig-dim">${h(t.prompt.slice(0, 80))}${t.prompt.length > 80 ? '…' : ''}</div>
        <div class="mig-dim">下次 ${when(t.nextRunAt)}${t.push?.length ? ' · 推送到 ' + t.push.map(h).join('、') : ''}${st.lastStatus ? ' · 上次 ' + (ST[st.lastStatus] || st.lastStatus) : ''}</div></div>
        <div class="tw-row" style="margin:0"><button class="tw-btn sec" data-edit="${h(t.id)}">编辑</button></div></div>`;
    }).join('');
    body.innerHTML = `<div class="mig-card"><div class="tw-item"><div><b>定时任务</b><div class="mig-dim">到点由 myhi 服务执行（不用开着会话），过程在「🧬 分身·任务名」会话里；关机错过的开机后补跑最近一次</div></div><button class="tw-btn" data-new="1">＋ 新建</button></div>
      ${list || '<div class="mig-dim">还没有定时任务</div>'}</div><div id="tw-edit"></div>`;
    body.onclick = (e) => {
      if (e.target.closest('[data-new]')) return taskForm(null);
      const ed = e.target.closest('[data-edit]'); if (ed) taskForm((D.tasks || []).find(t => t.id === ed.dataset.edit));
    };
  }
  function taskForm(t) {
    const w = body.querySelector('#tw-edit');
    const s = t?.at ? { mode: 'once' } : schedFromCron(t?.cron || '3 9 * * 1');
    const atVal = t?.at ? (() => { const d = new Date(t.at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; })() : '';
    const chans = (D.channels || []).filter(c => !c.builtin && !c.error);
    const modes = [['daily', '每天'], ['weekdays', '工作日（周一到周五）'], ['weekly', '每周'], ['monthly', '每月'], ['everyHour', '每隔几小时'], ['everyMin', '每隔几分钟'], ['once', '只跑一次'], ['cron', '自定义 cron']];
    w.innerHTML = `<div class="mig-card tw-f"><b>${t ? '编辑任务' : '新建任务'}</b>
      <label>名称</label><input type="text" id="tf-name" maxlength="60" value="${h(t?.name)}" placeholder="比如：周简报">
      <label>让 AI 做什么</label><textarea id="tf-prompt" rows="4" placeholder="比如：生成本周管理简报">${h(t?.prompt)}</textarea>
      <label>什么时候</label><select id="tf-mode">${modes.map(([k, v]) => `<option value="${k}" ${s.mode === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <div class="tw-row" id="tf-when"></div>
      <div class="mig-dim" id="tf-cron"></div>
      ${chans.length ? `<label>跑完推送到</label>${chans.map(c => `<label class="tw-check"><input type="checkbox" class="tf-push" value="${h(c.name)}" ${(t?.push || []).includes(c.name) ? 'checked' : ''}> ${h(c.name)} <small class="mig-dim">${h(CH_T[c.type] || c.type)}${c.self ? '' : ' · 发给他人（每次要你批准）'}</small></label>`).join('')}
        <select id="tf-pushon" style="margin-top:0.35rem"><option value="always" ${(t?.pushOn || 'always') === 'always' ? 'selected' : ''}>每次都推</option><option value="ok" ${t?.pushOn === 'ok' ? 'selected' : ''}>只推成功的</option><option value="error" ${t?.pushOn === 'error' ? 'selected' : ''}>只推失败的</option></select>`
        : '<div class="mig-dim" style="margin-top:0.5rem">结果会落进分身会话（首页亮「新完成」）。想推到企业微信等，先到「推送通道」添加</div>'}
      <details style="margin-top:0.5rem"><summary class="mig-dim" style="cursor:pointer">高级</summary>
        <label>任务编号（字母数字，建好后不能改）</label><input type="text" id="tf-id" value="${h(t?.id)}" ${t ? 'disabled' : ''} placeholder="不填自动生成">
        <label>工作目录（AI 在哪个目录干活，默认分身目录）</label><input type="text" id="tf-cwd" value="${h(t?.cwd)}">
        <label>模型（不填用默认）</label><input type="text" id="tf-model" value="${h(t?.model)}">
        <label>最长运行（分钟）</label><input type="number" id="tf-timeout" min="1" max="240" value="${t?.timeoutMin || 30}">
        <label class="tw-check"><input type="checkbox" id="tf-catch" ${t?.catchUp === false ? '' : 'checked'}> 关机错过了开机后补跑（迟到不超过 <input type="number" id="tf-late" min="1" max="720" value="${t?.maxLateHours || 72}" style="width:4.5rem;display:inline-block"> 小时）</label>
        <label class="tw-check"><input type="checkbox" id="tf-fresh" ${t?.fresh ? 'checked' : ''}> 每次开新对话（不带上次的上下文）</label>
        <label class="tw-check"><input type="checkbox" id="tf-en" ${t?.enabled === false ? '' : 'checked'}> 启用</label>
      </details>
      <div class="tw-row" style="margin-top:0.7rem"><button class="tw-btn" id="tf-save">保存</button><button class="tw-btn sec" id="tf-cancel">取消</button>${t ? '<span style="flex:1"></span><button class="tw-btn danger" id="tf-del">删除</button>' : ''}</div>
      <div class="tw-msg" id="tf-m"></div></div>`;
    const $ = (id) => w.querySelector('#' + id);
    const whenBox = $('tf-when');
    const drawWhen = () => {
      const m = $('tf-mode').value;
      const time = `<input type="time" id="tf-time" value="${s.time || '09:00'}" style="flex:1">`;
      whenBox.innerHTML = {
        daily: time, weekdays: time,
        weekly: `<select id="tf-wd" style="flex:1">${WD.map((d, i) => `<option value="${i}" ${(s.wd ?? 1) === i ? 'selected' : ''}>周${d}</option>`).join('')}</select>${time}`,
        monthly: `<select id="tf-day" style="flex:1">${Array.from({ length: 28 }, (_, i) => `<option value="${i + 1}" ${(s.day || 1) === i + 1 ? 'selected' : ''}>${i + 1} 日</option>`).join('')}</select>${time}`,
        everyHour: `每 <input type="number" id="tf-n" min="1" max="23" value="${s.mode === 'everyHour' ? s.n : 2}" style="width:4.5rem"> 小时（第 <input type="number" id="tf-min" min="0" max="59" value="${s.min || 0}" style="width:4rem"> 分）`,
        everyMin: `每 <input type="number" id="tf-n" min="1" max="59" value="${s.mode === 'everyMin' ? s.n : 30}" style="width:4.5rem"> 分钟`,
        once: `<input type="datetime-local" id="tf-at" value="${atVal}" style="flex:1">`,
        cron: `<input type="text" id="tf-cronx" value="${h(s.cron || t?.cron || '')}" placeholder="分 时 日 月 周，如 3 9 * * 1" style="flex:1">`,
      }[m];
      upd();
    };
    const form = () => {
      const m = $('tf-mode').value;
      const v = (id) => w.querySelector('#' + id)?.value;
      return { mode: m, time: v('tf-time'), wd: v('tf-wd'), day: v('tf-day'), n: v('tf-n'), min: v('tf-min'), cron: v('tf-cronx'), at: v('tf-at') };
    };
    const upd = () => { const f = form(); $('tf-cron').textContent = f.mode === 'once' ? '' : 'cron：' + cronFromForm(f); };
    $('tf-mode').onchange = drawWhen;
    whenBox.oninput = upd;
    drawWhen();
    $('tf-cancel').onclick = () => { w.innerHTML = ''; };
    $('tf-save').onclick = async (ev) => {
      const f = form();
      const name = $('tf-name').value.trim();
      let id = t?.id || $('tf-id').value.trim();
      if (!id) id = 't-' + Date.now().toString(36);
      const task = {
        name, prompt: $('tf-prompt').value,
        cwd: $('tf-cwd').value.trim() || undefined, model: $('tf-model').value.trim() || undefined,
        timeoutMin: Number($('tf-timeout').value) || 30, catchUp: $('tf-catch').checked, maxLateHours: Number($('tf-late').value) || 72,
        fresh: $('tf-fresh').checked, enabled: $('tf-en').checked,
        push: [...w.querySelectorAll('.tf-push:checked')].map(x => x.value), pushOn: $('tf-pushon')?.value || 'always',
      };
      if (f.mode === 'once') { if (!f.at) return msg($('tf-m'), '选一个时间'); task.at = new Date(f.at).toISOString(); }
      else task.cron = cronFromForm(f);
      ev.target.disabled = true;
      const r = await api('PUT', '/api/twin/tasks/' + encodeURIComponent(id), task);
      ev.target.disabled = false;
      if (!r.ok) return msg($('tf-m'), r.error);
      await reload();
    };
    const del = $('tf-del');
    if (del) del.onclick = async () => {
      if (!confirm(`删除任务「${t.name}」？（它的分身会话保留，不需要可以在任务列表里删）`)) return;
      const r = await api('DELETE', '/api/twin/tasks/' + encodeURIComponent(t.id));
      if (!r.ok) return msg($('tf-m'), r.error);
      await reload();
    };
    w.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ── 推送通道 ──
  function renderChannels() {
    const list = (D.channels || []).map(c => `<div class="tw-item"><div><b>${h(c.name)}</b><span class="tw-tag">${h(CH_T[c.type] || c.type || '?')}</span>${c.self ? '<span class="tw-tag">发给我</span>' : '<span class="tw-tag" style="color:#d29922">发给他人 · 需审批</span>'}
        ${c.error ? `<div class="mig-dim mig-warn">${h(c.error)}</div>` : ''}${c.builtin ? '<div class="mig-dim">内置：消息落进分身会话，首页卡片亮「新完成」</div>' : ''}<div class="tw-msg" data-res="${h(c.name)}"></div></div>
        <div class="tw-row" style="margin:0">${c.error ? '' : `<button class="tw-btn sec" data-test="${h(c.name)}">测试</button>`}${c.builtin ? '' : `<button class="tw-btn sec" data-edit="${h(c.name)}">编辑</button>`}</div></div>`).join('');
    body.innerHTML = `<div class="mig-card"><div class="tw-item"><div><b>推送通道</b><div class="mig-dim">定时任务跑完把结果推到这里；审批提醒也可以推</div></div><button class="tw-btn" data-new="1">＋ 添加</button></div>${list}</div><div id="tw-edit"></div>`;
    body.onclick = async (e) => {
      if (e.target.closest('[data-new]')) return chanForm(null);
      const ed = e.target.closest('[data-edit]'); if (ed) return chanForm(ed.dataset.edit);
      const t = e.target.closest('[data-test]');
      if (t) {
        const out = body.querySelector(`[data-res="${CSS.escape(t.dataset.test)}"]`);
        t.disabled = true; msg(out, '发送中…', true);
        const r = await api('POST', '/api/twin/channels/' + encodeURIComponent(t.dataset.test) + '/test', {});
        t.disabled = false;
        msg(out, r.ok ? (t.dataset.test === 'web' ? '✓ 已发出（看任务列表里的「🧬 分身·通知」）' : '✓ 已发出，去收件端确认一下') : '✗ ' + (r.error || '失败'), r.ok);
      }
    };
  }
  function chanForm(name) {
    const c = name ? (D.channelsRaw || {})[name] || {} : { type: 'wecom-app', self: true };
    const w = body.querySelector('#tw-edit');
    const secrets = D.secretNames || [];
    const secSel = `<select id="cf-secret"><option value="">（选一个密钥名）</option>${secrets.map(n => `<option ${c.secret === n ? 'selected' : ''}>${h(n)}</option>`).join('')}</select>
      <div class="mig-dim">企业微信应用的 Secret 先在任意会话页「🔑 密钥」里录入（作用域选全局），这里只选名字，不填明文${secrets.length ? '' : '。现在密钥库是空的'}</div>`;
    w.innerHTML = `<div class="mig-card tw-f"><b>${name ? '编辑通道' : '添加通道'}</b>
      <label>名称（字母数字，任务里用它指定）</label><input type="text" id="cf-name" value="${h(name || '')}" ${name ? 'disabled' : ''} placeholder="比如 me、wecom">
      <label>类型</label><select id="cf-type"><option value="wecom-app" ${c.type === 'wecom-app' ? 'selected' : ''}>企业微信应用（直接调企业微信接口）</option><option value="command" ${c.type === 'command' ? 'selected' : ''}>本机脚本（内容从标准输入传给脚本）</option></select>
      <div id="cf-fields"></div>
      <label class="tw-check"><input type="checkbox" id="cf-self" ${c.self ? 'checked' : ''}> 收件人就是我本人 <small class="mig-dim">（不勾 = 发给他人，每次推送要你批准）</small></label>
      <div class="tw-row" style="margin-top:0.7rem"><button class="tw-btn" id="cf-save">保存</button><button class="tw-btn sec" id="cf-cancel">取消</button>${name ? '<span style="flex:1"></span><button class="tw-btn danger" id="cf-del">删除</button>' : ''}</div>
      <div class="tw-msg" id="cf-m"></div></div>`;
    const $ = (id) => w.querySelector('#' + id);
    const draw = () => {
      $('cf-fields').innerHTML = $('cf-type').value === 'wecom-app'
        ? `<label>企业 ID（corpId）</label><input type="text" id="cf-corp" value="${h(c.corpId)}" placeholder="ww…">
           <label>应用 AgentId</label><input type="number" id="cf-agent" value="${h(c.agentId)}">
           <label>收件人企业微信账号（userid）</label><input type="text" id="cf-to" value="${h(c.toUser)}">
           <label>应用 Secret（密钥库里的名字）</label>${secSel}
           <label>单条上限（字节，最大 4096）</label><input type="number" id="cf-max" value="${h(c.maxBytes || 4096)}">
           <details><summary class="mig-dim" style="cursor:pointer">高级</summary><label>接口地址（走代理时改）</label><input type="text" id="cf-api" value="${h(c.apiBase)}" placeholder="https://qyapi.weixin.qq.com"></details>`
        : `<label>命令</label><input type="text" id="cf-cmd" value="${h(c.command)}" placeholder="bash ~/.myhi/twin/assets/channels/push_wecom.sh">
           <div class="mig-dim">内容从标准输入传入；密钥库作为环境变量；退出码 0 且最后一行 JSON 的 errcode 为 0（或没有）算成功</div>
           <label>单条上限（字节，可空）</label><input type="number" id="cf-max" value="${h(c.maxBytes || '')}">
           <label>超时（秒）</label><input type="number" id="cf-to2" value="${h(c.timeoutSec || 30)}">`;
    };
    $('cf-type').onchange = draw; draw();
    $('cf-cancel').onclick = () => { w.innerHTML = ''; };
    $('cf-save').onclick = async (ev) => {
      const n = name || $('cf-name').value.trim();
      const type = $('cf-type').value;
      const v = (id) => w.querySelector('#' + id)?.value;
      const cfg = type === 'wecom-app'
        ? { type, corpId: v('cf-corp'), agentId: v('cf-agent'), toUser: v('cf-to'), secret: v('cf-secret'), maxBytes: v('cf-max'), apiBase: v('cf-api') || undefined, self: $('cf-self').checked }
        : { type, command: v('cf-cmd'), maxBytes: v('cf-max'), timeoutSec: v('cf-to2'), self: $('cf-self').checked };
      ev.target.disabled = true;
      const r = await api('PUT', '/api/twin/channels/' + encodeURIComponent(n), cfg);
      ev.target.disabled = false;
      if (!r.ok) return msg($('cf-m'), r.error);
      await reload();
    };
    const del = $('cf-del');
    if (del) del.onclick = async () => {
      if (!confirm(`删除通道「${name}」？用到它的任务会推送失败`)) return;
      const r = await api('DELETE', '/api/twin/channels/' + encodeURIComponent(name));
      if (!r.ok) return msg($('cf-m'), r.error);
      await reload();
    };
    w.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ── 审批闸门 ──
  function renderGates() {
    const g = D.gateRaw || {};
    const selfChans = (D.channels || []).filter(c => c.self && !c.builtin && !c.error);
    body.innerHTML = `<div class="mig-card tw-f">
      <div class="mig-intro" style="margin:0">AI 要做危险操作时先暂停，等你在会话卡片或这里的「概览」里批准；超时自动驳回。发给他人的推送也要先批准。</div>
      <label class="tw-check"><input type="checkbox" id="gf-en" ${g.enabled ? 'checked' : ''}> 启用审批闸门</label>
      <label>管哪些会话</label><select id="gf-scope"><option value="twin" ${g.scope !== 'all' ? 'selected' : ''}>只管「🧬 分身」会话（定时任务等无人值守的，推荐）</option><option value="all" ${g.scope === 'all' ? 'selected' : ''}>我的所有会话</option></select>
      <label>没人处理多久后自动驳回（分钟）</label><input type="number" id="gf-to" min="1" max="120" value="${g.timeoutMin || 10}">
      ${selfChans.length ? `<label>有待审批时提醒我（推送）</label>${selfChans.map(c => `<label class="tw-check"><input type="checkbox" class="gf-notify" value="${h(c.name)}" ${(g.notify || []).includes(c.name) ? 'checked' : ''}> ${h(c.name)}</label>`).join('')}` : ''}
      <label>默认拦截</label><div class="mig-dim">${h((D.gate?.rules || []).join('、'))}</div>
      <label>额外拦截（每行一条：名字 | 正则）</label><textarea id="gf-rules" rows="3" placeholder="部署 | deploy\\.sh">${h((g.rules || []).map(r => `${r.name} | ${r.pattern}`).join('\n'))}</textarea>
      <label>白名单：这些命令直接放行（每行一个正则，建议用 ^…$ 写完整命令；带 ; &amp;&amp; | 的拼接命令不走白名单）</label><textarea id="gf-allow" rows="3" placeholder="^psql -h ro-replica .* -f sql/weekly_brief\\.sql$">${h((g.allow || []).join('\n'))}</textarea>
      <div class="tw-row" style="margin-top:0.7rem"><button class="tw-btn" id="gf-save">保存</button></div><div class="tw-msg" id="gf-m"></div></div>
      <div class="mig-card tw-f"><b>试一试</b><label>输入一条命令，看会不会被拦（按已保存的规则）</label>
      <div class="tw-row" style="margin:0"><input type="text" id="gt-cmd" placeholder="git push origin main" style="flex:1"><button class="tw-btn sec" id="gt-go">试判</button></div><div class="tw-msg" id="gt-m"></div></div>`;
    const $ = (id) => body.querySelector('#' + id);
    $('gf-save').onclick = async (ev) => {
      const rules = $('gf-rules').value.split('\n').map(l => l.trim()).filter(Boolean).map(l => { const i = l.indexOf('|'); return i > 0 ? { name: l.slice(0, i).trim(), pattern: l.slice(i + 1).trim() } : { name: '自定义规则', pattern: l }; });
      ev.target.disabled = true;
      const r = await api('PUT', '/api/twin/gates', { enabled: $('gf-en').checked, scope: $('gf-scope').value, timeoutMin: Number($('gf-to').value), notify: [...body.querySelectorAll('.gf-notify:checked')].map(x => x.value), rules, allow: $('gf-allow').value.split('\n').map(x => x.trim()).filter(Boolean) });
      ev.target.disabled = false;
      msg($('gf-m'), r.ok ? '已保存（正在跑的分身会话要等它的 AI 进程重启才按新开关 / 范围生效；规则立即生效）' : r.error, r.ok);
      if (r.ok) D = await api('GET', '/api/twin');
    };
    $('gt-go').onclick = async () => {
      const r = await api('POST', '/api/twin/gates/test', { command: $('gt-cmd').value });
      msg($('gt-m'), !r.ok ? r.error : r.blocked ? `🛡 会被拦下等审批：${r.rule}` : '✅ 不需要审批，直接放行', r.ok && !r.blocked);
    };
  }

  // ── 使用说明 ──
  function renderHelp() {
    const sec = (t, html) => `<div class="mig-card"><b>${t}</b><div style="margin-top:0.3rem">${html}</div></div>`;
    const li = (arr) => `<ul style="margin:0.2rem 0 0;padding-left:1.1rem">${arr.map((x) => `<li style="margin:0.25rem 0">${x}</li>`).join('')}</ul>`;
    body.innerHTML = (D.exists ? '' : `<div class="tw-row" style="margin:0 0 0.5rem"><button class="tw-btn" id="hp-start">开始开启分身 →</button></div>`)
      + sec('🧬 分身是什么', `你的「数字分身」：<b>记得你是谁、你在跟进什么</b>；<b>到点自动替你干固定的活</b>（周报、晨报、跟进清单…），结果推到手机；遇到删除文件、推送代码、改数据库这类<b>危险操作先问你</b>。只属于这台电脑的主人，同事看不到。`)
      + sec('三步开启', li([
        '设置 → 工具 → 🧬 分身，<b>选你的角色</b>（总经理 / CTO / 销售 / 项目经理，或自定义）',
        '<b>回答几个问题</b>：比如目标、团队、在跟进的事。都能跳过，以后在「记忆」里补',
        '<b>勾选推荐的定时任务</b>，点完成。之后随时可以在概览里点「引导设置」重来',
      ]))
      + sec('日常怎么用', li([
        '<b>看结果</b>：定时任务跑完，首页任务列表里的「🧬 分身·任务名」会亮红点，点进去能看全过程，还能接着追问；分身「概览」里也能看最近运行',
        '<b>任何会话都认识你</b>：开启后你在任何项目开的会话，AI 都带着你的全局记忆，不用反复交代。对 AI 说「记住……」，跨项目的事它会写进全局记忆',
        '<b>审批</b>：AI 要做危险操作时会暂停，会话里弹「批准 / 驳回」卡片；分身「概览」里也能批。没人处理默认 10 分钟后自动驳回',
        '<b>手动跑一次</b>：概览或定时任务里点「▶ 运行」',
      ]))
      + sec('各页是做什么的', li([
        '<b>概览</b>：总开关、称呼、待审批、任务一览、最近运行、重走引导',
        '<b>记忆</b>：你希望所有会话都知道的事。每条有「一句话说明」进索引（AI 每次都看到），正文需要时才读。索引上限约 1500 字',
        '<b>定时任务</b>：什么时候、让 AI 做什么、跑完推到哪。时间可选每天 / 工作日 / 每周 / 每月 / 每隔几小时 / 只跑一次',
        '<b>推送通道</b>：结果推到哪里。内置「web」= 落进 myhi 会话；可加企业微信应用、本机脚本',
        '<b>审批闸门</b>：哪些操作要先批准、多久没人管就驳回、白名单。「试一试」能看某条命令会不会被拦',
        '<b>资产仓库</b>：（进阶）公司专用的连接器 / 推送脚本 / 角色模板放在私有 git 仓库，这里一键克隆、拉取',
      ]))
      + sec('推到企业微信（可选）', `<ol style="margin:0.2rem 0 0;padding-left:1.1rem">
          <li>企业微信管理后台 → 应用管理 → 自建应用，记下<b>企业 ID</b>、应用 <b>AgentId</b>、<b>Secret</b></li>
          <li>任意会话页「🔑 密钥」里录入 Secret（作用域选全局），起个名字，比如 WECOM_SECRET</li>
          <li>分身 → 推送通道 → 添加 → 企业微信应用：填企业 ID、AgentId、你的企业微信账号，选刚才的密钥名，勾「收件人就是我本人」→ 保存 → 测试</li>
          <li>定时任务里勾选这个通道</li></ol>
          <div class="mig-dim" style="margin-top:0.3rem">测试报 errcode 60020：到应用设置里把这台电脑的公网出口 IP 加进「企业可信 IP」。</div>`)
      + sec('常见问题', li([
        '<b>电脑关机或 myhi 没开</b>：到点不会跑；开机、myhi 启动后会补跑最近错过的一次（默认 72 小时内的），不会把错过的每一次都补',
        '<b>任务显示「跳过」</b>：那一刻你正在用这个分身会话，或错过太久。需要的话手动「▶ 运行」',
        '<b>AI 会不会乱删东西、乱发消息</b>：分身会话里的删除、git 推送、写数据库、对外请求等都要你批准；发给别人的推送也要批准；连接器只读',
        '<b>数据在哪、谁能看</b>：都在这台电脑的 ~/.myhi/twin/ 里。只有主口令登录、或单账号模式下的那个账号能看；多人共用时同事看不到。凭证只存在「🔑 密钥」里',
        '<b>改了设置没生效</b>：记忆、闸门开关对<b>新开或重启</b>的会话生效；定时任务、推送通道改完立即生效',
        '<b>别把分身文件提交进代码仓库</b>：提交前在项目目录运行 <code>myhi twin check</code>，会报出混进来的记忆、台账、密钥',
      ]))
      + `<div class="mig-card"><details><summary style="cursor:pointer"><b>命令行（可选，网页上都能做）</b></summary><pre class="tw-pre" style="max-height:none">myhi twin status              分身状态
myhi twin list                定时任务（下次 / 上次）
myhi twin run &lt;任务编号&gt;      立即跑一次
myhi twin runs                最近运行记录
myhi twin push &lt;通道&gt; [内容]   测试推送
myhi twin gate test "命令"    这条命令会不会被拦
myhi twin connectors          只读连接器
myhi twin query &lt;连接器&gt; &lt;查询名&gt;
myhi twin check               提交前检查仓库
myhi twin help                全部命令</pre></details></div>`;
    const st = body.querySelector('#hp-start'); if (st) st.onclick = () => { tab = 'home'; render(); };
  }

  // ── 资产仓库 + 连接器 ──
  function renderAssets() {
    const a = D.assets || {};
    const secrets = D.secretNames || [];
    const conns = (D.connectors || []).map(c => `<div class="tw-item"><div><b>${h(c.name)}</b> <small>${h(c.title || '')} · ${h(c.source || '')}</small>
        ${c.error ? `<div class="mig-dim mig-warn">${h(c.error)}</div>` : `<div class="mig-dim">${c.queries.map(q => h(q.name)).join('、') || '无具名查询'}${c.adhoc ? ' · 可临时只读查询' : ''}</div>`}
        <div class="tw-msg" data-cres="${h(c.name)}"></div></div>
        ${c.error ? '' : `<button class="tw-btn sec" data-conn="${h(c.name)}">连通测试</button>`}</div>`).join('');
    const repo = a.git
      ? `<div class="mig-dim">${h(a.remote)}</div><div class="mig-dim">最新：${h(a.head || '—')}${a.dirty ? ' · <span class="mig-warn">本机有未提交的改动</span>' : ''}</div>
         <div class="tw-row"><button class="tw-btn" id="as-pull">拉取更新</button></div><div class="tw-msg" id="as-m"></div>`
      : a.exists ? `<div class="mig-dim mig-warn">${h(a.dir)} 已存在但不是 git 仓库，手动处理后再来</div>`
      : `<div class="tw-f"><label>仓库克隆地址（私有仓库）</label><input type="text" id="as-url" placeholder="http://gitlab.example.com/you/twin-assets.git">
         <label>访问令牌（密钥库里的名字；公开仓库或本机已配 git 凭证可不选）</label><select id="as-tok"><option value="">（不用）</option>${secrets.map(n => `<option>${h(n)}</option>`).join('')}</select>
         <div class="tw-row" style="margin-top:0.6rem"><button class="tw-btn" id="as-clone">克隆到这台电脑</button></div><div class="tw-msg" id="as-m"></div></div>`;
    body.innerHTML = `<div class="mig-card"><b>资产仓库</b><div class="mig-dim">放连接器、推送脚本、技能的私有 git 仓库，克隆到 <code>~/.myhi/twin/assets</code>。凭证和记忆不进仓库。</div>${repo}</div>
      <div class="mig-card"><b>只读连接器</b><div class="mig-dim">AI 用 <code>myhi twin query</code> 取数；没声明只读的不加载</div>${conns || '<div class="mig-dim">还没有连接器</div>'}</div>`;
    const $ = (id) => body.querySelector('#' + id);
    if ($('as-clone')) $('as-clone').onclick = async (ev) => {
      ev.target.disabled = true; msg($('as-m'), '克隆中…', true);
      const r = await api('POST', '/api/twin/assets/clone', { url: $('as-url').value, tokenSecret: $('as-tok').value });
      ev.target.disabled = false;
      if (!r.ok) return msg($('as-m'), r.error);
      await reload(); if (r.warn) alert(r.warn);
    };
    if ($('as-pull')) $('as-pull').onclick = async (ev) => {
      ev.target.disabled = true; msg($('as-m'), '拉取中…', true);
      const r = await api('POST', '/api/twin/assets/pull');
      ev.target.disabled = false;
      if (!r.ok) return msg($('as-m'), r.error);
      await reload(); msg(box.querySelector('#as-m'), '✓ ' + (r.out || '已是最新'), true);
    };
    body.onclick = async (e) => {
      const cb = e.target.closest('[data-conn]');
      if (!cb) return;
      const out = body.querySelector(`[data-cres="${CSS.escape(cb.dataset.conn)}"]`);
      cb.disabled = true; msg(out, '连接中…', true);
      const r = await api('POST', '/api/twin/connectors/' + encodeURIComponent(cb.dataset.conn) + '/health');
      cb.disabled = false;
      msg(out, r.ok ? `✓ 连通（${r.ms}ms）` : '✗ ' + (r.error || '失败'), r.ok);
    };
  }
})();
