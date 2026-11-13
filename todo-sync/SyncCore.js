#!/usr/bin/env node
/**
 * ============================================================
 *  Notion ↔ Microsoft To Do 双向同步 · 核心模块
 * ============================================================
 *  职责：
 *    ① 字段映射（Notion 属性 ⇄ To Do 任务字段）
 *    ② 三方合并（Notion / To Do / 基线 → 决定最终值）
 *    ③ 基线存取（记录上次同步后的状态）
 *
 *  ★ 设计原则（★ 跟你现有 flomo 同步一致 ★）：
 *    - 基线记录「上次同步后两边各是什么」
 *    - 只改了一边 → 采用那一边
 *    - 两边都改了 → 用优先级规则裁决（★ 不静默丢弃，★ 写进报告 ★）
 *
 *  ★ 这个文件不直接跑，★ 由 同步主程序.js 调用 ★
 * ============================================================
 */

const fs = require("fs");
const path = require("path");

// ════════════════════════════════════════════
// ★ 一、字段映射表（★ 唯一需要改的地方 ★）★
// ════════════════════════════════════════════

/**
 * Notion 侧 → To Do 侧
 * kind:
 *   text      → 纯文本
 *   status    → Notion 状态 → To Do status
 *   date      → Notion 日期 → To Do dueDateTime
 *   select    → Notion 下拉 → To Do importance / categories
 *   ignored   → ★ 不参与同步的字段 ★
 */
const FIELD_MAP = {
  // ★ 标题 ★
  title: {
    notion: "任务",
    todo: "title",
    kind: "text",
  },
  // ★ 完成状态（★ 核心双向字段 ★）★★
  status: {
    notion: "状态",
    todo: "status",
    kind: "status",
    // ★ Notion 状态 → To Do status ★
    map: {
      未开始: "notStarted",
      进行中: "inProgress",
      完成: "completed",
    },
    // ★ To Do status → Notion 状态（★ 反向 ★）★★
    mapBack: {
      notStarted: "未开始",
      inProgress: "进行中",
      completed: "完成",
    },
  },
  // ★ 截止日期 ★
  due: {
    notion: "日期",
    todo: "dueDateTime",
    kind: "date",
  },
  // ★ ★★ 提醒 ★★ ★
  // ★★★ 【★ 核心：★ 这才是用户真正要的 ★】★★★ ★
  // ★ Notion 的提醒没声音也不准时，★ To Do 的提醒【有声音、准时、跨设备】★★
  // ★ ⇒ ★ ★ Notion 的日期时刻 → To Do 的 reminderDateTime ★★
  // ★ ★★ Graph 的硬规则：★ reminder 必须 ≤ due ★★
  // ★ ★★ 所以 due 设为当天 23:59:59，★ reminder 用原时刻 ★★
  reminder: {
    // ★ ★★★★ 【★ 2026-11-10 改：★ 不再单独用一列 ★】★★★★ ★
    // ★ ★★★★ ★ 完全原生（★ 用户定案 ★）：★★★★ ★
    // ★ ★★★★ ★   Notion 的【「日期」属性本来就带时刻选择器】★★★★ ★
    // ★ ★★★★ ★   ★ → ★ 到期日 + 几点提醒 = ★ 一个属性 ★★★★ ★
    // ★ ★★★★ ★   ★ → ★ 不需要额外的列 ★★（★ 闹钟铃铛也挂在这个属性上 ★）★★
    // ★ ★★★★ ★ ⇒ ★ notion 侧指向「日期」★★★★ ★
    notion: "日期",
    todo: "reminderDateTime",
    kind: "date",
    // ★ ★ 提醒时刻从哪来：★ 就用「日期」里的时刻 ★（★ 同一个属性 ★）★★
    fallbackToDueTime: true,
  },
  // ★ ★ 提醒开关（★ To Do 侧才有 ★）★★
  reminderOn: {
    notion: null,
    todo: "isReminderOn",
    kind: "boolean",
  },
  // ★ 优先级（★ Notion 四象限 → To Do 三档 ★）★★
  importance: {
    notion: "优先级",
    todo: "importance",
    kind: "select",
    // ★ 重要且紧急 → high，★ 重要不紧急 → normal，其余 → low ★
    map: {
      重要且紧急: "high",
      重要不紧急: "normal",
      不重要但紧急: "normal",
      不重要不紧急: "low",
    },
    // ★ 反向：★ To Do 只有三档，★ 映射回最接近的 ★
    mapBack: {
      high: "重要且紧急",
      normal: "重要不紧急",
      low: "不重要不紧急",
    },
  },
  // ★ 类别（★ Notion relation → To Do categories ★）★★
  categories: {
    notion: "类别",
    todo: "categories",
    kind: "relation",
    // ★ Notion 类别库：★ collection://1be92bf9-b4d9-82ad-a4ed-073dfd1f8d9d ★
    sourceDb: "collection://1be92bf9-b4d9-82ad-a4ed-073dfd1f8d9d",
  },
  // ★ 负责人（★ To Do 无对应，★ 不同步 ★）★★
  owner: {
    notion: "负责人",
    todo: null,
    kind: "ignored",
  },
};

/** 配对用的隐藏字段名（★ 存双方 ID，★ 避免靠标题匹配 ★）★★ */
const ID_FIELD = "SyncID";
const TODO_ID_FIELD = "ToDoID";

/**
 * ★ 同步范围配置（★ 写进配置文件，★ 不硬编码 ★）★★
 */
const DEFAULT_CONFIG = {
  // ★ Notion 侧 ★
  notionDataSource: "collection://a1492bf9-b4d9-8346-a821-07d77eac236e",
  notionDbId: "a1492bf9-b4d9-8346-a821-07d77eac236e",
  // ★ 只同步这些状态的任务（★ 空数组 = 全部 ★）★★
  notionStatusFilter: ["未开始", "进行中"],
  // ★ 同步完成后，Notion 侧保留哪些任务（★ 已完成的不删，★ 只不同步 ★）★★
  // ★ 建库时建议加上「同步ID」和「ToDo ID」两个 text 属性 ★

  // ★ To Do 侧 ★
  todoListName: "", // ★ 留空 = 用默认「Tasks」列表 ★
  todoListId: "",

  // ★ 冲突策略 ★
  //   "notion" = Notion 优先，★ "todo" = To Do 优先，★ "newer" = 谁改得晚听谁的 ★
  conflictStrategy: "newer",

  // ★ 基线文件位置（★ vault 外 ★）★★
  baselineFile: path.join("D:", "Obsidian", "同步状态", "ToDo基线.json"),
};

// ════════════════════════════════════════════
// ★ 二、基线存取 ★
// ════════════════════════════════════════════

function loadBaseline(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return {};
  }
}

function saveBaseline(file, baseline) {
  // ★ ★★ 【★ 2026-11-13 ★】：★ 闸门标记【绝不写进基线文件】★★
  // ★ ★★ 理由：★ 它是【本轮临时状态】★★ ⇒ ★ 持久化会让下一轮误判 ★★ ★
  if (baseline) {
    delete baseline.__degraded;
    delete baseline.__activeTodo;
    delete baseline.__activeBase;
  }
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(baseline, null, 2), "utf8");
}

/**
 * ★ 取一条的基线 ★
 * ★ 键 = 配对键（★ 优先用同步ID，★ 没有就用标题 ★）★★
 */
function getBaseline(baseline, key) {
  return baseline[key] || null;
}

/**
 * ★★★ 按【Notion 页面 ID】找基线条目 ★★★ ★
 *
 * ★ ★★ 为什么需要这个（★ 2026-11-10 实测踩到 ★★）：★★
 * ★ ★★ To Do 任务的 ID 【会随所在列表变化】★★
 * ★ ★★   （★ 实测解码 ID 结构：★ 同一任务在不同列表 → ID 不同，★ 任务 GUID 相同 ★★）
 * ★ ★★   → ★ 用户在客户端把任务拖到别的列表 → ★ To Do ID 变了 ★★
 * ★ ★★   → ★ 按 To Do ID 索引的基线【找不到这条了】★★
 * ★ ★★   → ★ prev 为 undefined → ★ setBaseline 把 tl 清空 ★★
 * ★ ★★   → ★ 裁决拿到 base.tl="" → ★ 判「无基线」→ ★ 照旧按 Notion 类别搬回 ★★
 * ★ ★★   → ★★ 「移了又回来」★★★★ ★
 * ★ ★★
 * ★ ★★ 而 Notion 页面 ID（pid）★ 【拖动列表不会变】★★ → ★ 用它做稳定锚点 ★★
 *
 * @param {Object} baseline 基线对象
 * @param {String} pid     Notion 页面 ID
 * @returns {Object|null}  ★ 命中的条目（★ 含 key ★）／找不到返回 null ★
 */
