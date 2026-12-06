#!/usr/bin/env node
/**
 * 盘中盯盘：交易日收盘前的时间窗里，按固定频率查行情，当日涨跌幅穿过阈值就发一封信。
 *
 * 为什么和 tools/check-alerts.mjs 分开：
 *   基金的「区间最大跌幅」是回看历史极值，一天算一次足够，去重靠 state 文件；
 *   这个要的是**当下这一刻**的价格，能用的窗口只有收盘前半小时，查询频率按分钟算。
 *   两者的数据源（基金净值 / 实时盘口）、节奏、失败处理都不一样，混在一个脚本里
 *   只会互相拖累——盯盘挂了不该影响净值告警，反过来也一样。
 *
 * 用法：
 *   node tools/stock-watch.mjs               按 data/stocks.json 循环盯到收盘
 *   node tools/stock-watch.mjs --once        只查一次就退出（云函数 / Actions 调用）
 *   node tools/stock-watch.mjs --dry-run     只算不发信（调到阈值了也不发）
 *   node tools/stock-watch.mjs --mail-test   只发一封测试信，验本机到 QQ 邮箱的通道
 *   node tools/stock-watch.mjs --force       忽略阶梯记忆，每次命中都发
 *   node tools/stock-watch.mjs --code=600519 --interval=30
 *
 * 数据源：东方财富 push2（JSON，一次可查多只，字段带小数位和时间戳）。
 *   - 降级：腾讯 qt.gtimg.cn（GBK，用 TextDecoder 解），东财偶尔抽风时接得上。
 *   - 新鲜度用接口自带的时间戳判断，不维护节假日日历：休市那天时间戳还停在上个交易日，
 *     一眼就能看出来，比一张要年年更新的节假日表可靠。
 *
 * 配置在 data/stocks.json。邮件复用 tools/mailer.mjs 和已有的 QQ 邮箱环境变量：
 *   QQ_SMTP_USER / QQ_SMTP_PASS / ALERT_TO。本地跑就写进 .env.local（已 gitignore）。
 */

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = path.join(ROOT, 'data/stocks.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36';

/* ---------- 北京时间 ---------- */
/* 服务器在 UTC，配置里写的是北京时间。统一用「毫秒 + 8 小时」再读 UTC 字段，
 * 比给每个 new Date() 算偏移省事，也不会被宿主时区（GitHub runner 是 UTC）带偏。 */
const CST = 8 * 3_600_000;
const cst = (ms) => new Date(ms + CST);
const p2 = (n) => String(n).padStart(2, '0');
const hhmmss = (ms) => {
  const d = cst(ms);
  return `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
};
const dateKey = (ms) => {
  const d = cst(ms);
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
};
const minutesOfDay = (ms) => {
  const d = cst(ms);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
const parseHM = (s) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) throw new Error(`时间要写成 HH:MM：${s}`);
  return Number(m[1]) * 60 + Number(m[2]);
};

/* ---------- 参数 ---------- */
function parseArgs(argv) {
  const o = { once: false, dry: false, force: false, code: '', interval: 0, verbose: false, ignoreFresh: false, mailTest: false };
  for (const a of argv.slice(2)) {
    if (a === '--once') o.once = true;
    else if (a === '--dry-run') o.dry = true;
    else if (a === '--force') o.force = true;
    else if (a === '--mail-test') o.mailTest = true;
    else if (a === '--ignore-fresh') o.ignoreFresh = true;
    else if (a === '--verbose' || a === '-v') o.verbose = true;
    else if (a.startsWith('--code=')) o.code = a.slice(7).trim();
    else if (a.startsWith('--interval=')) o.interval = Number(a.slice(11)) || 0;
    else if (a === '--help' || a === '-h') { console.log('用法见文件头注释'); process.exit(0); }
    else throw new Error(`不认识的参数：${a}`);
  }
  return o;
}

/* ---------- .env.local ---------- */
/* Secrets 只在 Actions 里有，本地跑就得有个地方放授权码。
 * 先读文件、再让真实环境变量覆盖——这样临时 export 一个值能盖掉文件里的旧值。 */
async function loadDotEnv() {
  const p = path.join(ROOT, '.env.local');
  if (!existsSync(p)) return;
  for (const line of (await readFile(p, 'utf8')).split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m || process.env[m[1]] != null) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
  }
}
const env = (k) => String(process.env[k] || '').trim();

/* ---------- 配置 ---------- */
async function loadConfig() {
  const cfg = JSON.parse((await readFile(CONFIG, 'utf8')).replace(/^\uFEFF/, ''));
  if (!Array.isArray(cfg.watch) || !cfg.watch.length) throw new Error('data/stocks.json 的 watch 不能为空');
  for (const w of cfg.watch) {
    if (!w.code) throw new Error('每只股票都要有 code');
    const up = Number(w.risePct) || 0;
    const down = Number(w.dropPct) || 0;
    const pa = Number(w.priceAbove) || 0;
    const pb = Number(w.priceBelow) || 0;
    if (!(up > 0) && !(down > 0) && !(pa > 0) && !(pb > 0)) {
      throw new Error(`${w.code} 什么都没配：risePct / dropPct / priceAbove / priceBelow 至少给一个`);
    }
  }
  cfg.session = cfg.session || {};
  return cfg;
}

/* ---------- 交易所前缀 ---------- */
/* 交易所前缀。ETF / LOF 也走这套：沪市 51/52/56/58 段（5 开头），深市 15/16/18 段（1 开头），
 * 场內基金和股票在行情接口里是同一套字段，涨跌幅同样按二级市场成交价算。 */
function secidOf(code) {
  const c = String(code).trim();
  if (!/^\d{6}$/.test(c)) throw new Error(`代码要 6 位数字：${code}`);
  if (c.startsWith('6') || c.startsWith('9') || c.startsWith('5')) return `1.${c}`; // 沪市（含 688 科创、900 B 股、51x ETF）
  if (c.startsWith('4') || c.startsWith('8')) return `0.${c}`; // 北交所
  if (c.startsWith('0') || c.startsWith('1') || c.startsWith('2') || c.startsWith('3')) return `0.${c}`; // 深市（含 300 创业、1xx 基金、200 B 股）
  throw new Error(`认不出这个代码属于哪个市场：${code}`);
}
const tencentOf = (code) => {
  const c = String(code).trim();
  if (c.startsWith('6') || c.startsWith('9') || c.startsWith('5')) return `sh${c}`;
  if (c.startsWith('4') || c.startsWith('8')) return `bj${c}`;
  return `sz${c}`;
};

/* ---------- 行情 ---------- */
const FIELDS = 'f1,f2,f3,f5,f6,f12,f14,f15,f16,f17,f18,f124';
const dash = (v) => v == null || v === '-' || v === '';

async function fetchEastmoney(codes) {
  const ids = codes.map(secidOf).join(',');
  const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?secids=${ids}&fields=${FIELDS}&_=${Date.now()}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', Referer: 'https://quote.eastmoney.com/' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`东财 HTTP ${res.status}`);
  const j = await res.json();
  const diff = j?.data?.diff;
  if (!Array.isArray(diff) || !diff.length) throw new Error('东财返回里没有 data.diff（代码可能不存在或已退市）');
  return diff.map((x) => {
    /* 小数位在 f1，不是 f152。股票 f1=2（151.30），场内基金 f1=3（1.510），
     * 用错了就差一个数量级——茅台恰好两者都是 2，所以只有 ETF 会露馅。
     * f2/f15/f16/f17/f18 都是「乘过 10^f1」的整数，一律还原成元。
     * f3 要注意：东财给的是**百分数的 100 倍**（1.89% 返回 189），除以 10000 才是小数 0.0189，
     * 和页面里 ret 的口径一致；腾讯那边给的就是百分数（1.89），除以 100。两边都归一到小数，
     * 后面 judge / 显示只要认一个单位，不会再出现「+189%」这种离谱数字。
     * 停牌或未开盘时这些字段会变成 '-'，一律转 null，别让 NaN 混进比较。 */
    const scale = 10 ** (Number(x.f1) || 2);
    const px = (v) => (dash(v) ? null : Number(v) / scale);
    return {
      code: String(x.f12 || ''),
      name: String(x.f14 || '').trim(),
      price: px(x.f2),
      pct: dash(x.f3) ? null : Number(x.f3) / 10000,
      high: px(x.f15),
      low: px(x.f16),
      open: px(x.f17),
      prev: px(x.f18),
      volume: dash(x.f5) ? null : Number(x.f5),
      amount: dash(x.f6) ? null : Number(x.f6),
      ts: Number(x.f124) > 0 ? Number(x.f124) * 1000 : null,
      digits: Number(x.f1) || 2,
      source: 'eastmoney',
    };
  });
}

/* 降级通道。腾讯当年是最稳的，但返回是 GBK 的 `v_sh600519="..."` 一行一只，字段靠位置，
 * 所以只在东财失败时用，解析错误也当成失败——宁可不报，不能报错数。 */
async function fetchTencent(codes) {
  const q = codes.map(tencentOf).join(',');
  const res = await fetch(`https://qt.gtimg.cn/q=${q}&_=${Date.now()}`, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`腾讯 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const text = new TextDecoder('gbk').decode(buf);
  const out = [];
  for (const line of text.split(';')) {
    const m = /v_([a-z]{2}\d{6})="([^"]*)"/.exec(line);
    if (!m) continue;
    const f = m[2].split('~');
    if (f.length < 33) continue;
    const n = (i) => (f[i] === '' ? null : Number(f[i]));
    out.push({
      code: f[2],
      name: f[1],
      price: n(3),
      prev: n(4),
      open: n(5),
      high: n(33),
      low: n(34),
      pct: n(32) == null ? null : n(32) / 100,
      volume: n(6),
      amount: n(37) == null ? null : n(37) * 1e4, // 腾讯成交额单位是万元
      ts: f[30] && /^\d{14}$/.test(f[30])
        ? Date.parse(`${f[30].slice(0, 4)}-${f[30].slice(4, 6)}-${f[30].slice(6, 8)}T${f[30].slice(8, 10)}:${f[30].slice(10, 12)}:${f[30].slice(12, 14)}+08:00`)
        : null,
      /* 腾讯不给小数位字段，但从报价字符串本身能数出来：1.510 就是 3 位 */
      digits: (String(f[3]).split('.')[1] || '').length || 2,
      source: 'tencent',
    });
  }
  if (!out.length) throw new Error('腾讯返回解析不出任何一只');
  return out;
}

