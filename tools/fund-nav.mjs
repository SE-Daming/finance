/* 拉基金净值 —— update-returns.mjs 和 check-alerts.mjs 共用
 *
 * 之前这段只写在 update-returns.mjs 里。加告警时又要用一次：告警算的跌幅必须和看板显示的
 * 完全一致，否则会出现「页面写跌 9.8%、邮件说跌 10.2% 已超阈值」这种自相矛盾。
 * 与其抄一份、等着两边哪天悄悄改岔，不如放在这里共用。
 *
 * 数据源：https://fund.eastmoney.com/pingzhongdata/{6位代码}.js
 * 这是个 JS 文件（不是 JSON 接口），里面 var 变量装着净值走势，所以得先用正则切出来。
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const NavMath = require('../js/nav-math.js');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 从 pingzhongdata 的脚本正文里切出基金名和净值走势 */
export function parseTrend(text) {
  const nameMatch = text.match(/var\s+fS_name\s*=\s*"([^"]*)"/);
  const trendMatch = text.match(/var\s+Data_netWorthTrend\s*=\s*(\[[\s\S]*?\])\s*;/);
  if (!trendMatch) throw new Error('没找到净值走势数据');
  return { name: nameMatch ? nameMatch[1] : '', trend: NavMath.normalizeTrend(JSON.parse(trendMatch[1])) };
}

export async function fetchTrend(code) {
  const url = `https://fund.eastmoney.com/pingzhongdata/${code}.js`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseTrend(await res.text());
}

/* 接口偶尔会抖，抖一次就丢一只基金，重试几把 */
export async function fetchTrendRetry(code, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await fetchTrend(code);
    } catch (err) {
      lastErr = err;
      if (i < tries - 1) await sleep(800 * (i + 1));
    }
  }
  throw lastErr;
}

/* 一次拉几只，别把人家接口打爆 */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}
