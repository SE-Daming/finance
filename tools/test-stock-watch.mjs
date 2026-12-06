#!/usr/bin/env node
/**
 * tools/stock-watch.mjs 的断言。不需要测试框架，`node tools/test-stock-watch.mjs` 就行。
 *
 * 只盯一件事：阶梯去重的边界。这段逻辑决定「尾盘半小时会不会每分钟刷一封信」，
 * 也是唯一靠肉眼看不出来的部分——真跑一遍只会看到一个结果，看不出中间那几步该不该报。
 */

import { judge, freshness, windowState, tsText } from './stock-watch.mjs';

let fail = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? '✓' : '✗'} ${name}: ${JSON.stringify(got)}${ok ? '' : '  期望 ' + JSON.stringify(want)}`);
  if (!ok) fail++;
};

/* 按顺序喂一串「当日涨跌幅（%）」，返回每次真正该发通知的幅度 */
function run(seq, rule, step = 1, force = false, prices = null) {
  const st = {};
  const hits = [];
  seq.forEach((v, i) => {
    const q = { pct: v == null ? null : v / 100, price: prices ? prices[i] : null };
    for (const h of judge(q, rule, st, step, force)) hits.push(h.value);
  });
  return hits;
}

// 越线报一次；之后走够 step 个点再报；回落清零后重新越线还能报
eq('涨 阶梯去重', run([1.89, 3, 3.5, 3.9, 4.1, 2.0, 3.2], { risePct: 3 }), [3, 4.1, 3.2]);
eq('跌 阶梯去重', run([-1, -3, -3.5, -4.2], { dropPct: 3 }), [-3, -4.2]);
// 慢爬：每步只动 0.5 个点，台阶按「上次通知点」算，不能跟着每次检查一起跑
eq('慢爬上台阶', run([3, 3.5, 4, 4.5], { risePct: 3 }), [3, 4]);
// 只配一个方向时，另一个方向再深也不该报
eq('只配涨时不管跌', run([-9], { risePct: 3 }), []);
eq('双向独立', run([3.1, -3.2], { risePct: 3, dropPct: 3 }), [3.1, -3.2]);
// step 调大：3% 线 step=3，从 3 走到 5.9 都不再报
eq('step=3 不重复', run([3, 4.5, 5.9], { risePct: 3 }, 3), [3]);
// --force：调试用，每次都发
eq('force 每次都报', run([3.1, 3.2, 3.3], { risePct: 3 }, 1, true), [3.1, 3.2, 3.3]);
// 价格触达：破一次报一次，回落再破再报
eq('价格上破', run([null], { priceAbove: 1600 }, 1, false, [1600]), [1600]);
eq('上破后回落再破', run([null, null, null], { priceAbove: 1600 }, 1, false, [1600, 1590, 1610]), [1600, 1610]);
// 停牌（pct 为 null）不该误报
eq('停牌不误报', run([null, null], { risePct: 3, dropPct: 3 }), []);

// 新鲜度：休市 / 数据滞后 / 正常
const now = Date.parse('2026-12-07T14:35:00+08:00');
eq('休市判定', freshness({ ts: now - 2 * 86400e3 }, now).why, 'closed');
eq('滞后判定', freshness({ ts: now - 10 * 60e3 }, now).why, 'stale');
eq('正常', freshness({ ts: now - 30e3 }, now).ok, true);

/* 行情时间必须能看出是哪天的价。补跑、休市演练、接口返回上一交易日快照时，
 * 只写 16:11:37 会让人当成「现在的价格」，而它其实是四天前的收盘快照。 */
eq('行情时间是当天', tsText(Date.parse('2026-12-07T14:35:00+08:00'), Date.parse('2026-12-07T14:36:00+08:00')), '12-07 14:35:00');
eq('行情时间非当日', tsText(Date.parse('2026-12-04T16:11:37+08:00'), Date.parse('2026-12-07T14:36:00+08:00')), '12-04 16:11:37（非当日）');

/* 时间窗：本地时区各不相同，这里全用带 +08:00 的绝对时间，跑在哪个时区结论都一样。
 * 「after」判错会让盯盘进程到点不退出，白占一晚上；「before」判错会提前开查，拿到昨天的价。 */
const sess = { start: '14:30', end: '15:00' };
eq('窗口前', windowState(Date.parse('2026-12-07T14:20:00+08:00'), sess).at, 'before');
eq('窗口中', windowState(Date.parse('2026-12-07T14:35:00+08:00'), sess).at, 'inside');
eq('窗口剩多久', windowState(Date.parse('2026-12-07T14:35:00+08:00'), sess).leftMin, 25);
eq('收盘整点即停', windowState(Date.parse('2026-12-07T15:00:00+08:00'), sess).at, 'after');
eq('收盘后', windowState(Date.parse('2026-12-07T15:30:00+08:00'), sess).at, 'after');

console.log(fail ? `\n${fail} 条失败` : '\n全部通过');
process.exitCode = fail ? 1 : 0;