async function fetchQuotes(codes) {
  try {
    return { rows: await fetchEastmoney(codes), source: '东财' };
  } catch (e) {
    const rows = await fetchTencent(codes);
    return { rows, source: `腾讯（东财失败：${e.message}）` };
  }
}

/* ---------- 新鲜度 ---------- */
/* 三个档：休市 / 数据滞后 / 正常。
 * 休市没法从日历判断（调休、临时休市都可能），但行情时间戳会一直停在上个交易日，
 * 差出四小时以上基本就是没开市。5 分钟到 4 小时之间是「开了市但数据没跟上」，
 * 这种情况用旧价判断会发出假的「已跌破」，宁可跳过并在日志里喊一声。 */
export function freshness(q, nowMs) {
  if (!q.ts) return { ok: true, note: '' };
  const age = nowMs - q.ts;
  if (age > 4 * 3_600_000) return { ok: false, why: 'closed', note: `行情停在 ${dateKey(q.ts)} ${hhmmss(q.ts)}，今天没开市` };
  if (age > 5 * 60_000) return { ok: false, why: 'stale', note: `行情滞后 ${Math.round(age / 60000)} 分钟（${hhmmss(q.ts)}），本次跳过` };
  return { ok: true, note: '' };
}

/* ---------- 阈值判断 ---------- */
/* 状态只活在进程里：这个脚本是「一次盯盘会话」，不是常驻服务。
 * 每天 14:30 启动一个新进程，昨天的记忆清零正是想要的——开盘就重新算。
 * 阶梯的用意和基金告警一样：3% 的线一旦踩上，不设台阶就会每分钟一封信。 */
