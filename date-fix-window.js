#!/usr/bin/env node
/**
 * date-fix 凌晨窗口控制器
 *
 * 背景：GitHub Actions 的 schedule cron 会被延迟数小时（实测计划凌晨01:10 → 实际下午16:31），
 *       导致"重复任务日期修正"总是拖到下午才跑，时间不对。
 * 方案：改用自续链（每分钟自触发），由本脚本用【北京时间】判断是否在窗口内：
 *       - 窗口内：输出 RUN=1 → workflow 执行修正，然后 sleep 3 分钟再自触发
 *       - 窗口外：输出 RUN=0 + SLEEP_SECONDS → workflow sleep 到窗口开始再自触发
 *       执行时刻由脚本内控，彻底不依赖 GitHub cron 的触发时间。
 *
 * 窗口：北京时间 00:30 - 06:00（覆盖任务生成时段 0:00-3:00，并留出修正余量）
 * 用法：node date-fix-window.js           → 输出 JSON: {run, reason, sleepSeconds, bjNow}
 *       node date-fix-window.js --test   → 跑内置自检（模拟各时刻，不依赖真实时间）
 */

const WINDOW_START_MIN = 0 * 60 + 30; // 北京 00:30
const WINDOW_END_MIN = 6 * 60;        // 北京 06:00
const IN_WINDOW_GAP_SEC = 180;        // 窗口内每轮间隔 180 秒（3 分钟）

/** 把 Date 转成北京时间的"当天分钟数"和星期（不依赖系统时区） */
function bjParts(date) {
  const beijing = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return {
    minutes: beijing.getUTCHours() * 60 + beijing.getUTCMinutes(),
    hours: beijing.getUTCHours(),
    dateStr: beijing.toISOString().slice(0, 10),
  };
}

/** 核心判定：给定时刻，是否跑修正？窗口外要睡多少秒？ */
function decide(date) {
  const bj = bjParts(date);
  const inWindow = bj.minutes >= WINDOW_START_MIN && bj.minutes < WINDOW_END_MIN;
  if (inWindow) {
    return {
      run: true,
      reason: '凌晨窗口内 → 执行修正',
      sleepSeconds: IN_WINDOW_GAP_SEC,
      bjNow: `${bj.dateStr} ${String(bj.hours).padStart(2, '0')}:${String(bj.minutes % 60).padStart(2, '0')}`,
    };
  }
  // 窗口外：★ 不长时间 sleep ★
  //   GitHub 单 job 有 timeout-minutes 限制（本 workflow 设 10 分钟），
  //   长 sleep（如到凌晨还有 4.7 小时）会被超时杀掉 → 自续链断裂。
  //   ⇒ 改为每次短 sleep 55 秒后自触发（配合启动开销约每分钟一轮），
  //     让链条【全天持续活着】，到点自然进入窗口执行修正。
  //   public 仓不限 Actions 分钟数，与 todo-sync 每分钟自续链同档。
  const OUT_WINDOW_GAP_SEC = 55;
  return {
    run: false,
    reason: '窗口外 → 短休眠后续链（等到凌晨窗口）',
    sleepSeconds: OUT_WINDOW_GAP_SEC,
    bjNow: `${bj.dateStr} ${String(bj.hours).padStart(2, '0')}:${String(bj.minutes % 60).padStart(2, '0')}`,
  };
}

/** 内置自检：模拟各时刻 */
function selfTest() {
  const cases = [
    // [UTC 时刻, 预期北京时间, 预期是否跑]
    ['2026-12-11T16:35:00Z', '2026-12-12 00:35', true],   // 窗口内（刚开）
    ['2026-12-11T21:59:00Z', '2026-12-12 05:59', true],   // 窗口内（快结束）
    ['2026-12-11T22:00:00Z', '2026-12-12 06:00', false],  // 窗口结束边界
    ['2026-12-11T15:00:00Z', '2026-12-11 23:00', false],  // 窗口外（夜里）
    ['2026-12-11T10:00:00Z', '2026-12-11 18:00', false],  // 窗口外（下午）
    ['2026-12-11T16:25:00Z', '2026-12-12 00:25', false],  // 窗口外（差5分钟）
  ];
  let pass = 0, fail = 0;
  for (const [utc, expectBj, expectRun] of cases) {
    const r = decide(new Date(utc));
    const okBj = r.bjNow === expectBj;
    const okRun = r.run === expectRun;
    const ok = okBj && okRun;
    if (ok) pass++; else fail++;
    console.log(`  ${ok ? '✔' : '✘'} ${utc} → 北京${r.bjNow} run=${r.run} sleep=${r.sleepSeconds}s ${ok ? '' : `(期望 北京${expectBj} run=${expectRun})`}`);
  }
  // 校验：任何时刻的 sleep 都不超过 job 超时（10分钟），否则链条会断
  const late = decide(new Date('2026-12-11T10:00:00Z'));
  if (late.sleepSeconds < 600) { pass++; console.log('  ✔ 窗口外 sleep < job超时(600s)，链条不会断'); }
  else { fail++; console.log('  ✘ 窗口外 sleep 超过 job超时，链条会断'); }
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}

const isTest = process.argv.includes('--test');
if (isTest) {
  selfTest();
} else {
  console.log(JSON.stringify(decide(new Date())));
}

module.exports = { decide, bjParts, WINDOW_START_MIN, WINDOW_END_MIN, IN_WINDOW_GAP_SEC };