function findBaselineByPid(baseline, pid) {
  if (!baseline || !pid) return null;
  for (const k of Object.keys(baseline)) {
    // ★ ★★ 2026-11-14 修：★ 显式跳过 __ 标记（★ 不靠「布尔值没有 .pid」的巧合安全 ★）★★
    if (String(k).indexOf("__") === 0) continue;
    const e = baseline[k];
    if (e && e.pid === pid) return { key: k, entry: e };
  }
  return null;
}

/**
 * ★★★ 找基线条目（★ 先按 To Do ID，★ 找不到再按 Notion 页面 ID ★）★★★ ★
 *
 * ★ ★★ 为什么要两级查找 ★★
 * ★ ★★   · 一级：To Do ID（★ 绝大多数情况命中 ★）
 * ★ ★★   · 二级：Notion 页面 ID（★ To Do ID 漂移时的兜底 ★）
 * ★ ★★     → ★ ★ 保证【拖动列表后证据不丢】★★
 */
function getBaselineAny(baseline, key, pid) {
  const direct = getBaseline(baseline, key);
  if (direct) return direct;
  const byPid = findBaselineByPid(baseline, pid);
  return byPid ? byPid.entry : null;
}

/**
 * ★ 记一条基线（★ 记录同步后两边各是什么 ★）★★
 */
function setBaseline(baseline, key, notionVal, todoVal, meta) {
  // ★ ★★ 保留【miss】（★ 首次发现「To Do 里读不到」的时间 ★）★★
  // ★ ★★ 用途：★ 删除判定要【连续多轮】都读不到 ★ ��� 才算真删除 ★★
  // ★ ★★ （★ Graph 的列表 API【会偶发漏返】★ → ★ 单轮读不到不能信 ★）★★
  let prev = baseline[key];

  // ★ ★★★★ 【★ 2026-11-10 修：★ prev 缺失时【按 pid 继承】★★★★ ★
  // ★ ★★ 背景（★ 实测踩到 ★）：★★
  // ★ ★★   To Do 任务 ID 会随【所在列表】变化（★ 拖动列表 → ID 变 ★）
  // ★ ★★   ⇒ ★ 用户拖动后 ★ prev = baseline[新ID] = undefined ★
  // ★ ★★   ⇒ ★ 原来 tl = prev.tl || "" → ★ 【tl 被清空】★★
  // ★ ★★   ⇒ ★ 裁决拿到 base.tl="" → 判「无基线」→ ★ 按 Notion 类别搬回 ★★
  // ★ ★★   ⇒ ★★ 「移了又回来」★★★★ ★
  // ★ ★★ 修法：★ Notion 页面 ID（pid）★ 拖动列表不会变 ★ → ★ 用它找旧条目 ★
  const pidIn = (meta && meta.pid) || "";
  let staleKey = "";
  if (!prev && pidIn) {
    const byPid = findBaselineByPid(baseline, pidIn);
    if (byPid && byPid.key !== key) {
      prev = byPid.entry;
      staleKey = byPid.key;   // ★ 旧 key ★ 稍后删掉（★ 同一页面不该有两条基线 ★）
    }
  }

  baseline[key] = {
    n: notionVal,
    t: todoVal,
    // ★ 记录时间戳，★ 给 "newer" 冲突策略用 ★
    nt: meta && meta.nT ? meta.nT : null,
    tt: meta && meta.tT ? meta.tT : null,
    // ★ ★★★ 【★ 2026-11-09 晚 新增：★ 记 Notion 页面 ID ★】★★★ ★
    // ★ ★★ 用途：★ 检出「用户在 Notion 删了页面」→ ★ To Do 侧也要删 ★★★★
    // ★ ★★ ★ 没有它 → ★ Notion 删了以后 ★ To Do 任务【删不掉】★★
    // ★ ★★ ★ 而且它会被【第四轮拉回】重新拉回 Notion → ★ 「删了又出来」★★
    pid: (meta && meta.pid) || (prev && prev.pid) || "",
    // ★ ★★★★ 【★ 2026-11-10 新增：★ 记「列表名」与「类别」★】★★★ ★
    // ★
    // ★ ★★ 为什么要记（★ 实测踩到 ★）：★★
    // ★ ★★ 用户在 To Do 侧手动把任务从「收集」移到「任务」★★
    // ★ ★★ ⇒ ★ 下一轮归位看到 Notion 类别还是「任务收集」★★
    // ★ ★★ ⇒ ★ 把它搬回去「收集」★★ ★ ← 用户感觉：「移了又回来了」★★★★ ★
    // ★ ★★
    // ★ ★★ 解法：★ ★
    // ★ ★★   ★ tl = 上一轮同步后这条任务在 To Do 的哪个列表 ★
    // ★ ★★   ★ nc = 上一轮同步后 Notion 的类别名 ★
    // ★ ★★ ⇒ ★ 两边都变了，按「谁更新」裁决 ★★
    // ★ ★★ ⇒ ★ 本地用去 emoji 归一化名字（★ To Do 侧 emoji 会变 ★）★★
    // ★ ★★★ 【★ 2026-11-10 修：★ 继承时【不能因为 prev 缺失就清空】★★★ ★
    //   ★ prev 现在可能来自【pid 查找】★ → ★ tl/nc 能跨 ID 继承 ★
    tl: (meta && meta.tl) || (prev && prev.tl) || "",
    nc: (meta && meta.nc) || (prev && prev.nc) || "",
    u: Date.now(),
    // ★ ★★★ 【★ 2026-11-13 新增 ★】：★ miss = 【首次发现 To Do 侧读不到】的时间 ★★★ ★
    // ★ ★★ 【★ 配对成功 ⇒ ★ 必须清空 ★】★★（★ 不然误删会延迟发生 ★）★★ ★
    // ★ ★★ 这是 setBaseline 的【唯一职责点】★★ ⇒ ★ 4 个调用点自动都清 ★★ ★
    miss: 0,
  };

  // ★ ★★★★ 【★ 2026-11-10 修：★ 删掉【同 pid 的旧 key】★★★★ ★
  // ★ ★★ 为什么要删（★ 实测踩到 ★）：★★
  // ★ ★★   To Do ID 变了 → ★ 基线里同一个 Notion 页面有【两条】基线 ★★
  // ★ ★★   → ★ 旧那条的 tl 是【旧列表】★ → ★ 裁决可能读到【过期证据】★★
  // ★ ★★   → ★ 也会让基线条数虚高（★ 实测基线里有 2 条同 pid ★）★★
  if (staleKey && baseline[staleKey]) {
    delete baseline[staleKey];
  }
}

// ════════════════════════════════════════════
// ★ 三、值归一化（★ 用于比较是否真的变了 ★）
// ════════════════════════════════════════════

/**
 * ★★ 日期归一 ★★
 * ★ 【★ 关键：★ 必须保留时区偏移 ★】★★
 * ★ Notion 存 "2026-11-08T10:00:00.000+08:00"，
 * ★ 截成 "2026-11-08T10:00" 后，Graph 会按 UTC 解释 → ★ 差 8 小时 ★★
 * ★ 所以：★ 带偏移的【原样保留】，★ 只补齐秒数 ★
 * ★ 不带偏移的（纯日期 / 裸时间）→ 按北京时间处理 ★
 */
function normDate(v) {
  if (!v) return "";
  const s = String(v);

  // ★ ① 带时区偏移的（Notion 标准格式）→ 保留偏移 ★
  const withTz = s.match(
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/
  );
  if (withTz) {
    const d = withTz[1];
    const t = withTz[2];
    const sec = withTz[3] || "00";
    const tz = withTz[4] || "";
    // ★ 有偏移就带上，★ 没偏移就按北京时间（+08:00）★★
    const off = tz === "Z" ? "Z" : tz || "+08:00";
    return d + "T" + t + ":" + sec + off;
  }

  // ★ ② 纯日期 "2026-11-08" → 补一个北京时间当天 00:00 ★
  const dateOnly = s.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (dateOnly) {
    return dateOnly[1] + "T00:00:00+08:00";
  }

  // ★ ③ 裸时间 "2026-11-08 10:00" → 补秒 + 北京时间 ★
  const bare = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})$/);
  if (bare) {
    return bare[1] + "T" + bare[2] + ":00+08:00";
  }

  return s;
}

/**
 * ★★ 把日期归到【北京时间的某一天】★★
 *
 * ★★★ 【★ 重要：★ To Do 的 dueDateTime 只有【日期粒度】★★★】
 * ★ 微软官方文档明确写：
 * ★   "POST/PATCH 始终忽略请求正文中 dueDateTime 的时间部分，
 * ★    并假定时间始终为指定时区的午夜"
 * ★ ⇒ ★ ★ To Do 存不下具体时刻，★ 所以比对时只能比【天】★★
 * ★ ⇒ ★ 想要"下午 3 点前"这种语义，★ 得用 reminderDateTime（提醒）★★
 *
 * @param v      日期值
 * @param isGraph true = Graph 返回的值（★ UTC，★ 且不带 Z ★）
 */