/* 0.03 * 100 在浮点里是 3.0000000000000004，拿来和「上次 3.0 + 台阶 1.0」比会差一丝，
 * 边界那次就可能该报不报。存和比之前先round 到两位，误差不再累积。 */
const r2 = (x) => Math.round(x * 100) / 100;

export function judge(q, rule, st, stepDefault, force) {
  const hits = [];
  const up = Number(rule.risePct) || 0;
  const down = Number(rule.dropPct) || 0;
  const pa = Number(rule.priceAbove) || 0;
  const pb = Number(rule.priceBelow) || 0;
  const step = Number(rule.step) > 0 ? Number(rule.step) : stepDefault;

  if (q.pct != null) {
    const pct = r2(q.pct * 100);
    if (up > 0 && pct >= up) {
      if (force || st.up == null || pct >= r2(st.up + step)) {
        hits.push({ dir: 'up', threshold: up, value: pct, prev: st.up });
        st.up = pct; // 只有真发了才推进台阶
      }
      /* 越线但没走够台阶时**不动** st.up：它记的是「上次通知到多高」，
       * 不是「上次看到多高」。若每次检查都跟着更新，尾盘慢慢爬 0.5% 的行情
       * 会永远差一个台阶，从越线到收盘一封都发不出来。 */
    } else {
      st.up = null; // 回到阈值以内就清掉，下次重新越线还能报
    }

    if (down > 0 && pct <= -down) {
      if (force || st.down == null || pct <= r2(st.down - step)) {
        hits.push({ dir: 'down', threshold: down, value: pct, prev: st.down });
        st.down = pct;
      }
    } else {
      st.down = null;
    }
  }

  if (q.price != null) {
    if (pa > 0 && q.price >= pa) {
      if (force || st.above == null) hits.push({ dir: 'above', threshold: pa, value: q.price, prev: st.above });
      st.above = q.price;
    } else st.above = null;

    if (pb > 0 && q.price <= pb) {
      if (force || st.below == null) hits.push({ dir: 'below', threshold: pb, value: q.price, prev: st.below });
      st.below = q.price;
    } else st.below = null;
  }

  return hits;
}

