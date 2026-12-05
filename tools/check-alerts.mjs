/* 阈值告警 —— 区间涨跌幅超过设定值就发邮件（可选 webhook）
 *
 * 涨跌两个方向对称：`dropPct` 管跌，`risePct` 管涨，各自配阈值、各自记状态。
 * 不是把跌幅取反——「低点 → 之后的高点」的涨幅（mru）和「跌幅取负」在窗口里
 * 先跌后涨的曲线上完全是两个数。
 *
 * 用法：
 *   node tools/check-alerts.mjs                正常跑一遍（命中就发信）
 *   node tools/check-alerts.mjs --dry-run      只算不发、不写状态，用来调阈值
 *   node tools/check-alerts.mjs --force        忽略「已经通知过」的状态，全部重发一次
 *   node tools/check-alerts.mjs --mail-test    只发一封测试信，验证授权码配对了没有
 *
 * 为什么要一个状态文件：定时任务每个交易日都跑，条件一旦成立会连着好几天成立。
 * 每次重发就是刷屏，人会先把通知静音、然后彻底不看。所以记下「上次通知到多深」，
 * 只有**继续朝同方向再走 step 个百分点**才再发；回到阈值以内就清掉，下次重新越线再报。
 *
 * 配置在 data/alerts.json，状态在 data/alert-state.json（由 Action 自动提交回仓库）。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { fetchTrendRetry, mapLimit } from './fund-nav.mjs';
import { sendMail } from './mailer.mjs';

const require = createRequire(import.meta.url);
const NavMath = require('../js/nav-math.js');
const HT = require('../js/holdings-table.js');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = join(ROOT, 'data', 'alerts.json');
const STATE = join(ROOT, 'data', 'alert-state.json');
const HOLDINGS = join(ROOT, 'data', 'holdings.md');

/* 复权曲线多留几天再切窗口：drawdown 内部还要按日期回溯，刚好够 N 天会让窗口起点漂一天 */
const CURVE_PAD = 20;

const argv = process.argv.slice(2);
const FLAG = (name) => argv.includes('--' + name);

const pct = (v) => (v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(2) + '%');
const dropPct = (v) => '-' + (v * 100).toFixed(2) + '%';
const upPct = (v) => '+' + (v * 100).toFixed(2) + '%';
const DIR = { down: { word: '跌', color: '#199e4a' }, up: { word: '涨', color: '#c62828' } };
/* 状态里存百分数、保留两位，比较时不会被浮点尾巴恶心到 */
const round2 = (ratio) => Math.round(ratio * 10000) / 100;

/* 等宽终端里中文占两格，String.padStart 只数字符数，一排中文名字下来列就歪了。
 * 自己按显示宽度补空格，表格才对得齐。 */