function bjDay(v, isGraph) {
  if (!v) return "";
  const s = String(v);

  // ★ ① 纯日期 → 直接取 ★
  const pure = s.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (pure) return pure[1];

  // ★ ② Graph 的值：★ UTC 但不带 Z ★ → 补 Z 再转北京时间 ★
  if (isGraph) {
    const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
    if (m) {
      const t = Date.parse(m[1] + "T" + m[2] + ":00Z");
      if (!isNaN(t)) {
        return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);
      }
    }
    return s.slice(0, 10);
  }

  // ★ ③ Notion 的值：★ 自带偏移（或纯日期）★ → 按偏移解析再转北京时间 ★
  // ★ ★★ 【★ 2026-11-09 修：★ 不能用 Date.parse 的本机时区默认 ★】★★
  // ★ ★★ 没有偏移时（★ "2026-11-09T10:00:00" ★）★ 明确按北京时间处理 ★★
  const withTz = s.match(
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/
  );
  if (withTz) {
    const tz = withTz[5];
    const iso =
      withTz[1] + "T" + withTz[2] + ":" + withTz[3] + ":" + (withTz[4] || "00") +
      (tz ? (tz === "Z" ? "Z" : tz) : "+08:00");
    const t = Date.parse(iso);
    if (!isNaN(t)) {
      return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);
    }
  }
  const m2 = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/);
  if (m2) {
    // ★ 手动构造：★ 按北京时间理解 ★
    const t = Date.UTC(
      Number(m2[1].slice(0, 4)),
      Number(m2[1].slice(5, 7)) - 1,
      Number(m2[1].slice(8, 10)),
      Number(m2[2]),
      Number(m2[3])
    );
    return new Date(t).toISOString().slice(0, 10);
  }
  return s.slice(0, 10);
}

/**
 * ★★ 两个日期值是否代表【同一天】★★
 * ★ ★ 因为 To Do 只有日期粒度，★ 所以只能比天，★ 不能比时刻 ★★
 */
function sameDate(a, b, aIsGraph, bIsGraph) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return bjDay(a, !!aIsGraph) === bjDay(b, !!bIsGraph);
}

/**
 * ★★★ 把 Notion 的日期值转成 Graph 的 dateTimeTimeZone ★★★
 *
 * ★ Graph 的规则（★ 官方文档 + 2026-11-09 实测确认 ★）：★★
 * ★   ① dueDateTime：★ 【忽略时刻部分】★ → ★ 取【指定时区的午夜】存成 UTC ★
 * ★      写 "2026-11-21" + CST → 存 UTC "2026-11-20T16:00" ★
 * ★      写 "2026-11-21T12:00:00" + CST → ★ 一样存成 "2026-11-20T16:00" ★★
 * ★      ⇒ ★ 时刻写了也白写，★ 所以统一传 T00:00:00（★ 语义最清楚 ★）★★
 * ★   ② reminderDateTime：★ 【保留时刻】★★
 * ★      写 "2026-11-25T16:00:00" + CST → 存 UTC "2026-11-25T08:00" ★
 * ★      ⇒ ★ 北京 16:00 完美还原 ★★
 *
 * ★ ★★ 【★ 2026-11-09 修：★ due 的时刻从 12:00 改成 00:00 ★】★★★ ★
 * ★   原来用 12:00 是为了绕开「跨天」问题，★ 但那其实是【读的时候】没做时区换算 ★
 * ★   现在读用 graphDueToBjDay（★ 加 8 小时 ★），★ 写就用 00:00 ★★
 * ★   ⇒ ★ 读写对称，★ 不会再出现「差一天」★★
 *
 * @param val        Notion 的日期字符串
 * @param endOfDay   true = 取该日【零点】（★ 用作 due ★）
 * @returns { dateTime, timeZone } 或 null
 */
function toGraphDate(val, endOfDay) {
  if (!val) return null;
  const s = String(val);

  // ★ ★★ 【★ 2026-11-09 修：★ Notion 侧现在存【纯日期】★★ ★
  // ★ 纯日期 → Graph 存「该时区午夜」→ ★ 读回来加 8 小时正好还原 ★★
  const pure = s.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (pure) {
    if (!endOfDay) return null;
    return {
      dateTime: pure[1] + "T00:00:00",
      timeZone: "China Standard Time",
    };
  }

  const m = s.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2}))?(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?/);
  if (!m) return null;

  const day = m[1];
  const tz = m[5];
  // ★ ★ ★ 有偏移 → ★ 先换算成北京日期 ★★★ ★
  // ★   Notion 存 "2026-11-21T00:00:00.000+08:00" → ★ 北京日期就是 11-21 ★
  // ★   Notion 存 "2026-11-20T16:00:00.000+00:00" → ★ 北京日期是 11-21 ★★
  let bjDay = day;
  if (tz) {
    const iso = day + "T" + (m[2] || "00") + ":" + (m[3] || "00") + ":" + (m[4] || "00") +
      (tz === "Z" ? "Z" : tz);
    const t = Date.parse(iso);
    if (!isNaN(t)) {
      bjDay = new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);
    }
  }

  if (!m[2]) {
    if (!endOfDay) return null;
    return { dateTime: bjDay + "T00:00:00", timeZone: "China Standard Time" };
  }

  // ★ ★★ 提醒：★ 保留时刻（★ Graph 会精确保留 ★）★★
  // ★ ★ 时刻必须先换算成北京时间 ★★
  let hh = m[2];
  let mm = m[3] || "00";
  if (tz) {
    const iso = day + "T" + hh + ":" + mm + ":00" + (tz === "Z" ? "Z" : tz);
    const t = Date.parse(iso);
    if (!isNaN(t)) {
      const bj = new Date(t + 8 * 3600 * 1000);
      bjDay = bj.toISOString().slice(0, 10);
      hh = bj.toISOString().slice(11, 13);
      mm = bj.toISOString().slice(14, 16);
    }
  }

  // ★ ★★ 00:00 = 【没指定时刻】，★ 不当成真的提醒时间 ★★
  if (!endOfDay && hh === "00" && mm === "00") {
    return null;
  }

  if (endOfDay) {
    return { dateTime: bjDay + "T00:00:00", timeZone: "China Standard Time" };
  }
  return { dateTime: bjDay + "T" + hh + ":" + mm + ":00", timeZone: "China Standard Time" };
}

/**
 * ★★★ 计算一条任务的提醒时刻 ★★★
 *
 * ★★★★ 【★ 2026-11-09 定稿（★ 按用户最终澄清 ★）★★★★ ★
 * ★ ★★ Notion 与 To Do 的关键不对称（★ 用户说明 ★）：★★
 * ★   ★ Notion：★ 「日期」= 任务日期 + 任务时间（★ 两者一体，★ 原生一个属性 ★）★★
 * ★            ★ 「提醒时间」= 独立属性，★ 可设为任务前 / 提前一天 ★★
 * ★   ★ To Do：  ★ 任务【不能设具体时间】★★
 * ★            ★ 设了提醒才带时间，★ 而这个时间【就是提醒时间】★★
 * ★ ★★ ⇒ ★ To Do 侧【没有独立的任务时间】★★
 * ★ ★★ ⇒ ★ 那个时刻【同时套进两处】★★
 * ★ ★★   ① 「日期」     = 到期日 + 时刻（★ = Notion 原生的任务时间 ★）★★
 * ★ ★★   ② 「提醒时间」 = 同一时刻（★ = Notion 原生的提醒 ★）★★
 * ★ ★★ ★ 两处都是 Notion 本来就有的属性，★ 不新增任何列 ★★★★
 *
 * ★ ★★ 读取规则：★★
 * ★   ① 「提醒时间」属性有值 → ★ 用它（★ 这是独立的提醒，★ 可提前一天 ★）★★
 * ★   ② 否则「日期」带时刻 → ★ 用日期里的时刻（★ = 任务时间 ★）★★
 * ★   ③ 都没有 → ★ 不提醒 ★
 *
 * @param dueVal      Notion 的「日期」值
 * @param reminderVal Notion 的「提醒时间」值
 */
function computeReminder(dueVal, reminderVal) {
  // ★ ★ ① 「提醒时间」属性优先（★ Notion 原生的独立提醒 ★）★★
  if (reminderVal) {
    const bj = bjMoment(reminderVal, false);
    if (bj && /T\d{2}:\d{2}$/.test(bj)) {
      return { dateTime: bj + ":00", timeZone: "China Standard Time" };
    }
  }
  // ★ ★ ② 退回「日期」里的时刻（★ = Notion 原生的任务时间 ★）★★
  if (dueVal) {
    const bj = bjMoment(dueVal, false);
    if (bj && /T\d{2}:\d{2}$/.test(bj)) {
      return { dateTime: bj + ":00", timeZone: "China Standard Time" };
    }
  }
  return null;
}