/* ---------- 文案 ---------- */
const DIR_WORD = { up: '涨', down: '跌', above: '触及', below: '跌破' };
const money = (v) => {
  if (v == null) return '—';
  if (v >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(2)} 万`;
  return v.toFixed(0);
};
const fixed = (v, n = 2) => (v == null ? '—' : v.toFixed(n));

/* 行情时间要带日期。只写时刻的话，补跑、休市演练、或接口给的是上一交易日快照时，
 * 收到信的人会默认它是「现在」的价格——这也是最后一次演练暴露出来的问题：正文写着
 * 16:11:37，其实是 12-04 的收盘快照。日期不是今天就明确标出来。 */
export function tsText(ms, nowMs) {
  if (!ms) return '—';
  const day = dateKey(ms);
  const same = day === dateKey(nowMs);
  return `${day.slice(5)} ${hhmmss(ms)}${same ? '' : '（非当日）'}`;
}

function buildContent(hit, q, ctx) {
  const head = `${q.name} ${q.code}`;
  const d = q.digits || 2;
  let title;
  let headline;
  if (hit.dir === 'up' || hit.dir === 'down') {
    /* 方向已经用「涨 / 跌」说清楚了，数字再带正负号就成了「跌 -3.13%」这种双重否定。
     * 幅度一律取绝对值，符号交给动词。 */
    const mag = Math.abs(hit.value);
    title = `⚠️ ${head} 当日${DIR_WORD[hit.dir]} ${mag.toFixed(2)}%（现价 ${fixed(q.price, d)}）`;
    headline = `当日${DIR_WORD[hit.dir]}幅 <b>${mag.toFixed(2)}%</b>，阈值 ${hit.dir === 'up' ? '+' : '-'}${hit.threshold.toFixed(2)}%，已超出 ${(mag - hit.threshold).toFixed(2)} 个百分点`;
  } else {
    title = `⚠️ ${head} ${DIR_WORD[hit.dir]} ${hit.threshold.toFixed(d)}（现价 ${fixed(q.price, d)}）`;
    headline = `现价 <b>${fixed(q.price, d)}</b>，设定的${hit.dir === 'above' ? '上破' : '下破'}价 ${hit.threshold.toFixed(d)}`;
  }

  const rows = [
    ['现价', fixed(q.price, d)],
    ['昨收', fixed(q.prev, d)],
    ['当日涨跌', q.pct == null ? '—' : `${q.pct >= 0 ? '+' : ''}${(q.pct * 100).toFixed(2)}%`],
    ['今日最高 / 最低', `${fixed(q.high, d)} / ${fixed(q.low, d)}`],
    ['今开', fixed(q.open, d)],
    ['成交额', money(q.amount)],
    ['行情时间', tsText(q.ts, ctx.now)],
    ['距收盘', ctx.leftMin > 0 ? `约 ${ctx.leftMin} 分钟` : '已收盘'],
  ];
  if (hit.prev != null) {
    rows.push(['上次提醒', `${Number(hit.prev).toFixed(2)}${hit.dir === 'up' || hit.dir === 'down' ? '%' : ''}`]);
  }

  const text = [
    `${head}`,
    headline.replace(/<[^>]+>/g, ''),
    '',
    ...rows.map(([k, v]) => `${k}：${v}`),
    '',
    `数据源：${ctx.source}　仅供个人参考，不构成投资建议。`,
  ].join('\n');

  const trs = rows.map(([k, v]) => `      <tr><td style="padding:6px 14px 6px 0;color:#666">${k}</td><td style="padding:6px 0;font-variant-numeric:tabular-nums">${v}</td></tr>`).join('\n');
  const html = `<div style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;color:#222;font-size:14px">
  <p style="margin:0 0 4px;font-size:16px"><b>${head}</b></p>
  <p style="margin:0 0 14px">${headline}</p>
  <table style="border-collapse:collapse;font-size:13px">${trs}</table>
  <p style="margin:14px 0 0;color:#999;font-size:12px">数据源：${ctx.source}　仅供个人参考，不构成投资建议。</p>
</div>`;

  return { title, text, html };
}

/* ---------- 发送 ---------- */
async function send(content, cfg) {
  const emailOn = cfg.notify?.email?.enabled !== false;
  const hookOn = cfg.notify?.webhook?.enabled === true;
  const done = [];

  if (emailOn) {
    const user = env('QQ_SMTP_USER') || env('SMTP_USER');
    const pass = env('QQ_SMTP_PASS') || env('SMTP_PASS');
    const to = env('ALERT_TO') || cfg.notify?.email?.to || user;
    if (!user || !pass || !to) {
      console.log('  ⚠ 没配 QQ_SMTP_USER / QQ_SMTP_PASS / ALERT_TO，只在终端输出');
    } else {
      const { sendMail } = await import('./mailer.mjs');
      const r = await sendMail({
        host: env('SMTP_HOST') || 'smtp.qq.com',
        port: Number(env('SMTP_PORT')) || 465,
        secure: env('SMTP_SECURE') !== '0',
        user, pass,
        from: user,
        fromName: '理财看板·盘中',
        to,
        subject: content.title,
        text: content.text,
        html: content.html,
      });
      done.push(`邮件 → ${r.to.join(', ')}`);
    }
  }

  if (hookOn) {
    const url = env('WEBHOOK_URL') || cfg.notify?.webhook?.url;
    if (!url) throw new Error('webhook 开了但没有 url');
    const type = cfg.notify?.webhook?.type || 'generic';
    const body = type === 'wecom'
      ? { msgtype: 'markdown', markdown: { content: `**${content.title}**\n${content.text}` } }
      : type === 'dingtalk'
        ? { msgtype: 'markdown', markdown: { title: content.title, text: `### ${content.title}\n\n${content.text.replace(/\n/g, '\n\n')}` } }
        : type === 'feishu'
          ? { msg_type: 'text', content: { text: `${content.title}\n${content.text}` } }
          : { source: 'finance-dashboard', kind: 'stock-alert', title: content.title, text: content.text, html: content.html, at: new Date().toISOString() };
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`webhook HTTP ${res.status}`);
    done.push(`webhook ${type}`);
  }

  return done;
}

