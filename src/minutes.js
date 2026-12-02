// ---------------------------------------------------------------------------
// 会议纪要（/minutes）：上传会议录音 → 语音服务转写并区分发言人 → AI 生成纪要
//   转写：语音服务（/admin › 语音输入 配的地址，同语音输入）的会议接口
//         POST {asr}/meeting/jobs（异步）+ GET {asr}/meeting/jobs/{id} 轮询，见 docs/asr/sensevoice_server.py；
//         服务还没升级（没有会议接口）→ 退回 POST {asr}/transcribe 整段转写，不区分发言人
//   纪要：claude --print（同「语音整理」：有网关走网关，没有就直连），场景模型「会议纪要」
//   记录存 ~/.myhi/minutes/<日期>/<任务号>/（job.json、录音、逐字稿.md、纪要.md）；可选「保存到项目」
// ---------------------------------------------------------------------------

import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, createReadStream, renameSync, rmSync } from 'fs';
import { removeJobDir, purgeOlderThan } from './history-gc.js';
import { join, resolve, extname, sep, dirname } from 'path';
import { homedir } from 'os';
import { randomBytes } from 'crypto';
import { spawn } from 'child_process';
import { Worker } from 'worker_threads';
import { fileURLToPath } from 'url';
import http from 'http';
import https from 'https';
import { findClaude, buildBaseClaudeEnv, gatewaySettingsArgs } from './agent.js';
import { sceneModel, resolveGateway, listGatewayModels } from './models.js';

const root = () => join(homedir(), '.myhi', 'minutes');
const day = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const AUDIO_EXT = new Set(['.mp3', '.m4a', '.wav', '.aac', '.amr', '.ogg', '.opus', '.webm', '.mp4', '.flac', '.wma', '.mov', '.3gp']);
export const MAX_AUDIO = 1024 ** 3;   // 1GB

// 语音服务地址：环境变量 ASR_URL 或 ~/.myhi/asr.json（同语音输入）；可填多个（逗号分隔），依次尝试
export function asrUrls() {
  const raw = process.env.ASR_URL || (() => { try { return JSON.parse(readFileSync(join(homedir(), '.myhi', 'asr.json'), 'utf8')).url; } catch { return ''; } })();
  return String(raw || '').split(/[,，\s]+/).map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
}