/**
 * ★★★ 把【北京日期】写成 Notion 的【纯日期】值 ★★★
 *
 * ★★★ 为什么必须写纯日期（★ 2026-11-09 实测踩出来的 ★）★★★
 * ★ Graph 返回的 dueDateTime 是【UTC 挂钟】，★ 直接塞进 Notion 会出两个错：★★
 * ★   ① 日期部分【少一天】（★ UTC 的 11-20T16:00 在 Notion 里是 11-20 ★）★★
 * ★   ② 多出一个【时刻】（★ Notion 会显示成 "11月20日 16:00" ★）★★
 * ★ ⇒ ★ 而 Notion 的【今日待办】筛选是按属性值里的日期判定的 ★
 * ★ ⇒ ★ 少了那天/带了时刻 → ★★ 今天的任务【不显示】★★
 *
 * @param bjDayStr 北京日期（★ "YYYY-MM-DD" ★）
 * @returns {String} "YYYY-MM-DD"（★ 不带时刻 ★）
 */
function notionDateValue(bjDayStr) {
  if (!bjDayStr) return null;
  const m = String(bjDayStr).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

/**
 * ★★★ 把【北京时刻】写成 Notion 的【带时刻值】 ★★★
 *
 * ★ 必须带 +08:00 偏移，★ 否则 Notion 会按 UTC 显示 → ★ 差 8 小时 ★
 * ★ 例：★ 北京 2026-11-21 16:00 → "2026-11-21T16:00:00.000+08:00" ★
 *
 * @param bjMomentStr 北京时刻（★ "YYYY-MM-DDTHH:mm" ★）
 * @returns {String}
 */
function notionMomentValue(bjMomentStr) {
  if (!bjMomentStr) return null;
  const m = String(bjMomentStr).match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/);
  if (!m) return null;
  return m[1] + "T" + m[2] + ":" + m[3] + ":00.000+08:00";
}

/**
 * ★★★★ 把【北京日期 + 北京时刻】合成 Notion「日期」属性的值 ★★★★
 *
 * ★★★★ 【★ 2026-11-09 实测：★ Notion 的筛选对带时刻【照样命中】★★★★ ★
 * ★ ★★ 实验记录（★ 在「今日待办」视图里逐个试 ★）：★★
 * ★   纯日期 "2026-11-09"                    → ★ 命中 ✔
 * ★   带时刻 "2026-11-09T16:00:00.000+08:00" → ★ 命中 ✔
 * ★   带时刻 "2026-11-09T08:00:00.000Z"      → ★ 命中 ✔
 * ★   带时刻 "2026-11-09T16:00:00.000"       → ★ 命中 ✔
 * ★ ⇒ ★★ 四种格式【全部命中】★★
 * ★ ⇒ ★★ 之前"带时刻就筛不出来"的判断【是错的】★★
 * ★ ★★ 真正让今天的任务不显示的，★ 是【日期值本身错了】（★ 少一天 ★）★★
 * ★ ★★ 既然带时刻也能命中，★ 那就【日期和时刻一起显示】★ ★★ 用户一眼看到几点 ★★
 *
/**
 * ★★★★ 【★ 2026-11-09 定稿（★ 按用户最终澄清 ★）★★★★ ★
 * ★ ★★ Notion 与 To Do 的关键不对称（★ 用户说明 ★）：★★
 * ★   ★ Notion：★ 「日期」= 任务日期 + 任务时间（★ 两者一体，★ 原生一个属性 ★）★★
 * ★            ★ 「提醒时间」= 独立属性，★ 可设为任务前 / 提前一天 ★★
 * ★   ★ To Do：  ★ 任务【不能设具体时间】★★
 * ★            ★ 设了提醒才带时间，★ 而这个时间【就是提醒时间】★★
 * ★ ★★ ⇒ ★ To Do 侧【没有独立的任务时间】★★
 * ★ ★★ ⇒ ★ 那就把 To Do 的那个时刻【同时套进两处】★★
 * ★ ★★   ① 「日期」     = 到期日 + 时刻（★ = Notion 原生的任务时间 ★）★★
 * ★ ★★   ② 「提醒时间」 = 同一时刻（★ = Notion 原生的提醒 ★）★★
 * ★ ★★ ★★ 两处都是 Notion【本来就有的属性】，★ 不新增任何列 ★★★★
 * ★ ★★
 * ★ ★★ 为什么「日期」必须带时刻（★ 实测踩出来的 ★）：★★
 * ★   ★ 「今日待办」视图的筛选是 date_is_relative_to + surrounding day ★
 * ★   ★ ★ ★ 纯日期值 → ★ 客户端按「当天 00:00」定位 ★★
 * ★   ★ ★ ★ 带时刻的值 → ★ 客户端按【真实时刻】定位 ★★
 * ★   ★ ★ ★ ★★ 两者判定基准不同 → ★ 纯日期的【客户端筛不出来】★★
 * ★   ★ ★ ★ ★★ 服务端 query 能查到，★ 客户端界面看不到 → ★★ 极难察觉 ★★
 * ★   ★ ★ ★ ★★ 用户实测：★「带时刻的待办在今日待办能显示」★★
 * ★   ★ ★ ★ ★★ ⇒ ★ 日期一律带时刻（★ 有提醒就带，★ 没提醒就纯日期 ★）★★
 *
 * @param bjDayStr    北京日期（★ "YYYY-MM-DD" ★）
 * @param bjMomentStr 北京时刻（★ "YYYY-MM-DDTHH:mm" ★，★ 没有就写纯日期 ★）
 * @returns {String}
 */
function notionDateWithMoment(bjDayStr, bjMomentStr) {
  if (!bjDayStr) return null;
  const day = String(bjDayStr).slice(0, 10);

  // ★ 没有时刻 → ★ 纯日期（★ Notion 显示"11月9日" ★）
  const m = String(bjMomentStr || "").match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/);
  if (!m) return day;

  // ★ ★★ 提醒时刻与到期日【不同天】→ ★ 日期只写日期 ★★
  // ★ ★★ 原因：★ 提前一天提醒时，★ 那个时刻【不属于到期日】★★
  // ★ ★★ ★ ★ 那个时刻归「提醒时间」属性管（★ Notion 原生就支持 ★）★★
  if (m[1] !== day) return day;

  // ★ ★★ 同天 → ★ 日期带时刻（★ Notion 原生任务时间 ★）★★
  // ★ ★★ ★ 强制带 +08:00 偏移，★ 否则 Notion 按 UTC 显示 → ★ 差 8 小时 ★★
  return day + "T" + m[2] + ":" + m[3] + ":00.000+08:00";
}

/**
 * ★★★ Graph 的 dueDateTime → 北京日期 ★★★
 *
 * ★★★★ 【★ 2026-11-09 实测确认的 Graph 语义 ★★★★】★★★★
 * ★ Graph 把 dueDateTime 存成【指定时区的午夜】：★★
 * ★   写入 "2026-11-21" + China Standard Time → 服务端存 UTC "2026-11-20T16:00" ★
 * ★   （★ 2026-11-21 00:00 CST == 2026-11-20 16:00 UTC ★）★★
 * ★ ⇒ ★ 所以【北京时间午夜】在 UTC 里【固定落在前一天的 16:00】★★
 * ★ ⇒ ★ 读回后【加 8 小时】才是北京日期 ★★
 * ★
 * ★ ★ 全部 769 条实测：703 条是 16:00 形态，61 条是 00:00 形态 ★
 * ★ ★ 两种形态【加 8 小时都得到正确的北京日期】★★
 * ★ ★ （00:00 那批是重复任务的实例，★ 加 8h 后仍是同一天 ★）★★
 *
 * @param graphDateTime Graph 的 dueDateTime.dateTime（★ UTC 挂钟 ★）
 * @returns {String} "YYYY-MM-DD"（★ 北京日期 ★）
 */
function graphDueToBjDay(graphDateTime) {
  if (!graphDateTime) return "";
  const s = String(graphDateTime);
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/);
  if (!m) return s.slice(0, 10);
  const t = Date.UTC(
    Number(m[1].slice(0, 4)),
    Number(m[1].slice(5, 7)) - 1,
    Number(m[1].slice(8, 10)),
    Number(m[2]),
    Number(m[3])
  );
  return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * ★★★ Graph 的 reminderDateTime → 北京时刻 ★★★
 *
 * ★★ ★★ 【★ 提醒和 due 的语义完全不同 ★★ ★★】★★
 * ★ due 是【日期】→ Graph 存成【午夜】★★
 * ★ reminder 是【真实瞬时】→ Graph 存成【真正的那个时刻】★★
 * ★   实测：★ 提醒 08:00 UTC 分布最多，★ 加 8h = 北京 16:00 ★
 * ★        ★ 和 Notion 里那些"污染"时刻【完全吻合】★★
 * ★        ★ → 反证：★ Notion 日期里的时刻【本来就是 To Do 的提醒时刻】★★
 *
 * @param graphReminder Graph 的 reminderDateTime.dateTime（★ UTC 挂钟 ★）
 * @returns {String} "YYYY-MM-DDTHH:mm"（★ 北京时刻 ★）
 */