/* ---------- 时间窗 ---------- */
export function windowState(nowMs, s) {
  const start = parseHM(s.start || '14:30');
  const end = parseHM(s.end || '15:00');
  const cur = minutesOfDay(nowMs);
  if (cur < start) return { at: 'before', waitMs: (start - cur) * 60_000 - (cst(nowMs).getUTCSeconds() * 1000) };
  if (cur >= end) return { at: 'after' };
  return { at: 'inside', leftMin: end - cur };
}

/* ---------- 一次检查 ---------- */
async function cycle(cfg, opts, state, first) {
  const codes = cfg.watch.map((w) => String(w.code).trim());
  const now = Date.now();
  const leftMin = Math.max(0, parseHM(cfg.session?.end || '15:00') - minutesOfDay(now));

  let rows;
  let source;
  try {
    ({ rows, source } = await fetchQuotes(codes));
  } catch (e) {
    console.log(`${hhmmss(now)} ✗ 行情拉取失败：${e.message}`);
    return { ok: false, fired: 0 };
  }

  if (first) {
    console.log(`数据源：${source}　盯 ${codes.length} 只　${cfg.session?.start || '14:30'}–${cfg.session?.end || '15:00'} 每 ${opts.interval || cfg.session?.intervalSec || 60} 秒`);
    console.log('');
    console.log('  时间       代码     名称              现价        当日       阈值        行情时间');
    console.log('  ' + '─'.repeat(78));
  }

  let fired = 0;
  for (const w of cfg.watch) {
    const code = String(w.code).trim();
    const q = rows.find((r) => r.code === code);
    if (!q) {
      console.log(`${hhmmss(now)} ✗ ${code} 没查到`);
      continue;
    }
    if (q.price == null) {
      console.log(`${hhmmss(now)} · ${code} ${q.name} 停牌或无成交（现价为空）`);
      continue;
    }

    const fresh = freshness(q, now);
    if (!fresh.ok && !opts.ignoreFresh) {
      console.log(`${hhmmss(now)} · ${code} ${q.name} ${fresh.note}`);
      continue;
    }

    const rule = { ...w };
    const st = state.get(code) || { up: null, down: null, above: null, below: null };
    state.set(code, st);
    const hits = judge(q, rule, st, Number(cfg.step) || 1, opts.force);

    const pctTxt = q.pct == null ? '  —  ' : `${q.pct >= 0 ? '+' : ''}${(q.pct * 100).toFixed(2)}%`.padStart(7);
    const thr = [w.risePct && `+${w.risePct}`, w.dropPct && `-${w.dropPct}`].filter(Boolean).join('/') || '—';
    const flags = hits.map((h) => (h.dir === 'up' ? '★涨' : h.dir === 'down' ? '★跌' : h.dir === 'above' ? '★破上' : '★破下')).join('');
    console.log(`${hhmmss(now)}  ${code}  ${padName(q.name)}  ${fixed(q.price, q.digits || 2).padStart(8)}  ${pctTxt}  ${thr.padEnd(8)} ${flags}  ${q.ts ? hhmmss(q.ts) : '—'}`);

    for (const hit of hits) {
      const content = buildContent(hit, q, { source, leftMin, now });
      console.log(`\n  ${content.title}`);
      console.log(content.text.split('\n').map((l) => '    ' + l).join('\n'));
      if (opts.dry) {
        console.log('    （dry-run：没有发信）\n');
      } else {
        try {
          const done = await send(content, cfg);
          console.log(done.length ? `    ✓ 已通知：${done.join('、')}\n` : '');
        } catch (e) {
          console.log(`    ✗ 通知失败：${e.message}\n`);
        }
      }
      fired++;
    }
  }
  return { ok: true, fired };
}