function width(s) {
  let w = 0;
  for (const ch of String(s)) w += /[\u1100-\u115f\u2e80-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  return w;
}
const padR = (s, n) => String(s) + ' '.repeat(Math.max(0, n - width(s)));
const padL = (s, n) => ' '.repeat(Math.max(0, n - width(s))) + String(s);

/* ---------- 读配置 ---------- */

async function readConfig() {
  let raw;
  try {
    raw = await readFile(CONFIG, 'utf8');
  } catch {
    throw new Error('读不到 data/alerts.json');
  }
  let cfg;
  try {
    /* 记事本 / PowerShell 存 UTF-8 常带 BOM，JSON.parse 不认，报的是
     * 「Unexpected token ''」这种看不懂的错。删掉再解析 */
    cfg = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error('data/alerts.json 不是合法 JSON：' + err.message);
  }

  const window = Number(cfg.window);
  const step = Number(cfg.step);
  if (!(window > 0)) throw new Error('window 必须是正数（窗口天数）');
  if (!(step > 0)) throw new Error('step 必须是正数（再跌多少个百分点才重复通知）');
  if (!Array.isArray(cfg.rules) || !cfg.rules.length) throw new Error('rules 不能为空');

  for (const r of cfg.rules) {
    if (!r.code) throw new Error('每条规则都要有 code（具体 6 位代码，或 "*" 表示全部持仓）');
    /* 涨跌两个方向都是可选的，但至少得给一个——否则这条规则等于什么也没配，
     * 留在文件里只会让人以为「配了却没生效」 */
    const down = Number(r.dropPct) || 0;
    const up = Number(r.risePct) || 0;
    if (!(down > 0) && !(up > 0)) {
      throw new Error(`规则 ${r.code} 至少要配一个正数阈值：dropPct（跌）或 risePct（涨）`);
    }
    if (r.dropPct != null && !(down > 0)) throw new Error(`规则 ${r.code} 的 dropPct 必须是正数`);
    if (r.risePct != null && !(up > 0)) throw new Error(`规则 ${r.code} 的 risePct 必须是正数`);
  }
  return { window, step, rules: cfg.rules, notify: cfg.notify || {} };
}

/* ---------- 规则落到基金上 ----------
 * 一只基金只认一条规则：写了具体代码的优先，没有具体规则的走 "*"。
 * 不叠着算——同一只基金同时命中「全部跌 10%」和「这只跌 20%」，会收到两封说同一件事的信。 */
function resolveTargets(cfg, holdingCodes, catOf) {
  const specific = new Map();
  for (const r of cfg.rules) {
    const code = String(r.code).trim();
    if (code !== '*') specific.set(code, r);
  }
  const fallback = cfg.rules.find((r) => String(r.code).trim() === '*') || null;

  const codes = new Set([...holdingCodes, ...specific.keys()]);
  const out = [];
  for (const code of codes) {
    const rule = specific.get(code) || fallback;
    if (!rule) continue;
    const down = Number(rule.dropPct) || 0;
    const up = Number(rule.risePct) || 0;
    out.push({
      code,
      cat: catOf[code] || '',
      window: Number(rule.window) > 0 ? Number(rule.window) : cfg.window,
      /* 0 / 不填 = 这个方向不盯 */
      dropPct: down > 0 ? down : null,
      risePct: up > 0 ? up : null,
      inHoldings: holdingCodes.includes(code),
    });
  }
  return out;
}

/* ---------- 状态：上次通知到多深 ---------- */

async function readState() {
  try {
    const s = JSON.parse((await readFile(STATE, 'utf8')).replace(/^\uFEFF/, ''));
    /* 旧格式的键是 code|window|dropPct（没有方向），在新规则下永远匹配不上。
     * 留着只会让状态文件里堆一堆看不懂的行，读的时候就丢掉，
     * 下次写回自然把它们清理掉 */
    const rules = {};
    for (const [k, v] of Object.entries(s.rules || {})) {
      const p = k.split('|');
      if (p.length === 4 && (p[2] === 'down' || p[2] === 'up')) rules[k] = v;
    }
    return { updatedAt: s.updatedAt || null, rules };
  } catch {
    /* 状态文件坏了就当空的：宁可多报一次，也不能因为读不出来就静默不再报 */
    return { updatedAt: null, rules: {} };
  }
}

/* 键里带上方向、阈值和窗口：涨和跌是两件事，各自记各自的进度；
 * 改了阈值，旧记录也不该再压着新规则不说话 */
const stateKey = (code, window, dir, threshold) => `${code}|${window}|${dir}|${threshold}`;

/* 从环境变量取字符串，顺手去掉首尾空白。
 *
 * GitHub Secrets 里贴进去的值很容易带上换行或空格（授权码一般是从网页上选复制的，
 * 拖一下尾巴就多一个换行）。而 SMTP 对授权码是逐字符比对的，多一个空格就 535，
 * 报错只说「认证失败」，看不出是空白字符作祟——这种坑能提前挡掉就挡掉。 */
function envStr(name) {
  return String(process.env[name] || '').trim();
}

/* SMTP 主机默认 smtp.qq.com:465（SSL）。用环境变量能改，一是为了本地测试接到假服务器上，
 * 二是哪天换企业邮箱 / 163，不用改代码。SMTP_SECURE=0 表示明文（只有本地测试会这么用）。 */
function smtpOpts() {
  const o = {};
  if (process.env.SMTP_HOST) o.host = process.env.SMTP_HOST;
  if (process.env.SMTP_PORT) o.port = Number(process.env.SMTP_PORT);
  if (process.env.SMTP_SECURE === '0') o.secure = false;
  return o;
}

/* ---------- 发信 ---------- */

function buildContent(fired, skipped, meta) {
  const n = fired.length;                       /* 信号条数：一只基金可能涨跌各一条 */
  const nFunds = new Set(fired.map((x) => x.code)).size;
  const nDown = fired.filter((x) => x.dir === 'down').length;
  const nUp = n - nDown;

  let title;
  if (n === 1) {
    const x = fired[0];
    title = `⚠️ ${x.name} 近 ${x.window} 天${DIR[x.dir].word} ${(x.value * 100).toFixed(2)}%`;
  } else if (!nUp) {
    title = `⚠️ ${nFunds} 只基金近 ${meta.window} 天跌超阈值`;
  } else if (!nDown) {
    title = `⚠️ ${nFunds} 只基金近 ${meta.window} 天涨超阈值`;
  } else {
    title = `⚠️ ${nFunds} 只基金触及阈值（跌 ${nDown} / 涨 ${nUp} 条信号）`;
  }

  /* 跌的排前面、幅度大的排前面：一眼先看到最难受的那几只 */
  const sorted = fired.slice().sort((a, b) => {
    if (a.dir !== b.dir) return a.dir === 'down' ? -1 : 1;
    return b.value - a.value;
  });

  const segText = (x) => x.dir === 'down'
    ? `高点 ${x.from || '—'} → 低点 ${x.to || '—'}`
    : `低点 ${x.from || '—'} → 高点 ${x.to || '—'}`;

  const lines = [
    `窗口：最近 ${meta.window} 天（按复权净值，含分红再投）`,
    `数据截至：${meta.asOf || '—'}`,
    `阈值：${meta.ruleText}`,
    '',
    ...sorted.map((x) => [
      `${x.cat ? x.cat + '｜' : ''}${x.name}（${x.code}）`,
      `  ${DIR[x.dir].word}幅 ${x.dir === 'down' ? dropPct(x.value) : upPct(x.value)}` +
        `  阈值 ${x.dir === 'down' ? '-' : '+'}${x.threshold.toFixed(2)}%` +
        `  超出 ${(x.value * 100 - x.threshold).toFixed(2)} 个百分点`,
      `  ${segText(x)}`,
      `  同期首尾涨跌 ${pct(x.ret == null ? null : x.ret * 100)}`,
    ].join('\n')),
  ];

  if (skipped.length) {
    lines.push('', `另有 ${skipped.length} 只历史不足 ${meta.window} 天，窗口没铺满，本次跳过：`);
    lines.push(...skipped.map((s) => `  ${s.name || ''}（${s.code}）只有 ${s.days} 天`));
  }
  lines.push('', '阈值配置：data/alerts.json　状态：data/alert-state.json', '仅供个人参考，不构成投资建议。');

  const rows = sorted.map((x) => {
    const d = DIR[x.dir];
    const mag = x.dir === 'down' ? dropPct(x.value) : upPct(x.value);
    return `
      <tr>
        <td style="padding:8px 10px;border-bottom:1px solid #eee;color:#666">${esc(x.cat)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eee">${esc(x.name)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eee;color:#666">${esc(x.code)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eee;color:${d.color};font-weight:700">${d.word}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eee;color:${d.color};font-weight:700;text-align:right">${mag}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eee;text-align:right">${x.dir === 'down' ? '-' : '+'}${x.threshold.toFixed(2)}%</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eee;color:#666;white-space:nowrap">${esc((x.from || '—') + ' → ' + (x.to || '—'))}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eee;text-align:right">${pct(x.ret == null ? null : x.ret * 100)}</td>
      </tr>`;
  }).join('');

  const summary = [nDown ? `跌 ${nDown}` : '', nUp ? `涨 ${nUp}` : ''].filter(Boolean).join(' ／ ');

  const html = `<div style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;color:#222;font-size:14px">
  <p style="margin:0 0 12px">最近 <b>${meta.window}</b> 天里，有 <b>${nFunds}</b> 只基金触及阈值（共 ${n} 条信号：${esc(summary)}，数据截至 ${esc(meta.asOf || '—')}）。</p>
  <table style="border-collapse:collapse;width:100%;max-width:780px;font-size:13px">
    <thead>
      <tr style="background:#f6f8fa;color:#555">
        <th style="padding:8px 10px;text-align:left;border-bottom:1px solid #ddd">类别</th>
        <th style="padding:8px 10px;text-align:left;border-bottom:1px solid #ddd">基金</th>
        <th style="padding:8px 10px;text-align:left;border-bottom:1px solid #ddd">代码</th>
        <th style="padding:8px 10px;text-align:left;border-bottom:1px solid #ddd">方向</th>
        <th style="padding:8px 10px;text-align:right;border-bottom:1px solid #ddd">幅度</th>
        <th style="padding:8px 10px;text-align:right;border-bottom:1px solid #ddd">阈值</th>
        <th style="padding:8px 10px;text-align:left;border-bottom:1px solid #ddd">区间</th>
        <th style="padding:8px 10px;text-align:right;border-bottom:1px solid #ddd">同期涨跌</th>
      </tr>
    </thead>
    <tbody>${rows}
    </tbody>
  </table>
  ${skipped.length ? `<p style="color:#888;margin:12px 0 0">另有 ${skipped.length} 只历史不足 ${meta.window} 天，窗口没铺满，本次跳过。</p>` : ''}
  <p style="color:#888;margin:16px 0 0;font-size:12px">涨跌幅都按<b>复权净值</b>算（含分红再投），和看板「区间最大跌幅 / 涨幅」同一口径。<br>
  「跌」是窗口内高点→之后低点，「涨」是低点→之后高点，两段互不相同。<br>
  朝同方向再走 ${meta.step} 个百分点才会重复提醒；回到阈值以内会自动重置。<br>
  阈值在 data/alerts.json 里改。仅供个人参考，不构成投资建议。</p>
</div>`;

  return { title, text: lines.join('\n'), html };
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* webhook 各家的 JSON 结构互不通用，配错了对方往往回 200 然后静默丢掉，所以按 type 分开拼 */
async function sendWebhook(cfg, content) {
  const type = (cfg.type || 'generic').toLowerCase();
  const url = cfg.url || envStr('WEBHOOK_URL');
  if (!url) throw new Error('webhook 开了但没有 url（配置或 WEBHOOK_URL）');

  let body;
  if (type === 'wecom') {
    body = { msgtype: 'markdown', markdown: { content: '**' + content.title + '**\n' + content.text } };
  } else if (type === 'dingtalk') {
    body = { msgtype: 'markdown', markdown: { title: content.title, text: '### ' + content.title + '\n\n' + content.text.replace(/\n/g, '\n\n') } };
  } else if (type === 'feishu') {
    body = { msg_type: 'text', content: { text: content.title + '\n' + content.text } };
  } else {
    /* generic：给自己接的 n8n / Make / 自建服务，字段留着够拼消息 */
    body = {
      source: 'finance-dashboard',
      kind: 'drawdown-alert',
      title: content.title,
      text: content.text,
      html: content.html,
      at: new Date().toISOString(),
    };
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`webhook HTTP ${res.status}：${raw.slice(0, 200)}`);

  /* 企业微信 / 钉钉出错也回 200，错误码在 body 里 */
  try {
    const j = JSON.parse(raw);
    const code = j.errcode != null ? j.errcode : j.code;
    if (code != null && code !== 0) throw new Error(`webhook 返回错误 ${code}：${j.errmsg || j.msg || raw.slice(0, 200)}`);
  } catch (err) {
    if (err.message.startsWith('webhook 返回错误')) throw err;
    /* 不是 JSON 就算了，200 当成功 */
  }
  return { type, url: url.replace(/[?&](key|token|access_token)=[^&]+/g, '$1=***') };
}

/* ---------- 主流程 ---------- */

const cfg = await readConfig().catch((err) => {
  /* 配置写错了就直说哪一行，别甩一段堆栈——这个文件是给人手改的 */
  console.error('✗ ' + err.message);
  process.exit(1);
});
const dryRun = FLAG('dry-run');
const force = FLAG('force');

const md = await readFile(HOLDINGS, 'utf8');
const holdings = HT.readFunds(md);
const holdingCodes = holdings.codes;

/* 代码 → 类别：邮件里要标出「这是哪一类」。17 只纳斯达克一起跌的时候，
 * 光看基金名字分不清它们其实是同一类，也看不出是不是「整类都在跌」 */
const catOf = {};
if (holdings.ci.cat >= 0) {
  holdings.rows.forEach((row, i) => {
    catOf[holdingCodes[i]] = HT.cellOf(row, holdings.ci.cat).trim();
  });
}

/* 只发一封测试信：验证 smtp 账号 / 授权码 / 收件地址，不碰阈值逻辑 */
if (FLAG('mail-test')) {
  const mail = cfg.notify.email || {};
  try {
    const r = await sendMail({
      ...smtpOpts(),
      user: envStr('QQ_SMTP_USER') || mail.from,
      pass: envStr('QQ_SMTP_PASS'),
      from: envStr('QQ_SMTP_USER') || mail.from,
      fromName: '理财看板',
      to: envStr('ALERT_TO') || mail.to,
      subject: '【理财看板】邮件通道测试',
      text: '收到这封说明 QQ 邮箱通道配好了。\n\n这条不是告警，阈值触发时才会发真实内容。',
      html: '<p>收到这封说明 QQ 邮箱通道配好了。</p><p>这条不是告警，阈值触发时才会发真实内容。</p>',
    });
    console.log(`✓ 测试信已发出：${r.from} → ${r.to.join(', ')}`);
    process.exit(0);
  } catch (err) {
    console.error('✗ 测试信没发出去：' + err.message);
    console.error('  QQ 邮箱要用「授权码」而不是登录密码；授权码在 设置 → 账户 → POP3/SMTP 服务 里生成。');
    process.exit(1);
  }
}

const targets = resolveTargets(cfg, holdingCodes, catOf);
const state = await readState();

/* 阈值摘要：多数时候全部持仓共用一条 "*" 规则，但允许单只不同，
 * 所以这里列的是「实际用到的阈值集合」而不是配置里第一条 */
const thrSet = [];
for (const t of targets) {
  if (t.dropPct && !thrSet.includes('跌 ' + t.dropPct + '%')) thrSet.push('跌 ' + t.dropPct + '%');
  if (t.risePct && !thrSet.includes('涨 ' + t.risePct + '%')) thrSet.push('涨 ' + t.risePct + '%');
}
const ruleText = thrSet.join(' / ') || '未配置';

console.log(`阈值告警检查：${targets.length} 只基金，窗口 ${cfg.window} 天，阈值 ${ruleText}，阶梯 ${cfg.step} 个点${dryRun ? '（dry-run，不发信）' : ''}`);

const fetched = await mapLimit(targets, 5, async (t) => {
  try {
    const { name, trend } = await fetchTrendRetry(t.code);
    return { ...t, name, trend };
  } catch (err) {
    return { ...t, error: err.message };
  }
});

const errors = fetched.filter((f) => f.error);
const fired = [];      /* 一条 = 一次触发（基金 × 方向），同一只基金可能涨跌各来一条 */
const skipped = [];
const funds = [];      /* 一只基金一行，供控制台表格用 */
let asOf = null;

for (const f of fetched) {
  if (f.error) continue;

  const series = NavMath.equityCurve(f.trend, f.window + CURVE_PAD);
  const d = NavMath.drawdown(series, f.window);
  if (!d) continue;

  const navDate = series.length ? series[series.length - 1][0] : null;
  if (!asOf || (navDate && navDate > asOf)) asOf = navDate;

  /* 新基金窗口没铺满：按它仅有那几天算出来的跌幅和老基金不可比，
   * 一只刚成立 12 天的基金跌 11% 和一只三年的基金跌 11% 不是一回事，别混着报 */
  if (!d.enough) {
    skipped.push({ code: f.code, name: f.name || f.code, days: d.days });
    continue;
  }

  const fund = {
    code: f.code,
    name: f.name || f.code,
    cat: f.cat,
    window: f.window,
    ret: d.ret,
    navDate,
    mdd: d.mdd,
    mru: d.mru,
    downThr: f.dropPct,
    upThr: f.risePct,
    sigs: [],
  };

  /* 两个方向各自独立判断。同一只基金完全可能又跌超又涨超——窗口里先跌 8% 再涨 7%，
   * 两段都成立，两件事都得说，不能因为「已经报过跌的」就把涨的吞掉 */
  const sides = [];
  if (f.dropPct) {
    sides.push({ dir: 'down', value: d.mdd, threshold: f.dropPct, from: d.peakDate, to: d.troughDate });
  }
  if (f.risePct) {
    sides.push({ dir: 'up', value: d.mru, threshold: f.risePct, from: d.runLowDate, to: d.runHighDate });
  }

  for (const s of sides) {
    const cur = round2(s.value);
    const key = stateKey(f.code, f.window, s.dir, s.threshold);
    const prev = state.rules[key];

    if (cur < s.threshold) {
      /* 回到阈值以内：清掉记录，下次重新越线时才会再报一次 */
      if (prev) delete state.rules[key];
      fund.sigs.push({ ...s, cur, st: 'quiet' });
      continue;
    }

    const again = !prev || force || cur >= prev.lastPct + cfg.step;
    if (!again) {
      fund.sigs.push({ ...s, cur, st: 'held', lastPct: prev.lastPct });
      continue;
    }

    fund.sigs.push({ ...s, cur, st: 'fire' });
    fired.push({
      code: fund.code,
      name: fund.name,
      cat: fund.cat,
      window: fund.window,
      dir: s.dir,
      value: s.value,
      threshold: s.threshold,
      from: s.from,
      to: s.to,
      ret: fund.ret,
      navDate,
    });
  }

  funds.push(fund);
}

/* 结果表：没触发的也打出来，方便看「离阈值还差多少」。一行一只基金，
 * 涨跌两个数并排放，命中哪个方向就在状态列标出来 */
const rows = funds.slice().sort((a, b) => {
  const fa = a.sigs.filter((s) => s.st === 'fire').length;
  const fb = b.sigs.filter((s) => s.st === 'fire').length;
  if (fa !== fb) return fb - fa;
  return Math.max(b.mdd, b.mru) - Math.max(a.mdd, a.mru);
});
const COLS = [
  (s) => padR(s, 8),        // 代码
  (s) => padR(s, 12),       // 类别
  (s) => padL(s, 9),        // 窗口跌幅
  (s) => padL(s, 9),        // 窗口涨幅
  (s) => padL(s, 9),        // 阈值（跌/涨）
  (s) => padR(s, 9),        // 状态
  (s) => padR(s, 24),       // 触发段
];
const line = (cells) => cells.map((v, i) => COLS[i](v)).join('  ');
const thrText = (f) => [f.downThr ? '-' + f.downThr : '—', f.upThr ? '+' + f.upThr : '—'].join('/');

console.log('\n' + line(['代码', '类别', '窗口跌幅', '窗口涨幅', '阈值', '状态', '触发段']) + '  基金');
console.log('─'.repeat(112));
for (const f of rows) {
  const on = f.sigs.filter((s) => s.st === 'fire');
  const held = f.sigs.filter((s) => s.st === 'held');
  const st = on.length
    ? on.map((s) => '★' + DIR[s.dir].word).join('')
    : held.length ? '已通知过' : '—';
  const seg = on[0] || held[0] || f.sigs[0];
  console.log(
    line([
      f.code,
      f.cat || '—',
      f.mdd > 0 ? dropPct(f.mdd) : '—',
      f.mru > 0 ? upPct(f.mru) : '—',
      thrText(f),
      st,
      seg ? (seg.from || '—') + ' → ' + (seg.to || '—') : '— → —',
    ]) + '  ' + (f.name || '')
  );
}
if (skipped.length) {
  console.log(`\n跳过 ${skipped.length} 只（历史不足窗口）：` + skipped.map((s) => `${s.code} ${s.name}`).join('、'));
}
if (errors.length) {
  console.log(`\n✗ ${errors.length} 只拉不到净值：` + errors.map((e) => `${e.code}（${e.error}）`).join('、'));
}

if (!fired.length) {
  console.log(`\n无告警。${asOf ? '数据截至 ' + asOf + '。' : ''}`);
} else {
  const content = buildContent(fired, skipped, { window: cfg.window, step: cfg.step, asOf, ruleText });
  console.log(`\n${content.title}`);
  console.log(content.text.split('\n').map((l) => '  ' + l).join('\n'));

  if (dryRun) {
    console.log('\n（dry-run：没有发信，也没有写状态）');
  } else {
    const mail = cfg.notify.email || {};
    const sent = [];

    if (mail.enabled !== false) {
      const user = envStr('QQ_SMTP_USER') || mail.from;
      const pass = envStr('QQ_SMTP_PASS');
      const to = envStr('ALERT_TO') || mail.to;
      if (!user || !pass || !to) {
        console.log('\n⚠ 邮件没发：缺 QQ_SMTP_USER / QQ_SMTP_PASS / ALERT_TO（或者 alerts.json 里的 from / to）');
      } else {
        try {
          const r = await sendMail({ ...smtpOpts(), user, pass, from: user, fromName: '理财看板', to, subject: content.title, text: content.text, html: content.html });
          console.log(`\n✓ 邮件已发：${r.to.join(', ')}`);
          sent.push('email');
        } catch (err) {
          console.log(`\n✗ 邮件发送失败：${err.message}`);
        }
      }
    }

    const hook = cfg.notify.webhook || {};
    if (hook.enabled) {
      try {
        const r = await sendWebhook(hook, content);
        console.log(`✓ webhook 已发：${r.type} ${r.url}`);
        sent.push('webhook');
      } catch (err) {
        console.log(`✗ webhook 发送失败：${err.message}`);
      }
    }

    /* 只有真发出去才记状态：发了没成功就记上，人永远收不到第二封 */
    if (sent.length) {
      const now = new Date().toISOString();
      for (const x of fired) {
        state.rules[stateKey(x.code, x.window, x.dir, x.threshold)] = {
          lastPct: round2(x.value),
          date: now.slice(0, 10),
          navDate: x.navDate,
        };
      }
      state.updatedAt = now;
    }
  }
}

/* 状态要写回仓库，让下一次运行知道「昨天已经报过了」。
 * 没变化就不写，免得 Action 每天凭空多一个空提交。 */
if (!dryRun) {
  const before = JSON.stringify(await readState());
  const after = JSON.stringify(state);
  if (before !== after) {
    await writeFile(STATE, JSON.stringify(state, null, 2) + '\n', 'utf8');
    console.log('\n状态已更新：data/alert-state.json');
  }
}

/* 有基金拉不到就退非零：Action 会标红，接口挂了得让人看见，
 * 而不是安静地「今天没告警」——这两件事看起来一模一样 */
if (errors.length) process.exit(1);