function graphReminderToBjMoment(graphReminder) {
  if (!graphReminder) return "";
  const s = String(graphReminder);
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/);
  if (!m) return s.slice(0, 16);
  const t = Date.UTC(
    Number(m[1].slice(0, 4)),
    Number(m[1].slice(5, 7)) - 1,
    Number(m[1].slice(8, 10)),
    Number(m[2]),
    Number(m[3])
  );
  return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 16);
}

/**
 * ★★★ To Do 任务的重复规则 → Notion 可读的描述 ★★★
 *
 * ★★★ 【★ 2026-11-09 新增 ★】★★★ ★
 * ★ 用户说：★「以后重复任务与提醒我都可以在 To Do 设置」★★
 * ★ ⇒ ★ Notion 侧只需要【看懂】它是重复的，★ 并把规律显示出来 ★★
 *
 * @param recurrence Graph 的 recurrence 对象（★ 没有就返回空串 ★）
 * @returns {String} 如「每周六」「每天」「每 2 周」
 */
function describeRecurrence(recurrence) {
  if (!recurrence) return "";
  const p = recurrence.pattern || {};
  const r = recurrence.range || {};

  const wd = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  const cn = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

  let base = "";
  if (p.type === "daily") base = "每天";
  else if (p.type === "weekly") {
    const days = (p.daysOfWeek || []).map((d) => {
      const i = wd.indexOf(d);
      return i >= 0 ? cn[i] : d;
    });
    // ★ ★ "每周" + "周六" → "每周六"（★ 不能写成"每周周六" ★）★★
    base = days.length ? "每" + days.join("、") : "每周";
  } else if (p.type === "absoluteMonthly") base = "每月";
  else if (p.type === "relativeMonthly") base = "每月";
  else if (p.type === "absoluteYearly") base = "每年";
  else if (p.type === "relativeYearly") base = "每年";
  else base = p.type || "";

  const interval = p.interval && p.interval > 1 ? "每 " + p.interval + " " : "";
  let unit = "";
  if (p.type === "daily") unit = "天";
  else if (p.type === "weekly") unit = "周";
  else if (p.type === "absoluteMonthly" || p.type === "relativeMonthly") unit = "个月";
  else if (p.type === "absoluteYearly" || p.type === "relativeYearly") unit = "年";

  let out = (p.interval && p.interval > 1 ? "每 " + p.interval + unit : base);
  if (p.interval && p.interval > 1 && p.type === "weekly") {
    out = "每 " + p.interval + " 周" + ((p.daysOfWeek || []).length
      ? "（" + (p.daysOfWeek || []).map((d) => { const i = wd.indexOf(d); return i >= 0 ? cn[i] : d; }).join("、") + "）"
      : "");
  }

  if (r.type === "endDate" && r.endDate && r.endDate !== "0001-01-01") {
    out += "，至 " + r.endDate;
  } else if (r.type === "numbered" && r.numberOfOccurrences) {
    out += "，共 " + r.numberOfOccurrences + " 次";
  } else {
    out += "，无结束";
  }
  return out;
}

/** 状态归一 */
function normStatus(v) {
  if (!v) return "";
  return String(v).trim();
}

/** 通用归一 */
function norm(v) {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.map(norm).sort().join(",");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v).trim();
}

/** 两个值是否相等（★ 归一后比 ★） */
function same(a, b) {
  return norm(a) === norm(b);
}

// ════════════════════════════════════════════
// ★ 四、三方合并 ★
// ════════════════════════════════════════════

/**
 * ★★ 把【北京时间的日期+时刻】归一 ★★
 *
 * ★ Graph 返回 UTC（★ 不带 Z ★），★ Notion 带 +08:00 偏移
 * ★ ★ 两者都要转成【北京时间】才能比 ★★
 *
 * ★★★ 【★ 2026-11-09 修：★ 绝不能依赖【本机时区】★★★】★★
 * ★★★ 血泪教训：★★
 * ★   Notion 的值带 +08:00，★ 但 toGraphDate 会把偏移【剥掉】★
 * ★   → 只剩 "2026-11-09T10:00:00"（★ 没有时区信息 ★）★★
 * ★   → ★★ 如果直接 Date.parse(它)，★ JS 会按【运行机器的本地时区】解析 ★★ ★
 * ★   → ★★ 本地跑（北京）= 10:00 ✓ ★★ 云端跑（GitHub runner = UTC）= 18:00 ✘ ★★
 * ★   → ★★ 于是云端把 18:00 推给 Graph → ★★ Graph 存成 10:00 UTC ★★
 * ★   → ★★ To Do 里提醒延后 8 小时 ★★ ★★
 * ★★★ 修法：★★
 * ★   ① isGraph=true → ★ 明确按 UTC 解析 ★（Graph 的值本来就是 UTC）★★
 * ★   ② isGraph=false → ★★ 明确按【北京时间 +08:00】解析 ★★（★ 不看本机时区 ★）★★
 *
 * @param v    日期时间字符串
 * @param isGraph true = Graph 返回的值（★ UTC，★ 且不带 Z ★）
 * @returns "YYYY-MM-DDTHH:mm" 或 ""
 */
function bjMoment(v, isGraph) {
  if (!v) return "";
  const s = String(v);

  // ★ ① 纯日期 → 没有时刻 ★
  const pure = s.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (pure) return pure[1];

  // ★ ② Graph 的值：★ UTC 但不带 Z ★ → 补 Z 再转北京时间 ★
  if (isGraph) {
    const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/);
    if (m) {
      const t = Date.parse(m[1] + "T" + m[2] + ":" + m[3] + ":00Z");
      if (!isNaN(t)) {
        const bj = new Date(t + 8 * 3600 * 1000);
        return bj.toISOString().slice(0, 16);
      }
    }
    return s.slice(0, 16);
  }

  // ★ ③ Notion 侧：★ ★★ 不依赖本机时区 ★★ ★
  // ★ ★ ③-a 有明确偏移（★ "…+08:00" / "…Z" ★）→ ★ 按偏移解析 ★
  const withTz = s.match(
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/
  );
  if (withTz) {
    const tz = withTz[5];
    // ★ 显式带偏移 → ★ 直接用它解析，★ 不用本机时区 ★
    const iso =
      withTz[1] + "T" + withTz[2] + ":" + withTz[3] + ":" + (withTz[4] || "00") +
      (tz ? (tz === "Z" ? "Z" : tz) : "+08:00");
    const t = Date.parse(iso);
    if (!isNaN(t)) {
      const bj = new Date(t + 8 * 3600 * 1000);
      return bj.toISOString().slice(0, 16);
    }
  }

  // ★ ★ ③-b 没有偏移（★ "2026-11-09T10:00:00" ★）★★
  // ★ ★ 【★ 关键：★ 明确按北京时间处理，★ 不用 Date.parse 的本机默认 ★】★★
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/);
  if (m) {
    // ★ 手动构造 UTC 时间戳：★ 把北京时间当成 UTC 解析，★ 再减 8 小时 ★
    const t = Date.UTC(
      Number(m[1].slice(0, 4)),
      Number(m[1].slice(5, 7)) - 1,
      Number(m[1].slice(8, 10)),
      Number(m[2]),
      Number(m[3])
    );
    // ★ 减 8 小时 → ★ 得到「北京时间的 UTC 表示」★★
    return new Date(t - 8 * 3600 * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 16);
  }

  return s.slice(0, 16);
}

/**
 * ★★ 两个提醒时刻是否相同 ★★
 *
 * ★ ★ 提醒必须按【时刻】比，★ 不能按天比 ★★
 * ★ （★ 15:00 和 16:00 是完全不同的提醒 ★）★★
 */
function sameMoment(a, b, aIsGraph, bIsGraph) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return bjMoment(a, !!aIsGraph) === bjMoment(b, !!bIsGraph);
}

// ════════════════════════════════════════════

/**
 * ★★ 核心：三方合并单个字段 ★★
 *
 * @param base   基线值（★ 上次同步后的值，★ 没有则 null ★）
 * @param cur    当前值（★ 本次读到的 ★）
 * @param other  对方值（★ 本次读到的 ★）
 * @param strat  冲突策略：notion / todo / newer
 * @param stamps 双方的时间戳 { n: xxx, t: xxx }
 * @param cmp    比较方式：★
 *   "date"     = 按【天】比 ★
 *   "reminder" = 按【北京时间的时刻】比 ★
 *   缺省       = 字符串比 ★★
 * @returns { value, action, conflict }
 *   action: "keep" | "push" | "pull" | "both-same"
 */