/* 中文名按显示宽度补空格，否则一排下来列全歪 */
function padName(s) {
  let w = 0;
  for (const ch of s) w += /[\u4e00-\u9fa5\uff00-\uffef]/.test(ch) ? 2 : 1;
  const target = 18;
  return s + ' '.repeat(Math.max(0, target - w));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- 入口 ---------- */
async function main() {
  const opts = parseArgs(process.argv);
  await loadDotEnv();
  const cfg = await loadConfig();

  /* --mail-test：只验通道，不碰行情。休市时用 --force 硬发会拿几天前的收盘价编一封
   * 「跌 3%」出来，收信的人分不清是真事还是测试，所以测试信的内容和告警完全分开。 */
  if (opts.mailTest) {
    if (!env('QQ_SMTP_USER') || !env('QQ_SMTP_PASS') || !env('ALERT_TO')) {
      console.log('✗ .env.local 里的 QQ_SMTP_USER / QQ_SMTP_PASS / ALERT_TO 还没填全，发不了信');
      process.exitCode = 1;
      return;
    }
    const content = {
      title: '【理财看板·盘中】邮件通道测试',
      text: [
        '收到这封说明本机到 QQ 邮箱的通道配好了，盘中盯盘触发时会用同一条通道发信。',
        '',
        '这条不是告警。阈值判断的触发条件与基金告警一致：越线报一次，再走 step 个点才重报。',
      ].join('\n'),
      html: `<div style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;color:#222;font-size:14px">
  <p style="margin:0 0 10px">收到这封说明本机到 QQ 邮箱的通道配好了，盘中盯盘触发时会用同一条通道发信。</p>
  <p style="margin:0;color:#888;font-size:12px">这条不是告警。仅供个人参考，不构成投资建议。</p>
</div>`,
    };
    const done = await send(content, cfg);
    console.log(done.length ? `✓ 测试信已发出：${done.join('、')}` : '✗ 没发出去');
    return;
  }

  /* 命令行覆盖配置，方便临时试一只别的票，不用改文件 */
  if (opts.code) {
    cfg.watch = [{ ...cfg.watch[0], code: opts.code }];
  }
  if (opts.interval) cfg.session.intervalSec = opts.interval;

  /* --once：只查一次。云函数 / Actions 这类「外部定时器每次拉起一个进程」的用法走这条路，
   * 阶梯记忆自然拿不到（进程结束就没了），所以要么靠外部频率控制，要么接受重复发。 */
  if (opts.once) {
    const state = new Map();
    const r = await cycle(cfg, opts, state, true);
    console.log('');
    console.log(r.fired ? `本次命中 ${r.fired} 条` : '本次无告警');
    if (!r.ok) process.exitCode = 1;
    return;
  }

  const state = new Map();
  let first = true;
  let totalFired = 0;
  let consecutiveFail = 0;

  const stop = () => {
    console.log(`\n${hhmmss(Date.now())} 收工，本次会话共命中 ${totalFired} 条`);
    process.exit(0);
  };
  process.on('SIGINT', stop);

  while (true) {
    const w = windowState(Date.now(), cfg.session);
    if (w.at === 'after') break;
    if (w.at === 'before') {
      console.log(`${hhmmss(Date.now())} 还没到 ${cfg.session.start}，等 ${Math.round(w.waitMs / 60000)} 分钟`);
      await sleep(Math.max(1000, Math.min(w.waitMs, 600_000)));
      continue;
    }

    const r = await cycle(cfg, opts, state, first);
    first = false;
    totalFired += r.fired;
    consecutiveFail = r.ok ? 0 : consecutiveFail + 1;

    /* 连续拉不到行情就别死扛：尾盘半小时的窗口很贵，一直失败说明接口或网络有问题，
     * 继续空转只会把日志刷满，不如停下来让人看见。 */
    if (consecutiveFail >= 5) {
      console.log('连续 5 次拉不到行情，停止盯盘');
      process.exitCode = 1;
      break;
    }

    const after = windowState(Date.now(), cfg.session);
    if (after.at === 'after') break;
    await sleep((Number(cfg.session.intervalSec) || 60) * 1000);
  }

  console.log(`\n${hhmmss(Date.now())} 收盘，本次会话共命中 ${totalFired} 条`);
}

/* 直接执行才跑 main()。这样 `import { judge } from './stock-watch.mjs'` 不会连带把盯盘跑起来，
 * 阶梯逻辑可以单独断言——这段是「会不会每分钟刷一封信」的命门，值得单测。 */
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((e) => {
    console.error(`✗ ${e.message}`);
    process.exitCode = 1;
  });
}