// ── HTTP：大文件流式上传（Node 自带 fetch 默认 5 分钟等响应头会超时，这里用 http 模块自己控制）──
// insecure：只给局域网语音服务用（常见自签证书）；带 API Key 的网关请求一律校验证书，否则中间人能截走 key
function request(url, { method = 'GET', headers = {}, body = null, file = null, timeout = 60_000, insecure = false, label = '语音服务' } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === 'https:' ? https : http).request(u, { method, headers, rejectUnauthorized: !insecure }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.setTimeout(timeout, () => req.destroy(new Error(`${label}超过 ${Math.round(timeout / 1000)} 秒没有回应`)));
    req.on('error', reject);
    if (file) {
      req.write(file.head);
      const rs = createReadStream(file.path);
      rs.on('error', (e) => req.destroy(e));
      rs.on('end', () => req.end(file.tail));
      rs.pipe(req, { end: false });
    } else req.end(body);
  });
}
function postAudio(url, path, ext, timeout, fields = {}) {
  const boundary = '----myhi' + randomBytes(8).toString('hex');
  // 其它表单字段（如 diarize / spk_num）放在文件前面
  const pre = Object.entries(fields).filter(([, v]) => v !== '' && v != null)
    .map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('');
  const head = Buffer.from(pre + `--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="audio${ext}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const size = statSync(path).size;
  return request(url, {
    method: 'POST', timeout, file: { path, head, tail }, insecure: true,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': head.length + size + tail.length },
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SUBMIT_IDLE_MS = Number(process.env.MYHI_ASR_SUBMIT_IDLE_MS) || 10 * 60_000;

// ── 任务 ────────────────────────────────────────────────────────────────────
const _jobs = new Map();
const jobDir = (job) => join(root(), job.day, job.id);
function save(job) { if (job.deleted) return; try { mkdirSync(jobDir(job), { recursive: true }); writeFileSync(join(jobDir(job), 'job.json'), JSON.stringify(publicJob(job), null, 2)); } catch {} }
export const audioPath = (job) => join(jobDir(job), job.audio.file);

// ── 原录音回放：浏览器播不了的格式先转成能播的 ──────────────────────────────
// 浏览器（Chrome / Edge / Firefox / Safari）都不支持 AMR —— 手机通话录音常见 .amr，播放器只会显示 0:00。
// AMR-NB 用纯 JS 解码器（src/vendor/amrnb.cjs）在 worker 线程转成 WAV，缓存为任务目录下的 audio.play.wav；
// 上传后立即在后台转，老任务第一次播放时再转。其它浏览器播不了的格式（wma 等）由页面提示下载原文件
const _here = dirname(fileURLToPath(import.meta.url));   // 源码时是 src/，打包后是 dist/（构建会把 worker 拷过去）
const NEEDS_CONVERT = new Set(['.amr']);
const _converting = new Map();   // job.id → Promise（同一份同时只转一次）
export const playPath = (job) => join(jobDir(job), 'audio.play.wav');
/** → { path, mime } 能直接给浏览器播的文件；转不了抛错（error.code = 'unplayable'） */
export async function playableAudio(job) {
  const src = audioPath(job);
  const ext = extname(job.audio.file).toLowerCase();
  if (!NEEDS_CONVERT.has(ext)) return { path: src, mime: null };
  const dst = playPath(job);
  if (existsSync(dst)) return { path: dst, mime: 'audio/wav' };
  if (!_converting.has(job.id)) {
    const p = new Promise((ok, no) => {
      const w = new Worker(join(_here, 'amr-worker.cjs'), { workerData: { src, dst } });
      w.once('message', (m) => (m.ok ? ok() : no(Object.assign(new Error(m.error), { code: 'unplayable' }))));
      w.once('error', (e) => no(Object.assign(new Error('转换录音失败：' + e.message), { code: 'unplayable' })));
      w.once('exit', (c) => { if (c !== 0) no(Object.assign(new Error('转换录音失败（退出码 ' + c + '）'), { code: 'unplayable' })); });
    }).finally(() => _converting.delete(job.id));
    _converting.set(job.id, p);
  }
  await _converting.get(job.id);
  return { path: dst, mime: 'audio/wav' };
}
export function publicJob(job) { const { cancelled, ...rest } = job; return rest; }
const fmtTime = (s) => { s = Math.max(0, Math.round(s || 0)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return (h ? `${h}:` : '') + `${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`; };
const speakerName = (job, spk) => (spk == null ? '' : (job.speakers?.[spk] || `发言人${Number(spk) + 1}`));

/** 新建：录音已由 multer 存到 tmpPath，这里挪进任务目录并开始识别（转写 + 区分发言人）。
 *  不再自动整理纪要：识别完先给原始信息（逐字稿 / 发言人），由使用人改发言人名字、写整理要求后再生成纪要，
 *  可以换要求生成多版（job.versions），挑想要的保存 */
export function createJob({ tmpPath, origName, title, meetingDate, attendees, focus, spkNum }, { owner = null } = {}) {
  const ext = (extname(origName || '').toLowerCase() || '.m4a');
  if (!AUDIO_EXT.has(ext)) { try { rmSync(tmpPath, { force: true }); } catch {} throw new Error('不支持的文件类型：' + ext + '（支持 mp3、m4a、wav、aac、amr、ogg、webm、mp4 等）'); }
  if (!asrUrls().length) { try { rmSync(tmpPath, { force: true }); } catch {} throw new Error('还没有配置语音服务：/admin › 语音输入 填语音服务地址'); }
  const id = Date.now().toString(36) + randomBytes(3).toString('hex');
  const job = {
    id, day: day(), owner, createdAt: new Date().toISOString(),
    title: String(title || '').trim().slice(0, 80) || String(origName || '会议').replace(/\.[^.]+$/, '').slice(0, 80),
    meetingDate: String(meetingDate || '').trim().slice(0, 40) || day(),
    attendees: String(attendees || '').trim().slice(0, 500), focus: String(focus || '').trim().slice(0, 1000),
    spkNum: Math.max(0, Math.min(20, parseInt(spkNum, 10) || 0)) || null,   // 发言人数（知道就填，区分更准）
    savedTo: [],
    audio: { file: 'audio' + ext, name: String(origName || '').slice(0, 200), size: statSync(tmpPath).size },
    status: 'transcribing', progress: 0, stage: '提交给语音服务…', mode: null, notes: [],
    segments: [], speakers: {}, duration: 0, versions: [], error: null,
  };
  mkdirSync(jobDir(job), { recursive: true });
  try { renameSync(tmpPath, join(jobDir(job), job.audio.file)); }
  catch { writeFileSync(join(jobDir(job), job.audio.file), readFileSync(tmpPath)); rmSync(tmpPath, { force: true }); }
  _jobs.set(id, job);
  save(job);
  run(job).catch((e) => { job.status = 'error'; job.error = e.message; save(job); });
  if (NEEDS_CONVERT.has(ext)) playableAudio(job).catch((e) => console.warn('[纪要] 录音转成可播放格式失败:', e.message));
  return job;
}

async function run(job) {
  await transcribe(job);
  if (job.cancelled) return;
  job.status = 'done'; job.stage = ''; job.progress = 1;   // done = 识别完成（原始信息就绪）；纪要按需生成，见 summarize
  writeFiles(job); save(job);
}

/** 重新识别（如指定发言人数让区分更准）：清掉逐字稿 / 发言人重来；已生成的纪要版本保留（各自是当时的快照） */
export function retranscribe(job, { spkNum } = {}) {
  if (isBusy(job)) throw new Error('还在处理中，稍等');
  if (!job.audio?.file || !existsSync(join(jobDir(job), job.audio.file))) throw new Error('原录音文件已经不在了（可能被清理），只能重新上传');
  job.spkNum = Math.max(0, Math.min(20, parseInt(spkNum, 10) || 0)) || null;
  Object.assign(job, { status: 'transcribing', progress: 0, stage: '提交给语音服务…', mode: null, segments: [], speakers: {}, duration: 0, error: null, cancelled: false });
  job.notes = (job.notes || []).filter((n) => !n.startsWith('语音服务没有返回发言人信息'));
  save(job);
  run(job).catch((e) => { job.status = 'error'; job.error = e.message; save(job); });
}

async function transcribe(job) {
  const path = join(jobDir(job), job.audio.file), ext = extname(job.audio.file);
  let lastErr = null;
  for (const base of asrUrls()) {
    try {
      // ① 会议接口：异步任务，区分发言人
      // 提交只是收下录音、发回任务号：超时按「连接上多久没有任何数据往来」算（上传途中一直有数据，不会误判），
      // 卡住 10 分钟就当它没响应——以前设 30 分钟，语音服务挂了要干等半小时才报错
      const sub = await postAudio(base + '/meeting/jobs', path, ext, SUBMIT_IDLE_MS);
      if (sub.status === 404 || sub.status === 405) {
        // ② 没有异步会议接口：同步 /transcribe，带 diarize=true 让支持的服务区分发言人
        //    （如自建的 SenseVoice + cam++，见 docs/asr/sensevoice_server.py：返回 segments[{text, start, end(毫秒), spk}]）；不支持的服务会忽略这个字段，只给整段 text
        job.stage = '转写中（同步，长录音要等一会儿）…'; job.mode = 'sync'; save(job);
        const r = await postAudio(base + '/transcribe', path, ext, 3 * 3600_000, { diarize: 'true', spk_num: job.spkNum || '' });
        if (r.status >= 400 || r.json?.error) throw new Error(r.json?.error || r.json?.detail || `语音服务返回 HTTP ${r.status}`);
        const segs = Array.isArray(r.json?.segments) ? r.json.segments.filter((x) => x && String(x.text || '').trim()) : [];
        if (segs.length) {
          job.segments = segs.map((x) => ({ start: (+x.start || 0) / 1000, end: (+x.end || 0) / 1000, spk: x.spk == null && x.speaker == null ? null : String(x.spk ?? x.speaker), text: String(x.text).trim() }));
          job.duration = job.segments.at(-1).end;
          for (const spk of new Set(job.segments.map((x) => x.spk).filter((x) => x != null))) job.speakers[spk] = job.speakers[spk] || `发言人${Number(spk) + 1}`;
          job.mode = 'diarize';
        } else {
          const text = String(r.json?.text || '').trim();
          if (!text) throw new Error('没有识别出文字（录音是否有声音？）');
          job.segments = splitPlain(text);
          job.notes.push('语音服务没有返回发言人信息，本次没有区分发言人（需要支持 diarize 的语音服务，见 docs/asr/sensevoice_server.py）');
        }
        job.progress = 1; save(job);
        return;
      }
      if (sub.status >= 400 || !sub.json?.id) throw new Error(sub.json?.error || sub.json?.detail || `语音服务返回 HTTP ${sub.status}`);
      job.mode = 'meeting'; job.remote = { base, id: sub.json.id }; job.stage = '排队中…'; save(job);
      // 轮询：最长 6 小时（服务端一次跑一个，前面有会议在跑会排队）
      for (let t0 = Date.now(); Date.now() - t0 < 6 * 3600_000;) {
        if (job.cancelled) return;
        await sleep(3000);
        let s;
        try { s = (await request(`${base}/meeting/jobs/${encodeURIComponent(sub.json.id)}`, { timeout: 30_000, insecure: true })).json; } catch { continue; }
        if (!s) continue;
        if (s.status === 'error') throw new Error(s.error || '语音服务转写失败');
        job.progress = typeof s.progress === 'number' ? s.progress : job.progress;
        job.stage = s.status === 'queued' ? '排队中（语音服务一次处理一场会议）…' : '转写并区分发言人中…';
        if (s.status === 'done') {
          const segs = (s.result?.segments || []).filter((x) => x && String(x.text || '').trim());
          if (!segs.length) throw new Error('没有识别出文字（录音是否有声音？）');
          job.segments = segs.map((x) => ({ start: +x.start || 0, end: +x.end || 0, spk: x.speaker == null ? null : String(x.speaker), text: String(x.text).trim() }));
          job.duration = +s.result.duration || job.segments.at(-1).end;
          for (const spk of new Set(job.segments.map((x) => x.spk).filter((x) => x != null))) job.speakers[spk] = job.speakers[spk] || `发言人${Number(spk) + 1}`;
          job.progress = 1; save(job);
          return;
        }
        save(job);
      }
      throw new Error('转写超过 6 小时还没完成');
    } catch (e) { lastErr = e; if (job.cancelled) return; }
  }
  throw new Error('转写失败：' + (lastErr?.message || '语音服务不可用'));
}
// 整段文字没有分句信息：按句号切成段，便于阅读
function splitPlain(text) {
  const parts = text.split(/(?<=[。！？!?])/).map((s) => s.trim()).filter(Boolean);
  const out = []; let buf = '';
  for (const p of parts) { buf += p; if (buf.length > 120) { out.push(buf); buf = ''; } }
  if (buf) out.push(buf);
  return out.map((t) => ({ start: null, end: null, spk: null, text: t }));
}

export function transcriptMarkdown(job) {
  const head = `# ${job.title} · 逐字稿\n\n- 时间：${job.meetingDate}\n${job.attendees ? `- 参会人：${job.attendees}\n` : ''}- 录音：${job.audio.name}${job.duration ? `（${fmtTime(job.duration)}）` : ''}\n\n`;
  return head + transcriptBody(job);
}
function transcriptBody(job) {
  // 同一发言人连续的几段合并成一段
  const lines = [];
  for (const s of job.segments) {
    const who = speakerName(job, s.spk);
    const last = lines.at(-1);
    if (last && last.who === who && who) { last.text += s.text; continue; }
    lines.push({ who, t: s.start, text: s.text });
  }
  return lines.map((l) => `${l.t != null ? `**[${fmtTime(l.t)}]** ` : ''}${l.who ? `**${l.who}**：` : ''}${l.text}`).join('\n\n') + '\n';
}

// 使用人的要求放在提示词最后（紧挨着输出），并明确它压过默认格式：
//   以前要求放在开头、后面跟着一套「不要删掉标题」的默认格式和几万字逐字稿，模型读完往往按默认格式写，要求被冲淡
const DEFAULT_FORMAT = (job) => `   # 会议纪要：${job.title}
   - 时间 / 参会人（逐字稿里能确认的）
   ## 会议概要（3~5 句话）
   ## 议题与讨论（按议题分小节；每个议题写清各方主要观点，注明是谁说的）
   ## 决议事项（会上明确定下来的）
   ## 待办事项（表格：| 事项 | 负责人 | 截止时间 | 备注 |；负责人、截止时间会上没说就写「待定」）
   ## 待确认问题（会上没定下来、需要后续确认的）`;
const MINUTES_PROMPT = (job, transcript, v, { fromPoints = false } = {}) => `下面是一场会议的${fromPoints ? '分段要点（逐字稿较长，已按时间顺序分段提炼）' : '逐字稿（语音自动转写，可能有错别字和口语重复；「发言人N」是自动区分的说话人，有真名的已替换）'}。请整理成会议纪要。

会议名称：${job.title}
会议时间：${job.meetingDate}
${v.attendees ? `参会人：${v.attendees}\n` : ''}
${fromPoints ? '分段要点' : '逐字稿'}：
---
${transcript}
---

通用规则：
1. 用 Markdown 输出，直接输出纪要正文，不要任何解释。
2. 只写有依据的内容，不编造；数字、日期、金额、人名、项目名保持原样；明显的转写错别字按上下文改正。
3. 去掉寒暄、口头禅和与会议无关的闲聊。
4. 覆盖整场会议：从开头到结尾的内容都要体现，不能只写前面部分${fromPoints ? '；上面每一段要点都要写进纪要' : ''}。内容多就写长，不要为了简短省略后半场。
${v.focus ? `
默认格式（仅供参考：只在下面使用人的要求没提到的方面使用；要求里没要的部分可以不写）：
${DEFAULT_FORMAT(job)}

★ 使用人的整理要求（最优先，结构、范围、详略、语气、分组方式都以它为准，和默认格式冲突时一律按它来）：
${v.focus}

输出前逐条核对：上面要求里的每一点都做到了吗？` : `
格式（没有内容的部分写「无」）：
${DEFAULT_FORMAT(job)}`}`;

// ── 调大模型写纪要 ──────────────────────────────────────────────────────────
//   有网关（且配了具体模型）：直接调网关，不经 Claude Code——省掉 CLI 启动和工具环境，长文更稳
//   没网关：claude --print，关掉工具（纯文字整理），每次最多 20 分钟
const CALL_TIMEOUT = 20 * 60_000;
const SYS = '你是会议纪要整理助手。只根据给出的会议内容整理，不编造，用中文输出，直接给结果。';
const MAX_OUT = 16000;      // 单次输出上限（token）；以前 8000，长会议的完整纪要写不下
const MAX_CONTINUE = 4;     // 写到上限被截断时，最多再续写几次
async function gatewayChat(prompt, model) {
  const gw = resolveGateway();
  let protos = null;
  try { protos = (await listGatewayModels()).models?.find((m) => m.id === model)?.protocols || null; } catch {}
  const useOpenAI = protos ? !protos.includes('anthropic') : false;
  const url = gw.baseUrl.replace(/\/+$/, '') + (useOpenAI ? '/v1/chat/completions' : '/v1/messages');
  const call = async (messages, maxTokens) => {
    const body = useOpenAI
      ? { model, max_tokens: maxTokens, messages: [{ role: 'system', content: SYS }, ...messages] }
      : { model, max_tokens: maxTokens, system: SYS, messages };
    const t0 = Date.now();
    const r = await request(url, {
      method: 'POST', timeout: CALL_TIMEOUT, body: JSON.stringify(body), label: '网关',
      headers: { 'content-type': 'application/json', 'x-api-key': gw.apiKey, authorization: 'Bearer ' + gw.apiKey, 'anthropic-version': '2023-06-01' },
    }).catch((e) => { throw new Error(`${e.message}（模型 ${model}，已等 ${Math.round((Date.now() - t0) / 1000)} 秒）`); });
    if (r.status >= 400) {
      const msg = (r.json?.error?.message || r.text || '').slice(0, 200);
      // 有的模型 / 网关单次输出上限更小：按它的上限退回 8000 再来一次
      if (r.status === 400 && maxTokens > 8000 && !CONTEXT_ERR.test(msg) && /max_tokens|max_output|maximum|too large|exceed/i.test(msg)) return call(messages, 8000);
      throw new Error(`网关返回 HTTP ${r.status}：${msg}`);
    }
    const text = useOpenAI ? String(r.json?.choices?.[0]?.message?.content || '') : (r.json?.content || []).filter((x) => x.type === 'text').map((x) => x.text).join('');
    const cut = useOpenAI ? r.json?.choices?.[0]?.finish_reason === 'length' : r.json?.stop_reason === 'max_tokens';
    return { text, cut, maxTokens };
  };
  // 写到上限被截断（以前没检查，半截当成整篇存下来 = 「后面缺很多」）：让模型从断开处接着写，拼起来
  let out = '', maxTokens = MAX_OUT, cut = true, rounds = 0;
  const first = await call([{ role: 'user', content: prompt }], maxTokens);
  out = first.text; cut = first.cut; maxTokens = first.maxTokens;
  while (cut && rounds < MAX_CONTINUE && out.trim()) {
    rounds++;
    const msgs = [{ role: 'user', content: prompt }, { role: 'assistant', content: out },
      { role: 'user', content: '上面的输出因长度限制在中途断开了。请从断开的地方直接接着写（不要重复已经写过的内容，不要加任何说明），一直写到全部完成。' }];
    const r = await call(msgs, maxTokens);
    out += r.text; cut = r.cut;
  }
  if (!out.trim()) throw new Error(`模型 ${model} 没有返回内容`);
  return { text: out.trim(), continued: rounds, truncated: cut };
}
// 模型 / 网关报「输入超过上下文」：这时才退回分段处理
const CONTEXT_ERR = /prompt is too long|context.{0,20}(length|window|limit)|maximum context|too many (input )?tokens|input (is )?too long|context_length_exceeded|exceeds? the (model'?s? )?(maximum|max)|上下文.{0,6}(超|过长|长度)/i;
export const isContextError = (e) => CONTEXT_ERR.test(String(e?.message || e || ''));

function runClaude(prompt, { model, timeout = CALL_TIMEOUT } = {}) {
  return new Promise((resolve, reject) => {
    const launcher = findClaude();
    const args = [...launcher.preArgs, '--print', '--tools', '', '--system-prompt', SYS, ...(model ? ['--model', model] : []), ...gatewaySettingsArgs()];
    const t0 = Date.now();
    // 单次输出上限调大：默认上限下长会议的纪要会被截在半中间
    const child = spawn(launcher.command, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...buildBaseClaudeEnv(), NO_COLOR: '1', CLAUDE_CODE_MAX_OUTPUT_TOKENS: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS || '32000' }, timeout, windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      // 出错时 claude 也可能往 stdout 打一句报错（如「Prompt is too long」）：不能当成纪要存下来
      if (code !== 0 && CONTEXT_ERR.test(out + ' ' + err)) return reject(new Error('输入超过模型上下文：' + (out.trim() || err.trim()).slice(0, 200)));
      if (code === 0 || out.trim()) return resolve(out.trim());
      const secs = Math.round((Date.now() - t0) / 1000);
      const tail = err.trim().split('\n').slice(-3).join(' ').slice(0, 300);
      if (signal && secs * 1000 >= timeout - 2000) return reject(new Error(`AI 处理超过 ${Math.round(timeout / 60000)} 分钟被中止（模型 ${model || 'Claude Code 默认'}）${tail ? '：' + tail : ''}`));
      if (signal) return reject(new Error(`claude 进程被系统结束（${signal}，已运行 ${secs} 秒）${tail ? '：' + tail : ''}`));
      reject(new Error(`claude 退出码 ${code}（已运行 ${secs} 秒）${tail ? '：' + tail : ''}`));
    });
    child.stdin.end(prompt, 'utf8');
  });
}
/** 返回 { text, continued(续写了几次), truncated(续写完还是没写完) } */
async function llm(prompt, model) {
  if (resolveGateway().baseUrl && model) return gatewayChat(prompt, model);
  return { text: await runClaude(prompt, { model }), continued: 0, truncated: false };
}

// 默认整场逐字稿一次交给模型（4 小时的会也就 10 万 token 上下，现在的模型放得下）：细节和使用人的要求都不经过「先压缩成要点」的二手加工。
// 只有模型明确报「上下文超长」（网关上配了小上下文的模型）才退回分段：每段约 30000 字按时间顺序提炼，再汇总
const CHUNK_CHARS = 30000;
function chunkTranscript(text) {
  if (text.length <= CHUNK_CHARS * 1.25) return [text];
  const out = []; let cur = '';
  for (const para of text.split('\n\n')) {
    if (cur && cur.length + para.length > CHUNK_CHARS) { out.push(cur); cur = ''; }
    cur += (cur ? '\n\n' : '') + para;
  }
  if (cur) out.push(cur);
  // 最后剩的零头（不到三成）并进前一段：单独一段既多一次调用，汇总时也显得单薄
  if (out.length > 1 && out.at(-1).length < CHUNK_CHARS * 0.3) {
    const tail = out.pop();
    out[out.length - 1] += '\n\n' + tail;
  }
  return out;
}
const CHUNK_PROMPT = (job, part, i, n, v) => `下面是会议「${job.title}」逐字稿的第 ${i}/${n} 段（语音自动转写，可能有错别字；「发言人N」是自动区分的说话人，有真名的已替换）。之后会把各段的提炼结果汇总成会议纪要，所以这一段的内容要提炼完整：

- 按时间顺序，讨论了哪些议题，每个议题各方的观点和理由（注明是谁说的）
- 明确做出的决定
- 布置的待办（事项、负责人、时间，没说的写「待定」）
- 提到的所有数字、日期、金额、人名、项目名（保持原样）
- 没有定下来的问题
只写这一段里有依据的内容，用 Markdown，去掉寒暄和闲聊；宁可详细，不要只写一句话概括。
${v.attendees ? `\n参会人：${v.attendees}\n` : ''}
逐字稿第 ${i}/${n} 段：
---
${part}
---${v.focus ? `

★ 使用人对最终纪要的要求（提炼时就照它保留需要的内容和细节，比如要按人整理就保留每个人说了什么、要数字就保留所有数字）：
${v.focus}` : ''}`;

/**
 * 按使用人的要求生成一版纪要（不覆盖之前的版本）。立即返回新版本，生成在后台跑，页面轮询。
 * 版本记下当时的参会人 / 要求 / 发言人名字 / 模型，换要求再生成就是新的一版
 */
export function summarize(job, { attendees = '', focus = '' } = {}) {
  if (isBusy(job)) throw new Error('还在处理中，稍等');
  if (!job.segments?.length) throw new Error('还没有逐字稿，不能整理纪要');
  job.versions = job.versions || [];
  const n = (job.versions.reduce((m, x) => Math.max(m, x.n || 0), 0)) + 1;
  const v = {
    id: 'v' + n + '-' + randomBytes(2).toString('hex'), n, createdAt: new Date().toISOString(),
    attendees: String(attendees || '').trim().slice(0, 500), focus: String(focus || '').trim().slice(0, 2000),
    speakers: { ...(job.speakers || {}) }, status: 'running', stage: 'AI 整理纪要中…', progress: 0, markdown: '', model: '', error: null, savedTo: [],
  };
  job.versions.push(v);
  job.attendees = v.attendees; job.focus = v.focus;   // 下次默认带上这次填的
  job.status = 'summarizing'; job.stage = `AI 整理第 ${n} 版纪要中…`; job.error = null; job.cancelled = false;
  save(job);
  runVersion(job, v).catch((e) => { v.status = 'error'; v.error = e.message; job.status = 'done'; job.stage = ''; save(job); });
  return v;
}
async function runVersion(job, v) {
  let transcript = transcriptBody(job);
  const notes = [];
  const model = sceneModel('minutes') || sceneModel('main') || '';
  const step = (stage, progress) => { v.stage = stage; v.progress = progress; job.stage = `第 ${v.n} 版：${stage}`; save(job); };
  try {
    // 先整场一次处理
    let first = null;
    try {
      step('AI 通读整场会议、整理纪要中…', 0.1);
      first = await llm(MINUTES_PROMPT(job, transcript, v), model);
    } catch (e) {
      if (!isContextError(e) || chunkTranscript(transcript).length < 2) throw e;
      notes.push('这个模型一次读不下整场会议，已改为分段提炼再汇总（细节可能比整场处理少；可在设置里给「会议纪要」换一个上下文更大的模型）');
    }
    if (first) {
      if (v.status === 'cancelled') return;
      if (first.truncated) notes.push(`纪要很长，续写 ${first.continued} 次后仍没写完，结尾可能不全；可以在整理要求里让它精简些再生成一版`);
      v.markdown = first.text; v.continued = first.continued || 0;
      v.model = (model || 'Claude Code 默认') + (resolveGateway().baseUrl && model ? '（经网关）' : '（经 Claude Code）');
      v.status = 'done'; v.stage = ''; v.progress = 1; v.notes = notes;
      return;
    }
    const parts = chunkTranscript(transcript);
    if (parts.length > 1) {
      // 先分段提炼要点，再把各段要点当成「逐字稿」交给汇总
      const pts = [];
      for (let i = 0; i < parts.length; i++) {
        if (v.status === 'cancelled') return;
        step(`AI 按你的要求提炼中（第 ${i + 1}/${parts.length} 段）…`, i / (parts.length + 1));
        const r = await llm(CHUNK_PROMPT(job, parts[i], i + 1, parts.length, v), model);
        if (r.truncated) notes.push(`第 ${i + 1} 段的提炼太长，续写后仍没写完，这一段可能有遗漏`);
        pts.push(`### 第 ${i + 1}/${parts.length} 段\n${r.text}`);
      }
      transcript = pts.join('\n\n');
      step('AI 汇总纪要中…', parts.length / (parts.length + 1));
    }
    const r = await llm(MINUTES_PROMPT(job, transcript, v, { fromPoints: parts.length > 1 }), model);
    if (v.status === 'cancelled') return;   // 生成途中取消了：结果不要了
    if (r.truncated) notes.push(`纪要很长，续写 ${r.continued} 次后仍没写完，结尾可能不全；可以在整理要求里让它精简些再生成一版`);
    const md = r.text;
    v.markdown = md;
    v.continued = r.continued || 0;
    v.model = (model || 'Claude Code 默认') + (resolveGateway().baseUrl && model ? '（经网关）' : '（经 Claude Code）');
    v.status = 'done'; v.stage = ''; v.progress = 1; v.notes = notes;
  } catch (e) {
    if (v.status !== 'cancelled') { v.status = 'error'; v.error = '生成纪要失败：' + e.message; }
  } finally {
    if (job.status === 'summarizing') { job.status = 'done'; job.stage = ''; }
    writeFiles(job); save(job);
  }
}
const versionOf = (job, vid) => (job.versions || []).find((x) => x.id === vid) || null;
const latestDone = (job) => [...(job.versions || [])].reverse().find((x) => x.status === 'done' && x.markdown) || null;
export function getVersion(job, vid) { return vid ? versionOf(job, vid) : latestDone(job); }
export function editVersion(job, vid, md) {
  const v = versionOf(job, vid); if (!v) throw new Error('找不到这一版纪要');
  if (v.status !== 'done') throw new Error('这一版还没生成完');
  v.markdown = String(md || '').slice(0, 500_000); v.editedAt = new Date().toISOString();
  writeFiles(job); save(job);
}
export function deleteVersion(job, vid) {
  const v = versionOf(job, vid); if (!v) throw new Error('找不到这一版纪要');
  if (v.status === 'running') throw new Error('这一版还在生成，先取消');
  job.versions = job.versions.filter((x) => x !== v);
  try { rmSync(join(jobDir(job), `纪要-第${v.n}版.md`), { force: true }); } catch {}
  writeFiles(job); save(job);
}
function writeFiles(job) {
  if (job.deleted) return;
  try {
    if (job.segments?.length) writeFileSync(join(jobDir(job), '逐字稿.md'), transcriptMarkdown(job));
    for (const v of job.versions || []) if (v.markdown) writeFileSync(join(jobDir(job), `纪要-第${v.n}版.md`), v.markdown);
  } catch {}
}
/** 旧数据（1.3.226 前：一份 job.minutes，自动生成）→ 版本列表；状态统一成「识别完成」 */
function normalize(job) {
  if (!job || job.versions) return job;
  job.versions = [];
  if (job.minutes) job.versions.push({ id: 'v1-old', n: 1, createdAt: job.createdAt, attendees: job.attendees || '', focus: job.focus || '', speakers: { ...(job.speakers || {}) }, status: 'done', markdown: job.minutes, model: job.minutesModel || '', error: null, savedTo: [] });
  if (job.status === 'error' && job.segments?.length) {   // 以前是「纪要生成失败」：识别其实成功了
    if (!job.minutes) job.versions.push({ id: 'v1-old', n: 1, createdAt: job.createdAt, attendees: job.attendees || '', focus: job.focus || '', speakers: { ...(job.speakers || {}) }, status: 'error', markdown: '', model: '', error: job.error, savedTo: [] });
    job.status = 'done'; job.error = null;
  }
  if (job.status === 'summarizing') job.status = 'done';   // 旧进程重启丢了
  delete job.minutes; delete job.minutesModel; delete job.saveTo;
  return job;
}

/**
 * 从磁盘读进来的任务还标着「识别中 / 整理中」：在内存里跑它的那个进程已经没了（myhi 重启 / 升级过），
 * 不改的话它永远卡在处理中——重新识别会被「还在处理中」挡住，只能重新上传。改成「被中断」，页面上可以直接重试
 */
function recoverInterrupted(job) {
  if (!job) return job;
  if (job.status === 'transcribing') {
    job.status = 'error'; job.stage = ''; job.progress = 0;
    job.error = '识别被中断了（myhi 重启过），录音还在，点「重新识别」继续';
  }
  if (job.status === 'summarizing') { job.status = 'done'; job.stage = ''; }
  for (const v of job.versions || []) if (v.status === 'running') { v.status = 'error'; v.stage = ''; v.error = '整理被中断了（myhi 重启过），可以重试'; }
  return job;
}

export function getJob(id) {
  if (_jobs.has(id)) return _jobs.get(id);
  if (!/^[\w-]+$/.test(id)) return null;
  for (const d of safeList(root())) {
    const p = join(root(), d, id, 'job.json');
    if (existsSync(p)) { try { const j = recoverInterrupted(normalize(JSON.parse(readFileSync(p, 'utf8')))); _jobs.set(id, j); return j; } catch {} }
  }
  return null;
}
const safeList = (dir) => { try { return readdirSync(dir).sort().reverse(); } catch { return []; } };
export function listJobs({ owner = null, all = false, limit = 40 } = {}) {
  const out = [];
  for (const d of safeList(root())) for (const id of safeList(join(root(), d))) {
    const cached = _jobs.get(id);
    const j = cached || (() => { try { return JSON.parse(readFileSync(join(root(), d, id, 'job.json'), 'utf8')); } catch { return null; } })();
    if (!j || (!all && j.owner !== owner)) continue;
    normalize(j);
    if (!cached) recoverInterrupted(j);
    out.push({ id: j.id, title: j.title, meetingDate: j.meetingDate, createdAt: j.createdAt, status: j.status, duration: j.duration, speakers: Object.keys(j.speakers || {}).length, versions: (j.versions || []).filter((x) => x.status === 'done').length });
    if (out.length >= limit) return out;
  }
  return out;
}
// ── 删除 / 过期清理（见 history-gc.js）。录音一起删 ──
export const isBusy = (job) => job?.status === 'transcribing' || job?.status === 'summarizing';
export function deleteJob(job) {
  if (!job) return false;
  if (isBusy(job)) throw new Error('这份纪要还在处理，先取消再删除');
  job.deleted = true;
  const ok = removeJobDir(root(), job);
  _jobs.delete(job.id);
  return ok;
}
export const purgeJobs = (days) => purgeOlderThan(root(), days, isBusy, (id) => _jobs.delete(id));
export function allJobIds({ owner = null, all = false } = {}) { return listJobs({ owner, all, limit: Infinity }).map((j) => j.id); }

/** 改发言人名字（不自动重生成纪要；已有版本保留各自当时的名字） */
export function renameSpeakers(job, map) {
  for (const [k, v] of Object.entries(map || {})) if (k in (job.speakers || {}) && String(v).trim()) job.speakers[k] = String(v).trim().slice(0, 30);
  writeFiles(job); save(job);
}
/** 取消：识别中 → 整个任务取消；整理纪要中 → 只取消正在生成的那一版 */
export function cancelJob(job) {
  if (job.status === 'transcribing') { job.cancelled = true; job.status = 'cancelled'; save(job); return; }
  if (job.status === 'summarizing') {
    for (const v of job.versions || []) if (v.status === 'running') { v.status = 'cancelled'; v.stage = ''; }
    job.status = 'done'; job.stage = ''; save(job);
  }
}
/** 保存到项目：<项目>/会议纪要/<日期>-<会议名>-纪要.md（选的那一版；多版时文件名带「第N版」）+ 逐字稿.md */
export function saveToProject(job, cwd, vid = null) {
  const base = resolve(cwd);
  if (!existsSync(base) || !statSync(base).isDirectory()) throw new Error('项目目录不存在：' + base);
  const dir = join(base, '会议纪要');
  mkdirSync(dir, { recursive: true });
  const stem = `${job.meetingDate}-${job.title}`.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80);
  const saved = [];
  const put = (name, text) => { const p = join(dir, name); if (!p.startsWith(base + sep)) return; writeFileSync(p, text); saved.push(p); };
  const v = getVersion(job, vid);
  if (vid && !v) throw new Error('找不到这一版纪要');
  if (v?.markdown) {
    const multi = (job.versions || []).filter((x) => x.status === 'done').length > 1;
    put(`${stem}-纪要${multi ? `（第${v.n}版）` : ''}.md`, v.markdown);
  }
  if (job.segments?.length) put(`${stem}-逐字稿.md`, transcriptMarkdown(job));
  if (v) v.savedTo = [...new Set([...(v.savedTo || []), ...saved.filter((p) => p.includes('-纪要'))])];
  job.savedTo = [...new Set([...(job.savedTo || []), ...saved])];
  save(job);
  return saved;
}
export { transcriptMarkdown as transcriptMd, fmtTime };