function merge3(base, cur, other, strat, stamps, cmp) {
  // ★ ★ 比较函数（★ 按字段类型选 ★）★★
  let eq;
  if (cmp === "date") eq = sameDate;
  else if (cmp === "reminder") eq = sameMoment;
  else eq = same;

  const curChanged = base === null ? true : !eq(base, cur);
  const otherChanged = base === null ? false : !eq(base, other);

  // ★ 情况 1：只有一边变了 → 采用变了的那边 ★
  if (curChanged && !otherChanged) {
    return { value: cur, action: "push", conflict: false };
  }
  if (!curChanged && otherChanged) {
    return { value: other, action: "pull", conflict: false };
  }

  // ★ 情况 2：两边都没变 → 不用动 ★
  if (!curChanged && !otherChanged) {
    return { value: cur, action: "keep", conflict: false };
  }

  // ★ 情况 3：两边都变了 ★
  if (eq(cur, other)) {
    // ★ 值一样 → 不用动 ★
    return { value: cur, action: "keep", conflict: false };
  }

  // ★ 值不同 → 按策略裁决 ★
  let winner;
  if (strat === "notion") {
    winner = cur;
  } else if (strat === "todo") {
    winner = other;
  } else {
    // ★ newer：★ 谁改得晚听谁的 ★
    const nt = stamps && stamps.n ? stamps.n : 0;
    const tt = stamps && stamps.t ? stamps.t : 0;
    winner = nt >= tt ? cur : other;
  }
  return {
    value: winner,
    action: winner === cur ? "push" : "pull",
    conflict: true,
  };
}

// ════════════════════════════════════════════
// ★ 五、字段值提取（★ 从 Notion 属性 / To Do 任务里取值 ★）
// ════════════════════════════════════════════

/** 取 Notion 属性值（★ 按类型 ★） */
function readNotionProp(props, name) {
  const p = props[name];
  if (!p) return null;
  const t = p.type;
  if (t === "title") return p.title.map((x) => x.plain_text).join("");
  if (t === "rich_text") return p.rich_text.map((x) => x.plain_text).join("");
  if (t === "status") return p.status ? p.status.name : null;
  if (t === "select") return p.select ? p.select.name : null;
  if (t === "multi_select") return p.multi_select.map((x) => x.name);
  if (t === "checkbox") return p.checkbox;
  if (t === "date") return p.date ? p.date.start : null;
  if (t === "relation") return p.relation.map((r) => r.id);
  if (t === "formula") {
    const f = p.formula;
    if (f.type === "string") return f.string;
    if (f.type === "checkbox") return f.checkbox;
    if (f.type === "date") return f.date ? f.date.start : null;
  }
  return null;
}

/** 取 To Do 任务值 */
function readTodoProp(task, field) {
  if (!task) return null;
  const v = task[field];
  if (field === "dueDateTime") {
    return v ? v.dateTime : null;
  }
  return v === undefined ? null : v;
}

// ════════════════════════════════════════════
// ★ 六、导出 ★
// ════════════════════════════════════════════

// ════════════════════════════════════════════
// ★ 三点五、To Do 列表 ↔ Notion 类别 映射 ★
// ════════════════════════════════════════════

/**
 * ★★★★ 【★ 2026-11-10 新增：★ 列表/类别 的三方裁决 ★★★★ ★
 *
 * ★ ★★ 解决什么问题（★ 用户实测报的两个 bug 的共同根因 ★）：★★
 * ★ ★★
 * ★ ★★ ① 用户在 To Do 手动把「继续交易提醒系统开发」从「收集」移到「任务」★★
 * ★ ★★    ⇒ ★ 当时进去了 ★ ★ 但过一两分钟【又回到收集】★★
 * ★ ★★
 * ★ ★★ ② 用户在 To Do 手动把「看《缠论概念梳理》视频」从「备忘」移到「学习」★★
 * ★ ★★    ⇒ ★ To Do 侧没被还原 ★ ★ 但 Notion 侧类别也没跟着改 ★★★★
 * ★ ★★
 * ★ ★★ 共同根因：★ 归位轮【只看 Notion 类别】★ → ★ 单向 ★★
 * ★ ★★   ⇒ ★ 用户在 To Do 侧的改动被【无视】★★ → ★ 被 Notion 的旧值拉回去 ★★
 * ★ ★★
 * ★ ★★ 修法：★ 三方裁决（★ 用基线当「第三份证据」★★）★★
 * ★ ★★   base.tl = 上轮同步后 To Do 侧所在列表（★ 归一化 ★）★★
 * ★ ★★   base.nc = 上轮同步后 Notion 侧类别名 ★★
 * ★ ★★
 * ★ ★★   · 只有 To Do 变了 → ★ 用户在 To Do 改的 → ★ 【写回 Notion 类别】★★
 * ★ ★★   · 只有 Notion 变了 → ★ 用户在 Notion 改的 → ★ 【搬 To Do 任务】★★
 * ★ ★★   · 两边都没变 → ★ 无事可做 ★★
 * ★ ★★   · 两边都变了 → ★ 按【谁更新】裁决（★ 用 lastModifiedDateTime ★）★★
 * ★ ★★
 * ★ ★★ ★★ 关键：★ 移动任务会【换 ID】★★ → ★ 归位轮搬完之后要回写新 ID ★★
 * ★ ★★ ★★ 否则下一轮按旧 ID 找不到 → ★ 无限重复搬 ★★★★
 *
 * @param {Object} p
 * @param {string} p.todoList   To Do 侧当前所在列表名（★ 原始显示名 ★）
 * @param {string} p.notionCat  Notion 侧当前类别名
 * @param {Object} p.base       基线条目（★ 可能为 null ★）
 * @param {Number} p.todoTime   To Do 侧 lastModifiedDateTime（★ 毫秒 ★）
 * @param {Number} p.notionTime Notion 侧 last_edited_time（★ 毫秒 ★）
 * @returns {{ action: String, reason: String }}
 *          ★ action: "pull-cat"（★ 写回 Notion 类别 ★）
 *                    / "push-list"（★ 搬 To Do 任务 ★）
 *                    / "none"（★ 不用动 ★）
 */
function resolveCategoryChange(p) {
  const todoList = p && p.todoList ? String(p.todoList) : "";
  const notionCat = p && p.notionCat ? String(p.notionCat) : "";
  const base = p && p.base ? p.base : null;

  // ★ ★★ 没有基线（★ 从没同步过 ★）→ ★ 不裁决 ★ → ★ 交给归位轮按 Notion 为准 ★★
  if (!base || (!base.tl && !base.nc)) {
    return { action: "none", reason: "无基线记录，按 Notion 类别为准" };
  }

  const baseTl = C_norm(base.tl);
  const baseNc = String(base.nc || "");
  const curTl = C_norm(todoList);
  const curNc = String(notionCat || "");

  const todoChanged = !!baseTl && curTl !== baseTl;
  const notionChanged = !!baseNc && curNc !== baseNc;

  // ★ ★★ 只有 To Do 侧变了 → ★ 用户在 To Do 改的 → ★ 写回 Notion 类别 ★★
  if (todoChanged && !notionChanged) {
    return {
      action: "pull-cat",
      reason:
        "★ 用户在 To Do 把任务移到「" + todoList + "」★ → ★ 写回 Notion 类别 ★",
    };
  }

  // ★ ★★ 只有 Notion 侧变了 → ★ 用户在 Notion 改的 → ★ 搬 To Do 任务 ★★
  if (!todoChanged && notionChanged) {
    return {
      action: "push-list",
      reason:
        "★ 用户在 Notion 改了类别「" + baseNc + "」→「" + curNc +
        "」★ → ★ 搬 To Do 任务 ★",
    };
  }

  // ★ ★★ 两边都变了 → ★ 按【谁更新】裁决 ★★
  if (todoChanged && notionChanged) {
    const tT = p.todoTime || 0;
    const nT = p.notionTime || 0;
    if (tT > nT) {
      return {
        action: "pull-cat",
        reason:
          "★ 两边都改了 ★ ★ 但 To Do 更晚（★ " + new Date(tT).toLocaleString("zh-CN") +
          " ★）★ → ★ 以 To Do 为准 ★",
      };
    }
    return {
      action: "push-list",
      reason:
        "★ 两边都改了 ★ ★ 但 Notion 更晚（★ " + new Date(nT).toLocaleString("zh-CN") +
        " ★）★ → ★ 以 Notion 为准 ★",
    };
  }

  // ★ ★★ 两边都没变 → ★ 但位置不对 → ★ 交给归位轮搬（★ 可能是首次归位 ★）★★
  return { action: "none", reason: "两边都没变" };
}

