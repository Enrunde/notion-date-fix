#!/usr/bin/env node
/**
 * date-fix 搭车钩子：由 SyncMain.js 在每轮同步开头调用。
 *
 * 背景：GitHub schedule cron 实测会被延迟/丢弃十几小时（凌晨01:10→下午16:31），
 *       而 todo-sync 的 workflow_dispatch 自续链每5-6分钟【准时】跑，是唯一可靠的钟。
 * 做法：每轮同步前判断北京时间，只在【00:30-06:00】窗口内执行 date-fix；窗口外零操作。
 * 好处：不新增任何 workflow/run，白天完全不跑 date-fix，修完当天不再有额外开销。
 *
 * 本文件独立、无副作用（窗口外直接返回），异常一律吞掉不影响主同步。
 */
"use strict";

const { spawnSync } = require("child_process");
const path = require("path");

const WINDOW_START_MIN = 0 * 60 + 30; // 北京 00:30
const WINDOW_END_MIN = 6 * 60;        // 北京 06:00

function bjMinutes(date) {
  const beijing = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return {
    minutes: beijing.getUTCHours() * 60 + beijing.getUTCMinutes(),
    label: beijing.toISOString().slice(0, 16).replace("T", " "),
  };
}

function inWindow(date) {
  const bj = bjMinutes(date || new Date());
  const ok = bj.minutes >= WINDOW_START_MIN && bj.minutes < WINDOW_END_MIN;
  console.log("[date-fix-hook] 北京时间 " + bj.label + " → " + (ok ? "窗口内，执行日期修正" : "窗口外，跳过"));
  return ok;
}

/** 执行 date-fix.js --执行（同步等待，超时 5 分钟） */
function runFix() {
  const root = __dirname;
  const target = path.join(root, "notion-date-fix.js");
  console.log("[date-fix-hook] → 调用 notion-date-fix.js --执行");
  const r = spawnSync(process.execPath, [target, "--执行"], {
    cwd: root,
    encoding: "utf8",
    timeout: 5 * 60 * 1000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const out = (r.stdout || "") + (r.stderr || "");
  // 只打印关键行，避免刷屏
  out.split("\n").forEach((line) => {
    if (/需修正|没有需要|完成：|✔|✘|失败|查询失败|rate limited/.test(line)) {
      console.log("[date-fix] " + line.trim());
    }
  });
  console.log("[date-fix-hook] 日期修正退出码: " + r.status);
}

/** 主入口：窗口内才执行，全程 try/catch 不影响主同步 */
function hook() {
  try {
    if (!inWindow(new Date())) return false;
    runFix();
    return true;
  } catch (e) {
    console.error("[date-fix-hook] 忽略异常：" + (e && e.message ? e.message : String(e)));
    return false;
  }
}

module.exports = { hook, inWindow, bjMinutes };

// 直接运行时也执行（便于手动测试）
if (require.main === module) hook();