/**
 * ★★ 列表名的归一化（★ 去 emoji ★ + 去空白 ★）★★
 * ★ ★★ 为什么不直接用 stripEmoji：★ 那个是导出函数，★ 这里做成内部工具 ★★
 */
function C_norm(s) {
  if (!s) return "";
  return stripEmoji(String(s));
}

/**
 * ★★★★ 【★ 2026-11-10 新增：★ 归一化的列表查找 ★★★★ ★
 * ★
 * ★ ★★ 为什么必须有这个（★ 实测踩到 ★）：★★
 * ★ ★★ To Do 的列表 emoji 【会被换掉】★★
 * ★ ★★   备忘 → 新图标 / 学习 → 新图标 / 购物 → 新图标（★ 2026-11-10 实测 ★）★★
 * ★ ★★ 而配置文件 sync-config.json 里写的是【旧 emoji】★★
 * ★ ★★ ⇒ ★ `targets.find(l => l.displayName === wantName)` 【精确匹配会失败】★★
 * ★ ★★ ⇒ ★ 「个人备忘」「学习内容」「购物清单」三个类别的归位【全部被跳过】★★
 * ★ ★★ ⇒ ★ 用户在 Notion 改类别 → ★ To Do 侧【纹丝不动】★★★★ ★
 * ★ ★★
 * ★ ★★ 修法：★ 所有列表查找统一走这个函数 ★★
 * ★ ★★   ① 先精确匹配 ★★ ★ ② 再【去 emoji + 去空白】匹配 ★★
 * ★ ★★
 * ★ @param {Array}  lists  列表数组
 * ★ @param {string} name   目标名字（★ 可以带 emoji，★ 也可以不带 ★）
 * ★ @returns {Object|null}
 */
function findListByName(lists, name) {
  if (!lists || !lists.length || !name) return null;
  // ① 精确匹配
  let hit = lists.find((l) => l.displayName === name);
  if (hit) return hit;
  // ② 归一匹配（★ 去 emoji ★）
  const want = stripEmoji(name);
  if (!want) return null;
  hit = lists.find((l) => stripEmoji(l.displayName) === want);
  return hit || null;
}

/**
 * ★★ 去掉 To Do 列表名里的 emoji / 装饰符 ★★
 * ★
 * ★ To Do 的列表名带 emoji（📥收集 / ❤备忘 / 💵购物 …）
 * ★ 而用户配置的映射键通常是不带 emoji 的纯名字（收集 / 备忘 / 购物 …）
 * ★ ⇒ ★ 两边都要归一化后才能匹配 ★★
 * ★
 * @param s 列表名
 * @returns {String} 归一化后的名字
 */
function stripEmoji(s) {
  if (!s) return "";
  return String(s)
    .replace(/[🀀-🫿☀-➿︀-️←-⇿⬀-⯿ -⁯■-◿]/gu, "")
    .replace(/[s　]+/g, "")
    .trim();
}

/**
 * ★★ 查 To Do 列表名对应的 Notion 类别名 ★★
 * ★
 * ★ 匹配顺序：★ 先精确匹配，★ 再【去 emoji 后】匹配 ★★
 * ★ 这样配置文件里写 "收集" 或 "📥收集" 都能命中 ★
 * ★
 * @param map     {Object} 列表名 → 类别名
 * @param listName To Do 列表显示名
 * @returns {String} 类别名（★ 没匹配到返回空串 ★）
 */
function categoryOfList(map, listName) {
  if (!map || !listName) return "";
  if (map[listName]) return map[listName];
  const bare = stripEmoji(listName);
  for (const k of Object.keys(map)) {
    if (stripEmoji(k) === bare) return map[k];
  }
  return "";
}

/**
 * ★★ 查 Notion 类别名对应的 To Do 列表名 ★★
 * ★
 * @param map     {Object} 列表名 → 类别名
 * @param catName Notion 类别名
 * @returns {String} 列表名（★ 没匹配到返回空串 ★）
 */
function listOfCategory(map, catName) {
  if (!map || !catName) return "";
  for (const k of Object.keys(map)) {
    if (map[k] === catName) return k;
  }
  return "";
}

/**
 * ★ ★★★★ 【★ 2026-11-10 新增：★ 多类别安全写回 ★】★★★ ★
 *
 * ★ ★★ 背景（★ 用户 2026-11-10 指出 ★）：★★
 * ★   ★「Notion 一个任务可以设【多个类别】，★ 而 To Do 只能选【一个分类】」★★
 * ★   ★ → ★ Notion 的「类别」是【多值 relation】★★
 * ★   ★ → ★ 但 Notion API 写 relation 时是【整组替换】★★
 * ★   ★ → ★ 原来写 `relation: [{id: newCatId}]` → ★ 【你设的其它类别全被抹掉】★★
 * ★
 * ★ ★★ 修法：★★
 * ★   ★ 写回时【保留原有的其它类别】★★ → ★ 只把【映射到 To Do 列表的那个类别】换掉 ★★
 * ★   ★ · 其它类别（★ 你自己设的 ★）→ ★ 原样保留 ★★
 * ★   ★ · 与 To Do 列表对应的类别 → ★ 替换成新的 ★★
 *
 * @param {Array}  currentIds  当前 Notion 上的全部类别 ID
 * @param {String} newCatId    新的类别 ID（★ 要写进去的 ★）
 * @param {String} oldCatId    旧的类别 ID（★ 要被替换掉的 ★）
 * @returns {Array} 写回用的完整 ID 数组
 */
function mergeCategoryIds(currentIds, newCatId, oldCatId) {
  const cur = Array.isArray(currentIds) ? currentIds.filter(Boolean) : [];
  const out = [];
  // ★ 保留其它类别（★ 去掉【旧的那个】和【重复的】★★）
  for (const id of cur) {
    if (id === oldCatId) continue;   // ★ 旧的会被新的取代 ★
    if (id === newCatId) continue;   // ★ 新的稍后统一加 ★
    if (out.indexOf(id) >= 0) continue;
    out.push(id);
  }
  // ★ 加上新的（★ 放在最后 ★ → ★ 它成为 relIds[0] ★ → ★ 代码取第一个时就是它 ★）
  if (newCatId) out.push(newCatId);
  return out;
}
/**
 * ★ ★★★ 【★ 2026-11-09 晚：★ 删除判定 —— 【连续多轮】才算真删除 ★】★★★ ★
 *
 * ★ ★★ 根因（★ 踩出来的 ★）：★★
 * ★   ★ Graph 的列表 API【会偶发返回不全】★★
 * ★   ★   （★ 实测：★ 重复任务会整条从列表里消失 ★）★★
 * ★   ★ → ★ 某一轮读不到某个任务 ★ → ★ 单轮判据就误判成「用户删除了」★★
 * ★   ★ → ★ 把正常的任务标成「完成」★ → ★ 用户看到「任务消失」「勾选没反应」★★
 * ★   ★ ★★ 「冥想」就是这么被误标的 ★★
 *
 * ★ ★★ 修法：★★
 * ★   ★ 第一次发现读不到 → ★ 只记录时间，★ 【不动作】★★
 * ★   ★ 连续【MISS_TOLERANCE_MS】★ 之后还读不到 → ★ 才判真删除 ★★
 *
 * @param baseline 基线
 * @param key      To Do ID
 * @param now      当前时间戳
 * @returns {Boolean} true = 确认删除
 */
const MISS_TOLERANCE_MS = 5 * 60 * 1000;   // ★ 5 分钟 ★

/**
 * ★ ★★★ 【★ 2026-11-13 重写：★ 真正的「连续多轮读不到」判据 ★】★★★ ★
 *
 * ★ ★★ 旧实现（★ 用 u 代理 ★）的致命缺陷（★ 实测取证 ★）：★★
 * ★   · u = 【最后一次成功配对时间】★★，故障期间【整轮 exit 1 不写基线】⇒ ★ u 停在故障前 ★★
 * ★   · 2026-11-13 Graph 断 11.5 小时 ⇒ ★ 恢复后第一轮 ★ ★ 任何被漏返的任务 ★★
 * ★     ★ → now - u 远超 5 分钟 ⇒ ★★ 立刻判删除（★ 5 分钟容忍期完全失效 ★）★★★ ★
 * ★   · 注释里写了 miss（★ 首次发现读不到的时间 ★）★ ★ 但【代码从未实现】★★ ★★
 *
 * ★ ★★ 新实现：★ miss 由 markMissing() 在【本轮真的读不到】时写入 ★★
 * ★   · ★ 配对成功 ⇒ ★ setBaseline 把 miss 清成 0 ★★ ⇒ ★ 计数归零 ★★ ★
 * ★   · ★ 只有【连续 5 分钟每轮都读不到】★ ★ 才判真删除 ★★★ ★
 * ★   · ★ 故障期间根本没跑 ⇒ ★ miss 不会被写 ⇒ ★ 恢复后第一轮【不会】误删 ★★★ ★
 *
 * @returns {Boolean} 可以判「真删除」了吗
 */
function confirmDeleted(baseline, key, now) {
  if (!baseline) return false;
  const e = baseline[key];
  if (!e) return false;

  // ══════════════════════════════════════════════════════════════
  // ★ ★★★ 【★ 2026-11-13：★ 熔断闸门【下沉到这里】★★】★★★ ★
  // ══════════════════════════════════════════════════════════════
  // ★ ★★ 为什么下沉（★ 这是用户说「看不懂」的第 4 点的最优解 ★）：★★
  // ★   · 原来闸门只在 buildPairs 里 ⇒ ★ 归位轮那一处 confirmDeleted 【绕过闸门】★★ ★
  // ★   · 4 个调用点分散 ⇒ ★ 以后再加调用点还会漏 ★★
  // ★   · ⇒ ★★ 【★ 把闸门放进判据本身 ★】★★ ⇒ ★★ 所有调用点【自动受保护】★★★ ★★
  // ★   · ★ 这正是「判据能失败 + 保护按字段精确」的做法 ★★
  // ★
  // ★ ★★ 闸门内容（★ 与 buildPairs 里那两道【完全一致】★★）：★★
  // ★   ① 基线最新 u 距今 > 30 分钟 ⇒ ★ 同步链刚从长故障恢复 ⇒ ★ 证据不可信 ⇒ ★ 不删 ★★
  // ★   ② 本轮 To Do 活跃数 < 基线活跃数一半（★ graphThinned 由调用方标记 ★）★ ⇒ ★ 不删 ★★
  // ★
  // ★ ★★ 【★ 注意 ★】：★ 这里【只读】★ ★ 不改 baseline ★★（★ 副作用留在 markMissing ★）★★
  const BASELINE_FRESH_MS = 60 * 60 * 1000;
  let newestU = 0;
  for (const bk of Object.keys(baseline)) {
    if (String(bk).indexOf("__") === 0) continue;   // ★ 跳过闸门标记 ★
    const bu = (baseline[bk] && baseline[bk].u) || 0;
    if (bu > newestU) newestU = bu;
  }
  if (!newestU || (now - newestU) > BASELINE_FRESH_MS) return false;
  if (baseline.__degraded === true) return false;

  const miss = e.miss || 0;
  // ★ 没记过 miss ⇒ ★ 从【这一轮】才开始读不到 ⇒ ★ 【绝不】判删除 ★★
  if (!miss) return false;
  return now - miss >= MISS_TOLERANCE_MS;
}

/**
 * ★ ★★★ 【★ 2026-11-13 ★】★ 让调用方把「Graph 读数骤降」标记进基线对象 ★
 * ★ 用非条目键（★ 双下划线开头 ★）⇒ ★ 不会被 pruneBaseline 当条目清掉 ★★
 */
function setGraphDegraded(baseline, degraded, activeTodo, activeBase) {
  if (!baseline) return;
  if (degraded) {
    baseline.__degraded = true;
    baseline.__activeTodo = activeTodo || 0;
    baseline.__activeBase = activeBase || 0;
  } else {
    delete baseline.__degraded;
    delete baseline.__activeTodo;
    delete baseline.__activeBase;
  }
}

/**
 * ★ ★★★ 【★ 2026-11-13 新增 ★】★ 记「本轮首次发现读不到」★★
 * ★ 幂等：★ 已有 miss 就【不覆盖】★ ⇒ ★ 连续计时不被每轮重置 ★★
 * @returns {Boolean} 是不是本轮第一次记
 */
function markMissing(baseline, key, now) {
  if (!baseline) return false;
  const e = baseline[key];
  if (!e) return false;
  if (e.miss) return false;      // ★ 已经在计时了 ⇒ ★ 别重置 ★★
  e.miss = now || Date.now();
  return true;
}

/** ★ 配对成功 ⇒ 清掉 miss（★ 独立导出，给不走 setBaseline 的路径用 ★）★ */
function clearMissing(baseline, key) {
  if (!baseline || !baseline[key]) return false;
  baseline[key].miss = 0;
  return true;
}

/**
 * ★ 清理基线里的【僵尸条目】★（★ 已删除任务的残留 ★）
 * @param baseline   基线
 * @param liveIds    当前 To Do 侧还活着的 ID 集合
 * @returns {Number} 清掉几条
 */
function pruneBaseline(baseline, liveIds, now, livePageIds) {
  if (!baseline) return 0;
  let n = 0;
  for (const k of Object.keys(baseline)) {
    // ★ ★★ 2026-11-14 修：★ 显式跳过 __ 标记（★ 不靠「布尔值没有 .t」的巧合安全 ★）★★
    if (String(k).indexOf("__") === 0) continue;
    if (!baseline[k] || !baseline[k].t) continue;
    if (liveIds.has(k)) continue;
    // ★ ★★★ 2026-11-14 修（★ P0 口径分裂 ★）：★ 别清掉【删除判据的证据】★★★ ★
    // ★ ★★ 场景：★ 用户在 To Do 删了任务 → ★ Notion 页面还在 → ★ 删除同步全靠这条基线 ★
    // ★ ★★ 若这里先把它清掉 → ★ markMissing / confirmDeleted 拿不到条目 ★
    // ★ ★★ → ★ 永远判不出删除 → ★ 任务被拉回重建（★「删了又出来」★）★★★
    // ★ ★★ 口径与删除判据统一：★ Notion 页还在 ⇒ 条目必须留着 ★★★
    // ★ ★★ （★ To Do 侧还活着的条目 ★ 上面 liveIds 已跳过 ★ ⇒ 这里只管「To Do 侧已没了」★）★★
    if (baseline[k].pid && livePageIds && livePageIds.has(baseline[k].pid)) continue;
    // ★ ★★★ 【★ 关键：★ 别删【最近同步过】的条目 ★】★★★ ★
    // ★ ★★ 它们的 u 用来判断「连续多轮读不到」★ ★（★ 删了就失去判据 ★）★★
    // ★ ★★ ★ 只清理【超过容忍期还没回来】的 → ★ 那才是真僵尸 ★★
    const lastSync = baseline[k].u || 0;
    if (now && now - lastSync < MISS_TOLERANCE_MS) continue;
    // ★ ★★★★ 【★ 2026-11-09 晚 修：★ 别删【待确认删除】的条目 ★】★★★★ ★
    // ★ ★★★ ★ 这是「删除同步一直不生效」的根因 ★★★★★★
    // ★ ★★ 真相：★ prune 在【下一轮】buildPairs 之前跑 ★★★★
    // ★ ★★ ★ 而删除判据要【连续多轮】都读不到 ★ → ★ 需要条目【留在基线里】★★
    // ★ ★★ ★ 如果这里把它清了 ★ → ★ 下一轮 confirmDeleted 拿不到判据 ★★★★
    // ★ ★★ ★ ★ → ★ 永远判不出删除 ★ → ★ 「删了没反应」★★★★ ★
    // ★ ★★
    // ★ ★★ 判据：★ 记了 Notion 页面 ID（★ pid ★）★ → ★ 说明它是【配对过的】★★
    // ★ ★★ ★ 【留够时间】让删除判据生效 → ★ 到期后自然会被清掉 ★★★★
    if (baseline[k].pid) {
      const goneFor = now ? now - lastSync : 0;
      // ★ ★ 超过 3 倍容忍期（15 分钟）还没处理掉 → ★ 那才是真僵尸 ★
      if (goneFor < MISS_TOLERANCE_MS * 3) continue;
    }
    delete baseline[k];
    n++;
  }
  return n;
}

module.exports = {
  FIELD_MAP,
  ID_FIELD,
  TODO_ID_FIELD,
  DEFAULT_CONFIG,
  loadBaseline,
  saveBaseline,
  getBaseline,
  findBaselineByPid,
  getBaselineAny,
  setBaseline,
  norm,
  normDate,
  sameDate,
  bjDay,
  bjMoment,
  sameMoment,
  toGraphDate,
  computeReminder,
  normStatus,
  same,
  merge3,
  confirmDeleted,
  markMissing,
  clearMissing,
  setGraphDegraded,
  pruneBaseline,
  MISS_TOLERANCE_MS,
  readNotionProp,
  readTodoProp,
  stripEmoji,
  findListByName,
  resolveCategoryChange,
  categoryOfList,
  listOfCategory,
  mergeCategoryIds,
  graphDueToBjDay,
  graphReminderToBjMoment,
  notionDateValue,
  notionMomentValue,
  notionDateWithMoment,
  describeRecurrence,
};
