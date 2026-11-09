#!/usr/bin/env node
/**
 * ============================================================
 *  Notion ↔ Microsoft To Do 双向同步 · 主程序
 * ============================================================
 *
 *  用法：
 *    node 同步主程序.js            → 正常同步
 *    node 同步主程序.js --干跑      → 只看会发生什么，不实际改
 *    node 同步主程序.js --只推      → 只 Notion → To Do
 *    node 同步主程序.js --只拉      → 只 To Do → Notion
 *
 *  ★ 输出：★ 中文 HTML 报告（★ 双击即看 ★）★★
 *  ★ 报告位置：★ D:/Obsidian/同步状态/ToDo同步报告.html ★★
 */

const fs = require("fs");
const path = require("path");

const C = require("./SyncCore.js");
const { TodoClient } = require("./ToDoClient.js");
const BASE = require("./ToDo基线.js");
const SUB = require("./SubtaskSync.js");

/**
 * ★★ 加载 Notion 客户端 ★★
 * ★ 本地：★ ../../notion客户端.js（★ 复用现有唯一代码源 ★）★★
 * ★ 云端：★ ./notion-client.js（★ 云端仓库里的副本 ★）★★
 * ★ 两个都找不到就报错，★ 不静默失败 ★
 */
function loadNotionClient() {
  const candidates = [
    path.join(__dirname, "notion-client.js"),        // ★ 云端 / 独立部署 ★
    path.join(__dirname, "..", "..", "notion客户端.js"), // ★ 本地 ★
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return require(c);
  }
  throw new Error(
    "找不到 Notion 客户端。\n" +
    "查找过：\n  " + candidates.join("\n  ")
  );
}
const nc = loadNotionClient();

// ════════════════════════════════════════════
// ★ 配置 ★
// ════════════════════════════════════════════
const CONFIG_FILE = path.join(__dirname, "sync-config.json");

function loadConfig() {
  const def = JSON.parse(JSON.stringify(C.DEFAULT_CONFIG));
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    return Object.assign(def, c);
  } catch (e) {
    return def;
  }
}

/**
 * ★★ 云端模式：★ 把凭据和基线从环境变量/文件注进来 ★★
 * ★ 本地跑和云端跑【同一份逻辑】，★ 只是凭据来源不同 ★★
 */
function applyCloudEnv(cfg) {
  // ★ ★ 云端：★ 基线走【环境变量指定的路径】★★
  // ★ （★ 真源是 Notion 页面，★ 文件只是本地缓存 ★）★★
  if (CLOUD) {
    cfg.baselineFile = process.env.TODO_BASELINE_FILE
      ? path.resolve(process.env.TODO_BASELINE_FILE)
      : path.join(process.env.RUNNER_TEMP || "/tmp", "ToDo基线.json");
  }
  return cfg;
}
function saveConfig(cfg) {
  // ★ 云端不写配置（★ 仓库里的配置是只读的参考 ★）★★
  if (CLOUD) return;
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf8");
  } catch (e) {
    /* 忽略 */
  }
}

const cfg = loadConfig();
const DRY = process.argv.includes("--干跑") || process.argv.includes("--dry");
const ONLY_PUSH = process.argv.includes("--只推") || process.argv.includes("--only-push");
const ONLY_PULL = process.argv.includes("--只拉") || process.argv.includes("--only-pull");
const CLOUD = process.argv.includes("--云端") || process.argv.includes("--cloud");
const REPORT = CLOUD
  ? path.join(process.env.RUNNER_TEMP || "/tmp", "ToDo同步报告.html")
  : path.join("D:", "Obsidian", "同步状态", "ToDo同步报告.html");

// ════════════════════════════════════════════
// ★ 日志 ★
// ════════════════════════════════════════════
const logLines = [];
function log(s) {
  console.log(s);
  logLines.push(s);
}

// ════════════════════════════════════════════
// ★ 报告统计 ★
// ════════════════════════════════════════════
// ★ ★★ 【★ 2026-11-09 新增：★ 类别库缓存 ★】★★
// ★ ★ 类别名 ↔ Notion 页面 ID 的双向表，★ 读任务时用来解 relation ★
let catCache = { nameToId: {}, idToName: {} };

const stat = {
  pushed: [],      // ★ 推到 To Do 的 ★
  pulled: [],      // ★ 拉回 Notion 的 ★
  created: [],     // ★ 新建的 ★
  moved: [],       // ★ ★★ 列表迁移（★ 类别 ↔ 列表 ★）★★
  conflicts: [],   // ★ 冲突 ★
  skipped: [],     // ★ 跳过的 ★
  errors: [],      // ★ 出错的 ★
  subtasks: [],    // ★ 子任务同步的 ★
  matched: 0,      // ★ 配对成功的 ★
  totalNotion: 0,
  totalTodo: 0,
};

// ════════════════════════════════════════════
// ★ 一、读 Notion 侧 ★
// ════════════════════════════════════════════
async function readNotion() {
  log("【1/4】读取 Notion 任务…");
  const rows = [];
  let cursor;
  const dbId = nc.bareDataSourceId(cfg.notionDataSource.replace("collection://", ""));
  do {
    // ★ 用 2022-06-28 版���的 databases/{id}/query ★
    // ★ （★ 和现有 notion客户端.js 一致，★ 不引入新版本 ★）★★
    const r = await nc.callApi(
      "POST",
      "data_sources/" + dbId + "/query",
      { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) },
      "2025-09-03"
    );
    rows.push(...(r.results || []));
    cursor = r.has_more ? r.next_cursor : null;
  } while (cursor);

  stat.totalNotion = rows.length;
  log("  → 共 " + rows.length + " 条");

  // ★ ★★ 状态过滤（★ 2026-11-09 修 ★）★★
  // ★ ★★ 原来：★ 状态不在名单里的【整个踢掉】★★
  // ★ ★★ 后果：★ 你在 Notion 把任务勾成「完成」→ ★★ 它立刻退出同步范围 ★★
  // ★ ★★      → ★ To Do 永远收不到这个变更（★ 用户反馈：勾了十几分钟没反应 ★）★★
  //
  // ★ ★★★ 正确的规则（★ 关键：★ 区分【要新建】和【要更新】★★★）★★
  // ★   ① 【要新建到 To Do】→ ★ 只看状态（★ 已完成的历史记录不该新建 ★）★★
  // ★   ② 【要更新已有的】→ ★★ 必须包含【刚变成完成】的任务 ★★
  // ★      ★ 否则用户在 Notion 勾完成 → ★ To Do 收不到 ★★
  // ★      ★ 判据：★ 有 ToDo ID（★ 说明以前同步过 ★）+ ★ 状态是「完成」★★
  // ★      ★ → ★ 它要么本来就完成（★ 不用动 ★），★ 要么刚被勾（★ 要传 ★）★★
  // ★      ★ ★★ 靠基线判断「有没有变」★ → ★ merge3 负责 ★★
  const filter = cfg.notionStatusFilter || [];
  let kept = rows;
  if (filter.length) {
    kept = rows.filter((page) => {
      const pr = page.properties || {};
      const st = C.readNotionProp(pr, C.FIELD_MAP.status.notion);
      const todoId = C.readNotionProp(pr, "ToDo ID");

      // ★ ★ 已配对过（★ 有 ToDo ID ★）→ ★ 一律保留 ★
      // ★ ★ ★ 不管什么状态，★ 都要参与同步（★ 否则勾完成传不过去 ★）★★
      if (todoId) return true;

      // ★ 未配对 → ★ 按状态筛（★ 只决定要不要【新建】★★）
      return filter.indexOf(st) >= 0;
    });
    log("  → 范围内（" + filter.join("/") + " + 已配对）：" + kept.length + " 条");
    log("  → 跳过（★ 未配对且已完成的历史记录 ★）：" + (rows.length - kept.length) + " 条");
  }
  // ★ ★★ 同时返回【全部】任务，★ 给子任务那一轮用 ★★
  // ★ ★★ 原因：★ 子任务勾选进度是持续的，★ 已完成的任务也要同步清单 ★★
  return { kept: kept, all: rows };
}

/**
 * ★★ 读 Notion「分类」库，★ 建立【类别名 ↔ 页面 ID】双向表 ★★
 * ★
 * ★ Notion 的「类别」是 relation 属性，★ 存的只是页面 ID ★
 * ★ 而 To Do 那边是列表名（★ 任务 / 收集 / 备忘 … ★）★★
 * ★ ⇒ ★ 必须靠这张表把两边对上 ★★
 * ★
 * @returns { nameToId, idToName }
 */
async function loadCategories() {
  const nameToId = {};
  const idToName = {};
  const dsId = String(cfg.notionCategoryDataSource || "").replace("collection://", "");
  if (!dsId) {
    log("  ★ 未配置 notionCategoryDataSource，★ 跳过类别读取 ★");
    return { nameToId, idToName };
  }
  try {
    const r = await nc.callApi(
      "POST",
      "data_sources/" + dsId + "/query",
      { page_size: 100 },
      "2025-09-03"
    );
    (r.results || []).forEach((p) => {
      const pr = p.properties || {};
      let title = "";
      for (const k of Object.keys(pr)) {
        if (pr[k].type === "title") {
          title = (pr[k].title || []).map((x) => x.plain_text).join("");
          break;
        }
      }
      if (!title) return;
      nameToId[title] = p.id;
      idToName[p.id] = title;
    });
    log("  → 类别库：" + Object.keys(nameToId).length + " 个类别（" +
      Object.keys(nameToId).join("/") + "）");
  } catch (e) {
    log("  ★ 读类别库失败：" + String(e.message).slice(0, 100));
  }
  return { nameToId, idToName };
}

/** ★ 读一条 Notion 任务的字段（★ 按映射表 ★）★★ */
function readNotionTask(page) {
  const p = page.properties || {};
  const out = {
    pageId: page.id,
    title: C.readNotionProp(p, C.FIELD_MAP.title.notion) || "",
    status: C.readNotionProp(p, C.FIELD_MAP.status.notion) || "",
    due: C.readNotionProp(p, C.FIELD_MAP.due.notion) || "",
    importance: C.readNotionProp(p, C.FIELD_MAP.importance.notion) || "",
    todoId: C.readNotionProp(p, "ToDo ID") || "",
    lastEdited: page.last_edited_time || "",
  };
  // ★ ★★ 提醒 ★★ ★
  // ★ 「提醒时间」属性优先，★ 没有就退回「日期」的时刻 ★
  out.reminderRaw = C.readNotionProp(p, C.FIELD_MAP.reminder.notion) || "";
  out.reminder = C.computeReminder(out.due, out.reminderRaw);
  // ★ ★★★ 【★ 2026-11-09 新增：★ 重复规则（★ 只读镜像 ★）★★★ ★
  // ★ 规则的真源在 To Do，★ Notion 侧只用来显示 ★
  out.recurrenceText = C.readNotionProp(p, "重复规则") || "";

  // ★ ★★★ 【★ 2026-11-09 新增：★ 类别 ★】★★★ ★
  // ★ ★ Notion 的「类别」是 relation，★ 存的是「分类」库的页面 ID ★★
  // ★ ★ 换成类别名，★ 才能和 To Do 的列表名对上 ★★
  const relIds = C.readNotionProp(p, "类别") || [];
  out.category = relIds.length ? (catCache.idToName[relIds[0]] || "") : "";
  out.categoryId = relIds.length ? relIds[0] : "";

  // ★ ★ 类别 → 该去哪个 To Do 列表 ★
  // ★ ★ ★ 用【映射表】反查，★ 而不是硬编码 ★★
  out.targetListName = C.listOfCategory(cfg.todoListCategoryMap || {}, out.category);
  return out;
}

// ════════════════════════════════════════════
// ★ 二、读 To Do 侧 ★
// ════════════════════════════════════════════
async function readTodo() {
  log("【2/4】读取 To Do 任务…");
  const client = new TodoClient();
  await client.ensureToken();

  // ★ ★★ 【★ 2026-11-09 改：★ 读【所有】映射列表，★ 不只读默认那个 ★】★★
  // ★ ★★ 原因：★ To Do 有 8 个列表（★ 任务/收集/备忘/购物/学习/习惯 … ★）★★
  // ★ ★★       ★ 以前只读「任务」，★ 所以分类列表里的任务【完全没同步】★★
  const allLists = await client.lists();
  const map = cfg.todoListCategoryMap || {};

  // ★ 排除系统列表（★ Flagged Emails ★）和未在映射表里的列表 ★
  // ★ ★ 未映射的列表（★ 如 ✅Todoist ★）→ ★ 不参与同步 ★★
  const targets = allLists.filter((l) => {
    // ★ 注意：★ 普通列表的 wellknownListName 是字符串 "none"（★ 不是空值 ★）★★
    // ★ ★ 所以不能用 truthy 判断，★ 只排除真正的系统列表（★ Flagged Emails ★）★★
    if (l.wellknownListName === "flaggedEmails") return false;
    return !!C.categoryOfList(map, l.displayName);
  });

  // ★ 兜底：★ 映射表里写了但 To Do 里没有的列表 → ★ 报出来 ★
  const foundNames = new Set(targets.map((l) => C.stripEmoji(l.displayName)));
  for (const k of Object.keys(map)) {
    if (!foundNames.has(C.stripEmoji(k))) {
      log("  ★ 警告：★ 映射表里的「" + k + "」★ 在 To Do 里找不到对应列表 ★");
    }
  }

  if (!targets.length) {
    throw new Error("找不到任何可同步的 To Do 列表");
  }

  // ★ 默认列表（★ 优先用配置的 todoListName ★）★★
  const list =
    targets.find((l) => l.displayName === cfg.todoListName) || targets[0];
  cfg.todoListId = list.id;

  // ★ ★★ 读所有列表的任务，★ 每条打上 _list（★ 所属列表 ★）★★
  const tasks = [];
  const listById = new Map();
  for (const l of targets) {
    listById.set(l.id, l);
    let ts = [];
    try {
      ts = await client.tasks(l.id);
    } catch (e) {
      log("  ★ 读取列表「" + l.displayName + "」失败：" + String(e.message).slice(0, 80));
      continue;
    }
    ts.forEach((t) => {
      t._list = l.displayName;
      // ★ ★★ 【★ 2026-11-09 新增：★ 把重复规则翻译成人话 ★】★★
      // ★ 用途：★ 写到 Notion 的「重复规则」属性，★ 让用户一眼看出这是重复任务 ★
      t._recurrenceText = C.describeRecurrence(t.recurrence);
    });
    tasks.push(...ts);
    log("  → 列表「" + l.displayName + "」：" + ts.length + " 条");
  }

  stat.totalTodo = tasks.length;
  log("  → 共 " + tasks.length + " 条（" + targets.length + " 个列表）");
  // ★ ★★ 重复任务统计（★ 给报告用 ★）★★
  const recCount = tasks.filter((t) => isRecurring(t)).length;
  if (recCount) log("  → 其中【重复任务】" + recCount + " 条（★ 由 To Do 管，★ 不推日期 ★）");
  return { client, list, listById, targets, tasks };
}

// ════════════════════════════════════════════
// ★ 三、配对（★ 靠 ToDo ID 字段，★ 不用标题 ★）★
// ════════════════════════════════════════════
function buildPairs(notionRows, todoTasks, mainListName, allNotionRows) {
  const byTodoId = new Map();
  for (const t of todoTasks) byTodoId.set(t.id, t);

  const byTitle = new Map();
  for (const t of todoTasks) {
    const k = C.norm(t.title);
    if (!byTitle.has(k)) byTitle.set(k, []);
    byTitle.get(k).push(t);
  }

  // ★ ★★★ 【★ 2026-11-09 新增：★ Notion 侧的【标题+类别】索引 ★】★★★ ★
  // ★ ★ 用途：★ 第四轮拉回时判断「Notion 是不是已经有这条了」★★
  // ★ ★ ★ 必须用【全部】Notion 页面（含已完成），★ 否则会重复拉 ★★
  const notionTitleCat = new Set();
  for (const page of allNotionRows || notionRows) {
    const pr = page.properties || {};
    const st = C.readNotionProp(pr, C.FIELD_MAP.status.notion) || "";
    if (st === "完成") continue;
    const title = C.readNotionProp(pr, C.FIELD_MAP.title.notion) || "";
    const relIds = C.readNotionProp(pr, "类别") || [];
    const cat = relIds.length ? (catCache.idToName[relIds[0]] || "") : "";
    notionTitleCat.add(C.norm(title) + "§" + cat);
  }
  const notionHasTitle = (title, cat) =>
    notionTitleCat.has(C.norm(title) + "§" + (cat || ""));

  // ★ ★★ 哪些 To Do ID 已经被某个 Notion 页面引用了 ★★
  // ★ ★★ （★ 用来判断某个候选更可能是【今天】那条的对应项 ★）★★
  const notionTodoIds = new Set();
  for (const page of notionRows) {
    const tid = C.readNotionProp(page.properties || {}, "ToDo ID");
    if (tid) notionTodoIds.add(tid);
  }

  const pairs = [];
  const usedTodo = new Set();

  // ══════════════════════════════════════════════════════════
  //  ★★★ 【★ 2026-11-09 重排配对顺序 ★】★★
  // ══════════════════════════════════════════════════════════
  // ★★★ 为什么重排：★★
  //   原来：★ 第一轮按 ID 配，★ 第二轮按标题配 ★
  //   ★ ★★ 问题：★ Notion 每天一条同名任务（★ iPhone 16 / 冥想 / 喝水 ★）★★
  //   ★ ★★       ★ 昨天那条有 ID → ★ 第一轮就把 To Do 里那条【占掉了】★★
  //   ★ ★★       ★ 今天那条没 ID → ★ 第二轮没得配 → ★★ 只能【新建】★★
  //   ★ ★★       ★ → ★ To Do 里出现重复任务 ★★
  //   ★ ★★ 现在：★ 先按【标题+日期】配（★ 能配几条配几条 ★）★★
  //   ★ ★★       ★ 再用 ID 兜底（★ 剩下的 ★）★★
  // ══════════════════════════════════════════════════════════

  // ★ 第一轮：★ 按【标题 + 日期】配（★ 解决同名不同日期 ★）★★
  // ★ ★ 逐个 Notion 任务找，★ 每个都能找到自己那天的 To Do 任务 ★★
  const ordered = notionRows.slice().sort((a, b) => {
    const ia = C.readNotionProp(a.properties || {}, "ToDo ID") ? 1 : 0;
    const ib = C.readNotionProp(b.properties || {}, "ToDo ID") ? 1 : 0;
    return ia - ib;   // ★ 有 ID 的排后面 ★
  });

  for (const page of ordered) {
    const n = readNotionTask(page);
    if (pairs.some((p) => p.notion.pageId === n.pageId)) continue;

    const cands = byTitle.get(C.norm(n.title)) || [];
    let free = cands.filter((t) => !usedTodo.has(t.id));
    if (!free.length) continue;

    // ★ ★★★ 【★ 2026-11-09 修：★ 按【类别对应列表】【严格】隔离 ★】★★★ ★
    // ★ ★ 原因：★ 各列表里有大量同名任务（★ 「学习」列表 120 条「阅读专业书籍」★★）
    // ★ ★       ★ 不按列表隔离 → ★ Notion 的「阅读《缠解论语》」可能配到「阅读专业书籍」★★
    // ★ ★
    // ★ ★★ 【★ 关键：★ 有类别时【只能】在该类别对应的列表里找 ★】★★
    // ★ ★★ 找别的列表 → ★ 配到【错误列表】的任务 → ★ 归位又搬一次 → ★ 死循环 ★★
    // ★ ★★ 找不到 → ★ 就不配（★ 留给第二轮按 ID 配 / 第三轮新建 ★）★★
    if (n.targetListName) {
      const inTarget = free.filter((t) => t._list === n.targetListName);
      // ★ ★ 目标列表里有候选 → ★ 严格只用它们（★ 避免跨列表误配 ★）★★
      // ★ ★ 目标列表里没有 → ★ 退回全部候选 ★
      // ★ ★   ★ 原因：★ 任务还没归位（★ 在「任务」列表里 ★）★★
      // ★ ★   ★ 这时配对 + 【归位逻辑】会把它搬到正确列表 ★★
      // ★ ★   ★ 归位后会【回写 Notion 的 ID】→ ★ 下次就配到正确的那条了 ★★
      if (inTarget.length) free = inTarget;
    }

    const nDay = n.due ? C.bjDay(n.due, false) : "";

    // ★ ★ 优先找【日期相同】的 ★ ★
    let hit = null;
    if (nDay) {
      const sameDay = free.filter((t) => {
        if (!t.dueDateTime) return false;
        return C.bjDay(t.dueDateTime.dateTime, true) === nDay;
      });
      if (sameDay.length) hit = sameDay[0];
    }
    // ★ ★★ 【★ 2026-11-09 修：★ 没有同日的候选 → ★ 不配 ★】★★
    // ★ ★★ 原因：★ Notion 每天一条同名任务，★ To Do 里可能只有一条 ★
    // ★ ★★       ★ 日期不同就硬配 → ★ 今天的任务配到昨天那条 ★
    // ★ ★★       ★ → ★ 今天的任务永远建不出来 ★★
    // ★ ★★       ★ 日期不同 → ★ 留给【第二轮按 ID 配】★ 或 【第三轮新建】★★

    if (hit) {
      pairs.push({
        notion: n,
        todo: hit,
        page,
        matchedBy: nDay && C.bjDay(hit.dueDateTime?.dateTime || "", true) === nDay ? "title+date" : "title",
      });
      usedTodo.add(hit.id);
    }
  }

  // ★ 第二轮：★ 用【ToDo ID】兜底（★ 精确匹配 ★）★★
  for (const page of notionRows) {
    const n = readNotionTask(page);
    if (n.todoId && byTodoId.has(n.todoId)) {
      // ★ ★ 已经被第一轮配走了（★ 同一个 To Do 任务 ★）→ ★ 跳过 ★
      if (pairs.some((p) => p.notion.pageId === n.pageId)) continue;
      const t = byTodoId.get(n.todoId);
      // ★ ★★ 【★ 2026-11-09 修：★ 已完成的历史记录 → ★ 让位给今天的 ★】★★
      // ★ ★★ 原因：★ Notion 每天一条同名任务 ★
      // ★ ★★       ★ 昨天那条（已完成）★ 占着 To Do 的任务 ★
      // ★ ★★       ★ 今天那条就配不上了 → ★ 只能新建 ★★
      // ★ ★★       ★ ★★ 正确做法：★ 历史记录让位，★ 今天那条用它的位置 ★★
      if (usedTodo.has(t.id)) continue;   // ★ 已被别的 Notion 页面占了 ★
      // ★ ★ 已完成 → ★ 不占用（★ 让位 ★）★★
      if (n.status === "完成") continue;
      pairs.push({ notion: n, todo: t, page, matchedBy: "id" });
      usedTodo.add(t.id);
    }
  }

  // ★ 第二轮：★ 没 ID 的，★ 按标题找（★ 唯一可能出错的点 ★）★★
  // ★ ★★★ 【★ 2026-11-09：★ 已并入新的第一轮（标题+日期）★★】★★
  // ★ ★★★ 【★ 2026-11-08 修：★ 同名任务要按【日期】再筛一次 ★★★】★★
  // ★ ★★ 保留说明：★ 配对优先按【标题+日期】★★
  // ★ ★★ 【★ 2026-11-09 修：★ 候选必须【排除已完成的】★★★】★★
  // ★ ★★ 候选只取【未完成】的（★ completed 的排除掉 ★）★★

  // ★ 第三轮：★ Notion 有、To Do 没有 → 新建 ★
  for (const page of notionRows) {
    const n = readNotionTask(page);
    if (pairs.some((p) => p.notion.pageId === n.pageId)) continue;
    // ★ ★ 已完成 → ★ 跳过（★ 历史记录不该在 To Do 里复活 ★）★★
    if (n.status === "完成") continue;
    // ★ ★★★ 【★ 2026-11-09 新增：★ 无 ID 且无日期 → ★ 不新建到 To Do ★】★★★ ★
    // ★ ★★ 原因：★ Notion 里会有大量【随手建的空页面】★★
    // ★ ★★       ★ 它们没有 ToDo ID，★ 也没有日期 ★
    // ★ ★★       ★ 如果无条件新建 → ★ To Do 里会冒出一堆莫名其妙的空任务 ★★
    // ★ ★★ 判据：★ 没配对过 + 没到期日 + 没有提醒 → ★ 不参与新建 ★★
    // ★ ★★ ★ 注意：★ 这不影响【已配对】任务的同步（★ 那是另一条路径 ★）★★
    if (!n.todoId && !n.due && !n.reminderRaw) {
      continue;
    }
    // ★ ★★★ 【★ 2026-11-09 修：★ 已有【同名】To Do 任务时不新建 ★】★★★ ★
    // ★ ★★ 原因：★ 归位过程中（★ 任务还在【旧列表】里 ★）★ 第一轮可能配不上 ★
    // ★ ★★       ★ 这时若新建 → ★ Notion 里会堆出一堆同名页面 ★★
    // ★ ★★ 正确做法：★ 配给同名任务，★ 让【归位逻辑】去搬列表 ★★★
    const sameTitle = (byTitle.get(C.norm(n.title)) || []).filter(
      (t) => !usedTodo.has(t.id) && t.status !== "completed"
    );
    if (sameTitle.length) {
      const hit = sameTitle[0];
      pairs.push({ notion: n, todo: hit, page, matchedBy: "title" });
      usedTodo.add(hit.id);
      continue;
    }
    pairs.push({ notion: n, todo: null, page, isNew: true });
  }

  // ★ 第四轮：★ To Do 有、Notion 没有 → 拉回新建 ★
  // ★ ★★ 【★ 关键开关：★ pullUnknownToDo ★】★★
  // ★ 默认【false】：★ 不把 To Do 里【原本就有】的任务拉进 Notion ★
  // ★ 原因：★ 用户的 To Do 列表里通常有大量【自己的历史任务】★★
  // ★       ★ 拉回来会在 Notion 里凭空造一堆页面 ★★
  // ★ 什么时候才该开 true：★ 你确定 To Do 里多出来的都是 Notion 该有的 ★
  //
  // ★ ★★★ 【★ 2026-11-09 新增：★ pullCategoryActive ★】★★★ ★
  // ★ ★ 分类列表（★ 收集/备忘/购物/学习/习惯 ★）里的【活跃任务】★★
  // ★ ★ 要能拉到 Notion（★ 否则这些列表的任务【永远只存在于 To Do】★★）★★
  // ★ ★ ★ 只拉【未开始/进行中】的 —— ★ 已完成的历史（★ 如「学习」列表 524 条 ★）★★
  // ★ ★ ★ ★ 绝不拉，★ 否则 Notion 里会凭空多出几百个页面 ★★★
  if (cfg.pullUnknownToDo) {
    for (const t of todoTasks) {
      if (usedTodo.has(t.id)) continue;
      pairs.push({ notion: null, todo: t, isNewFromTodo: true });
    }
  } else if (cfg.pullCategoryActive) {
    // ★ ★ 只处理【分类列表】里的活跃任务 ★
    const mainName = mainListName || "";
    let pulled = 0;
    for (const t of todoTasks) {
      if (usedTodo.has(t.id)) continue;
      // ★ 必须是【非默认列表】★ → ★ 默认列表的历史任务不碰 ★
      if (!t._list || t._list === mainName) continue;
      // ★ 必须是【活跃】的 ★ → ★ 已完成的历史不拉 ★
      if (t.status === "completed") continue;
      // ★ ★★★ 【★ 2026-11-09 修：★ Notion 已有【同名+同类】页面时不拉 ★】★★★ ★
      // ★ ★★ 原因：★ Notion 页面被归档后，★ 它的 To Do 任务就成了「孤儿」★★
      // ★ ★★       ★ 但 Notion 那边【其实还有一条活跃页面】管着同一个任务 ★★
      // ★ ★★       ★ 不检查就会重复拉 → ★ Notion 里堆出一堆同名页面 ★★★
      const cat = C.categoryOfList(cfg.todoListCategoryMap || {}, t._list);
      if (notionHasTitle && notionHasTitle(C.norm(t.title), cat)) continue;
      pairs.push({ notion: null, todo: t, isNewFromTodo: true });
      pulled++;
    }
    if (pulled > 0) {
      log("  → 分类列表活跃任务拉回：" + pulled + " 条");
    }
    const skipped = todoTasks.filter((t) => !usedTodo.has(t.id)).length - pulled;
    if (skipped > 0) {
      log("  → 跳过（★ To Do 里有、Notion 没有 ★）：" + skipped + " 条");
      log("    ★ 默认列表的历史任务不拉 ★  想全拉？★ 改 sync-config.json 的 pullUnknownToDo");
    }
  } else {
    const skipped = todoTasks.filter((t) => !usedTodo.has(t.id)).length;
    if (skipped > 0) {
      log("  → 跳过（★ To Do 里有、Notion 没有 ★）：" + skipped + " 条");
      log("    ★ 想把这些也拉进 Notion？★ 改 sync-config.json 的 pullUnknownToDo");
    }
  }

  stat.matched = pairs.filter((p) => p.notion && p.todo).length;
  return pairs;
}

// ════════════════════════════════════════════
// ★ 四、字段级三方合并 + 执行 ★
// ════════════════════════════════════════════

/** ★ 把 Notion 任务转成 To Do 任务的字段 ★ */
function notionToTodoTask(n) {
  const t = { title: n.title };
  const m = C.FIELD_MAP;
  if (m.status.map[n.status]) t.status = m.status.map[n.status];
  if (m.importance.map[n.importance]) t.importance = m.importance.map[n.importance];

  // ★ ★ 到期日：★ Graph 只有【日期粒度】★★
  // ★ ⇒ ★ 设成当天中午 12:00（★ ★ 不能用 23:59:59，★ 会跨天 ★★）★★
  const due = C.toGraphDate(n.due, true);
  if (due) t.dueDateTime = due;

  // ★ ★★ 提醒：★ ★ 这才是用户真正要的 ★ ★★
  // ★ Notion 的日期时刻 → To Do 的 reminderDateTime ★
  // ★ isReminderOn 必须和 reminderDateTime 成对设置 ★
  if (n.reminder) {
    t.reminderDateTime = n.reminder;
    t.isReminderOn = true;
  }

  return t;
}

/** ★ 把 To Do 任务转成 Notion 字段 ★ */
function todoToNotionProps(t) {
  const props = {};
  const m = C.FIELD_MAP;
  const title = t.title || "";
  props[m.title.notion] = {
    title: [{ text: { content: title } }],
  };
  const st = m.status.mapBack[t.status];
  if (st) props[m.status.notion] = { status: { name: st } };
  const imp = m.importance.mapBack[t.importance];
  if (imp) props[m.importance.notion] = { select: { name: imp } };

  // ★ ★★★ 到期日：★ 写【Notion 原生格式】★★★ ★
  // ★ Graph 的 dueDateTime 是【UTC 挂钟】，★ 存的是「北京时间午夜」★★
  // ★   写 2026-11-21（北京时间）→ ★ Graph 存 UTC 2026-11-20T16:00 ★
  // ★ ⇒ ★ 读回来加 8 小时才是北京日期 ★★
  // ★ ★★★ 【★ 2026-11-09 按用户截图定稿 ★】★★★ ★
  // ★ ★★ Notion 的【一个 date 属性】本来就能同时显示日期和时刻 ★★
  // ★ ★★   有提醒 → ★ "2026-11-09T16:00:00.000+08:00" ★ 显示"11月9日 16:00" ★
  // ★ ★★   没提醒 → ★ "2026-11-09" ★ 显示"11月9日" ★
  // ★ ★★ ★ 不需要另开一列，★ Notion 原生就会画闹钟图标 ★★
  // ★ ★★ 实测：★ 「今日待办」筛选对带时刻【照样命中】★★
  // ★ ★★   （★ 纯日期 / +08:00 / Z / 无偏移 —— 四种格式全部通过 ★）★★
  const bjDay = t.dueDateTime ? C.graphDueToBjDay(t.dueDateTime.dateTime) : "";
  const bjReminder = t.reminderDateTime
    ? C.graphReminderToBjMoment(t.reminderDateTime.dateTime)
    : "";
  if (bjDay) {
    const val = C.notionDateWithMoment(bjDay, bjReminder);
    if (val) props[m.due.notion] = { date: { start: val } };
  }

  // ★ ★★★ 不再写「提醒时间」属性 ★★★ ★
  // ★ ★★ 原因：★ Notion 原生格式一个 date 属性就够了 ★★
  // ★ ★★       ★ 时刻已经在「日期」里，★ Notion 自己画闹钟图标 ★★
  // ★ ★★ ★ 再写一列就是【同一个信息显示两遍】→ ★ 画蛇添足 ★★

  props["ToDo ID"] = {
    rich_text: [{ text: { content: t.id } }],
  };

  // ★ ★★★ 【★ 2026-11-09 新增：★ 重复规则 ★】★★★ ★
  // ★ 用户说重复任务以后都在 To Do 设置 → ★ Notion 侧标出来，★ 一眼可辨 ★
  if (t._recurrenceText) {
    props["重复规则"] = {
      rich_text: [{ text: { content: t._recurrenceText } }],
    };
  }

  // ★ ★★★ 【★ 2026-11-09 新增：★ 写入「类别」relation ★】★★★ ★
  // ★ ★ To Do 任务在哪个列表 → ★ 就属于哪个类别 ★★
  // ★ ★ ★ 这样从分类列表拉回 Notion 的任务，★ 类别自动对上 ★★
  const catName = C.categoryOfList(cfg.todoListCategoryMap || {}, t._list);
  const catId = catName ? catCache.nameToId[catName] : "";
  if (catId) {
    props["类别"] = { relation: [{ id: catId }] };
  }
  return props;
}

/**
 * ★★ 这条 To Do 任务是不是【重复任务】 ★★
 *
 * ★ ★★ 【★ 2026-11-09 新增 ★】★★★ ★
 * ★ 用户说：★「以后重复任务与提醒我都可以在 To Do 设置」★★
 * ★ ⇒ ★ 重复任务的规则以 To Do 为准，★ Notion 侧只做【镜像】★★
 *
 * ★ ★★ 关键约束（★ 实测 ★）：★★
 * ★   Graph 对带 recurrence 的任务，★ PATCH dueDateTime 会被【忽略】★★
 * ★   ⇒ ★ 重复任务的到期日只能由 To Do 自己滚动，★ 同步不能推 ★★
 *
 * @param t To Do 任务对象
 * @returns {Boolean}
 */
function isRecurring(t) {
  return !!(t && t.recurrence);
}

/**
 * ★★ 合并日期与时刻 ★★
 *
 * ★★★★ 【★ 2026-11-09 重写 ★】★★★ ★
 * ★ 以前：★ 日期用 To Do 的，★ 时刻保留 Notion 原有的 ★
 * ★   ★★ 后果：★ Notion 日期里的那个时刻【其实是提醒时刻】★★
 * ★        ★ → 日期带时刻 → Notion 今日待办筛选失灵 ★★
 * ★        ★ → 而且提醒永远同步不到「提醒时间」属性 ★★
 *
 * ★★★★ 【★ 2026-11-09 再改（★ 实验推翻旧结论 ★）★★★★ ★
 * ★ ★★ 实测：★ Notion 的「今日待办」筛选对【带时刻】照样命中 ★★
 * ★   纯日期 / +08:00 / Z / 无偏移 —— ★ 四种格式全部命中 ✔★★
 * ★ ★★ 之前"带时刻就筛不出来"的判断【是错的】★★
 * ★ ★★ 真正让今天的任务不显示的，★ 是【日期值本身错了】（★ 少一天 ★）★★
 * ★
 * ★ ★★ 现在：★ 【日期和时刻一起显示】★★
 * ★   「日期」     = 日期 + 提醒时刻（★ 带 +08:00 ★）→ ★ 用户一眼看到几点 ★
 * ★   「提醒时间」 = 同一时刻 → ★ 独立可编辑，★ 且能反向推回 To Do ★
 * ★ ★★ 两个属性写【同一个时刻】，★ 保证一致 ★★
 *
 * @param newDay       To Do 的北京日期（★ "YYYY-MM-DD" ★）
 * @param notionDue    Notion 现有的「日期」值（★ 可能带时刻 ★）
 * @param bjReminder   合并后的提醒时刻（★ "YYYY-MM-DDTHH:mm" ★，★ 没有就空 ★）
 * @returns {String} Notion 的 date 属性值
 */
function mergeDueWithTime(newDay, notionDue, bjReminder) {
  if (!newDay) return null;
  const day = String(newDay).slice(0, 10);

  // ★ ★★ 优先用【合并后的提醒时刻】★★
  // ★ ★★ 提醒和到期日同一天 → ★ 日期上带这个时刻 ★★
  // ★ ★★ 提醒不在同一天（★ 例如提前一天提醒 ★）→ ★ 只写日期 ★★
  const v = C.notionDateWithMoment(day, bjReminder);
  if (v) return v;

  // ★ ★★ 没有提醒时刻 → ★ 保留 Notion 原有的时刻（★ 用户手动填的 ★）★★
  const m = String(notionDue || "").match(/[T ](\d{2}):(\d{2})/);
  if (m && !(m[1] === "00" && m[2] === "00")) {
    return day + "T" + m[1] + ":" + m[2] + ":00.000+08:00";
  }
  return day;
}

/**
 * ★★ 把提醒时刻写成 Notion「提醒时间」属性的值 ★★
 *
 * @param bjMoment 北京时刻（★ "YYYY-MM-DDTHH:mm" ★）
 * @returns {Object} Notion date 属性值
 */
function notionReminderProp(bjMoment) {
  const v = C.notionMomentValue(bjMoment);
  return v ? { date: { start: v } } : null;
}

/**
 * ★★ 合并一条配对，★ 决定要改哪边 ★★
 */
function mergePair(pair, baseline) {
  const n = pair.notion;
  const t = pair.todo;
  const key = t ? t.id : n.pageId;
  const base = C.getBaseline(baseline, key);

  const actions = { push: null, pull: null, conflicts: [] };
  // ★ ★★ 合并后的最终值（★ 写基线要用这个，★ 不是同步前的旧值 ★）★★
  const final = {};

  const fields = [
    { name: "title", nVal: n ? n.title : null, tVal: t ? t.title : null },
    {
      name: "status",
      nVal: n ? n.status : null,
      tVal: t ? (C.FIELD_MAP.status.mapBack[t.status] || null) : null,
    },
    {
      name: "importance",
      nVal: n ? n.importance : null,
      tVal: t ? (C.FIELD_MAP.importance.mapBack[t.importance] || null) : null,
    },
    {
      name: "due",
      // ★ ★ Notion 侧：★ 按偏移解析，★ 取北京日期 ★★★
      // ★ ★ 现在 Notion 侧统一存【纯日期】，★ 但历史数据可能带时刻 ★
      // ★ ★ → ★ 两种都要能正确解析成北京日期 ★★
      nVal: n ? C.bjDay(n.due, false) : null,
      // ★ ★ To Do 侧：★ Graph 存的是「北京午夜」的 UTC 形态 ★★
      // ★ ★ 【★ 2026-11-09 修：★ 改用专用函数 ★】★★
      // ★ ★ 以前用 bjDay(t, true) → ★ 对【00:00 形态】的重复任务会算错一天 ★★
      tVal:
        t && t.dueDateTime ? C.graphDueToBjDay(t.dueDateTime.dateTime) : null,
      // ★ ★ 日期要按【天】比，★ 不能比时刻 ★
      // ★ ★ 因为 To Do 的 dueDateTime 只有【日期粒度】★★
      cmp: "date",
    },
    {
      // ★ ★★★ 提醒时刻（★ 纳入三方合并 ★）★★★ ★
      // ★ ★ 为什么单独列一个字段：★★
      // ★   提醒【必须按【时刻】比】，★ 不能按天比（★ 15:00 和 16:00 是不同的提醒 ★）★★
      // ★   ★ 而且它要进基线，★ 否则每次同步都重判「要改」★★
      name: "reminder",
      // ★ ★ Notion 侧：★ 只认「提醒时间」属性 ★★★
      // ★ ★ 【★ 2026-11-09 修：★ 不再从「日期」的时刻推断 ★】★★
      // ★ ★ n.reminder 由 computeReminder 算出，★ 而 computeReminder 现在只认「提醒时间」★★
      nVal: n && n.reminder ? C.bjMoment(n.reminder.dateTime, false) : null,
      // ★ ★ To Do 侧：★ Graph 的 reminderDateTime 是【真实瞬时】★★
      // ★ ★ 【★ 2026-11-09 修：★ 改用专用函数 ★】★★
      tVal:
        t && t.reminderDateTime
          ? C.graphReminderToBjMoment(t.reminderDateTime.dateTime)
          : null,
      // ★ ★ 提醒要按【时刻】比，★ 所以要转成北京时间再比 ★
      cmp: "reminder",
    },
  ];

  const pushPatch = {};
  const pullProps = {};
  // ★ ★★ 「日期」要不要写（★ 等 reminder 合并完再统一写 ★）★★
  let dueNeedsWrite = false;
  // ★ ★★ 合并后的提醒时刻（★ 写「日期」时要用 ★）★★
  let mergedReminder = "";

  for (const f of fields) {
    const b = base ? base.n && base.n[f.name] : null;
    const m = C.merge3(
      b === undefined ? null : b,
      f.nVal,
      f.tVal,
      cfg.conflictStrategy,
      { n: n ? Date.parse(n.lastEdited || 0) : 0, t: t ? Date.parse(t.lastModifiedDateTime || 0) : 0 },
      f.cmp
    );
    if (m.conflict) {
      actions.conflicts.push({
        field: f.name,
        notion: f.nVal,
        todo: f.tVal,
        winner: m.value,
      });
    }
    // ★ ★ 记录这个字段的最终值（★ 写基线用 ★）★★
    final[f.name] = m.value;

    // ★ 需要改 To Do ★
    // ★ ★ 日期要按【时刻】判断是否需要改，★ 不能比字符串 ★★
    // ★ ★ 提醒两侧都已是【北京时间】格式（★ "YYYY-MM-DDTHH:mm" ★）★★
    // ★ ★ → 所以比较时两边都按 Notion 侧解析（★ isGraph=false ★）★★
    const needPush =
      f.cmp === "date"
        ? !C.sameDate(f.tVal, m.value)
        : f.cmp === "reminder"
        ? !C.sameMoment(f.tVal, m.value, false, false)
        : f.tVal !== m.value;
    if (m.action === "push" && needPush) {
      const mm = C.FIELD_MAP[f.name === "title" ? "title" : f.name];
      if (f.name === "title") pushPatch.title = m.value;
      else if (f.name === "status" && C.FIELD_MAP.status.map[m.value])
        pushPatch.status = C.FIELD_MAP.status.map[m.value];
      else if (f.name === "importance" && C.FIELD_MAP.importance.map[m.value])
        pushPatch.importance = C.FIELD_MAP.importance.map[m.value];
      else if (f.name === "due") {
        // ★ ★★ 【★ Graph 的 dueDateTime 只有【日期粒度】★★】★★
        // ★ 微软官方：★ POST/PATCH 始终忽略 dueDateTime 的时间部分 ★
        // ★ ⇒ ★ 按【指定时区的午夜】存 → ★ 传 CST 时区就存北京零点 ★
        // ★ ★ 【★ 2026-11-09 修：★ 12:00 → 00:00 ★】★★
        // ★   ★ 因为 Graph 本来就取午夜，★ 传 12:00 反而语义含混 ★
        //
        // ★ ★★ 【★ 2026-11-09 修：★ 重复任务的 due 【改不了】★★ ★★
        // ★   ★ 实测：★ 对带 recurrence 的任务 PATCH dueDateTime 会被【忽略】★★
        // ★   ★ ⇒ ★ 重复任务的到期日由 To Do 自己管，★ 推了也没用 ★
        // ★   ★ ⇒ ★ 直接跳过，★ 否则每轮都白推一次 ★★
        if (isRecurring(t)) {
          // ★ 重复任务：★ 不推 due ★
          // ★ ★★ 但要在报告里记一笔，★ 让用户知道为什么不推 ★★
          stat.skipped.push({
            title: pair.notion ? pair.notion.title : "",
            action: "重复任务：到期日由 To Do 自己管（★ Graph 不允许改重复任务的日期 ★）",
          });
        } else {
          pushPatch.dueDateTime = m.value
            ? {
                dateTime: String(m.value).slice(0, 10) + "T00:00:00",
                timeZone: "China Standard Time",
              }
            : null;
        }
      } else if (f.name === "reminder") {
        // ★ ★★ 提醒时刻（★ ★ 这才是用户真正要的 ★ ★）★★
        // ★ ★ reminderDateTime 和 isReminderOn 必须【成对】设置 ★★
        //
        // ★★★★★ 【★ 2026-11-09 修：★ 绝不反向清空 To Do 的提醒 ★】★★★★ ★
        // ★ ★★ 原因（★ 实测踩出来的 ★）：★★
        // ★   ★ Graph 只在【真的设了提醒】时才返回 reminderDateTime 字段 ★★
        // ★   ★ ★ 而【Notion 侧读回来的提醒】可能因为格式差异而为空 ★★
        // ★   ★ ★ 一旦 m.value 为空就往回推 null ★ → ★ To Do 的提醒被抹掉 ★★
        // ★   ★ ★ ★ 后果：★ 用户在 To Do 明明设了提醒，★ 同步一次就没了 ★★
        // ★ ★★ ⇒ ★ 推送时【只写 To Do 实际有的提醒】，★ 不用合并结果反推 ★★
        if (t && t.reminderDateTime) {
          // ★ ★★ To Do 侧有提醒 → ★ 按 To Do 的原值推 ★★
          const bj = C.graphReminderToBjMoment(t.reminderDateTime.dateTime);
          if (bj) {
            pushPatch.reminderDateTime = {
              dateTime: bj.slice(0, 16) + ":00",
              timeZone: "China Standard Time",
            };
            pushPatch.isReminderOn = true;
          }
        } else if (m.action === "push" && m.value) {
          // ★ ★★ To Do 侧没有提醒，★ 但 Notion 侧有 → ★ 以 Notion 为准推过去 ★★
          pushPatch.reminderDateTime = {
            dateTime: String(m.value).slice(0, 16) + ":00",
            timeZone: "China Standard Time",
          };
          pushPatch.isReminderOn = true;
        }
        // ★ ★★ ★ To Do 侧没有提醒时，★ 【绝不】推 null ★★
        // ★ ★★ ★ 否则会把用户在 To Do 里的提醒抹掉 ★★
      }
    }
    // ★ 需要改 Notion ★
    // ★ ★ 日期同样按【时刻】判断 ★★
    const needPull =
      f.cmp === "date"
        ? !C.sameDate(f.nVal, m.value)
        : f.cmp === "reminder"
        ? !C.sameMoment(f.nVal, m.value, false, false)
        : f.nVal !== m.value;
    if (m.action === "pull" && needPull) {
      if (f.name === "title")
        pullProps[C.FIELD_MAP.title.notion] = {
          title: [{ text: { content: m.value || "" } }],
        };
      else if (f.name === "status")
        pullProps[C.FIELD_MAP.status.notion] = { status: { name: m.value } };
      else if (f.name === "importance")
        pullProps[C.FIELD_MAP.importance.notion] = { select: { name: m.value } };
      else if (f.name === "due")
        // ★ ★ 拉回 Notion：★ 写【Notion 原生格式】（★ 日期 + 提醒时刻 ★）★★
        // ★ ★ ★★ 注意：★ 这里先不写，★ 等 reminder 字段合并完再统一写 ★★
        // ★ ★ ★★ 因为日期上的时刻【就是提醒时刻】★★
        // ★ ★ ★★ 而 reminder 的合并结果在后面的字段循环里才出来 ★★
        dueNeedsWrite = true;
      else if (f.name === "reminder")
        // ★ ★ 拉回 Notion：★ 记下提醒时刻，★ 统一写进「日期」★★
        // ★ ★ ★★ Notion 原生格式：★ 一个 date 属性装下日期+时刻 ★★
        {
          const bj = String(m.value || "");
          const hasTime = /T\d{2}:\d{2}/.test(bj);
          if (hasTime) {
            // ★ ★★ 记住这个时刻，★ 后面写「日期」时要用 ★★
            mergedReminder = bj;
          }
        }
    }
  }

  // ★ ★★★ 【★ 2026-11-09 新增：★ 统一写「日期」（★ 带时刻 ★）★★★ ★
  // ★ 「日期」上的时刻 = 提醒时刻（★ 两者一致 ★）★★
  // ★ ⇒ ★ 用户在表格里看到"11月9日 16:00"，★ 一眼就知道几点要做 ★★
  // ★ ★★ 提醒不在到期日当天时（★ 例如提前一天提醒 ★）→ ★ 只写日期 ★★
  if (dueNeedsWrite) {
    const val = mergeDueWithTime(final.due, pair.notion.due, mergedReminder);
    if (val) {
      pullProps[C.FIELD_MAP.due.notion] = { date: { start: val } };
    }
  }

  // ★ ★★★ 【★ 2026-11-09 新增：★ 同步「重复规则」★★ ★★★
  // ★ 重复规则是【只读镜像】：★ 规则只存在于 To Do，★ Notion 侧只展示 ★
  // ★ ⇒ ★ 只拉不推，★ 也不参与三方合并（★ 没有冲突可裁决 ★）★★
  if (t && t._recurrenceText) {
    const cur = n && n.recurrenceText ? n.recurrenceText : "";
    if (cur !== t._recurrenceText) {
      pullProps["重复规则"] = {
        rich_text: [{ text: { content: t._recurrenceText } }],
      };
    }
  } else if (n && n.recurrenceText) {
    // ★ To Do 侧不再是重复任务了 → ★ 清掉 Notion 上的标记 ★
    pullProps["重复规则"] = { rich_text: [{ text: { content: "" } }] };
  }

  // ★ ★★ 提醒已在上面的【reminder 字段】里统一处理 ★★
  // ★ ★★ （★ 2026-11-08 修：★ 原来这里有一段独立逻辑，★ 用 bjDay 按【天】比提醒 ★★
  // ★ ★★  → ★ 15:00 和 16:00 被当成同一天 → ★ 改了不生效 ★★
  // ★ ★★  → ★ 现在统一走 fields 里的 reminder 字段，★ 按【时刻】比 ★★）★★

  return { actions, pushPatch, pullProps, key, final };
}

// ════════════════════════════════════════════
// ★ ★ 基线读写（★ Notion 优先，★ 保证本地/云端一致 ★）★
// ════════════════════════════════════════════

/** ★ 把 notion客户端 的 callApi 适配成基线模块要的 api(path, method, body, token) ★ */
function baselineApi() {
  return async function api(pathname, method, body) {
    return nc.callApi(method, pathname, body, "2025-09-03");
  };
}

/**
 * ★ 读基线：★ 优先 Notion，★ 读不到才用文件 ★
 * ★ ★ 为什么优先 Notion：★ 云端没有本地文件，★ 且两边要一致 ★★
 */
async function loadBaselineSmart() {
  try {
    const fromNotion = await BASE.loadBaselineFromNotion(
      baselineApi(),
      BASE.BASELINE_DB,
      null
    );
    if (fromNotion && Object.keys(fromNotion).length) {
      log("  → 基线来自 Notion（★ 本地/云端一致 ★）：" + Object.keys(fromNotion).length + " 条");
      return fromNotion;
    }
  } catch (e) {
    log("  → Notion 基线读取失败，用本地文件");
  }
  const fromFile = C.loadBaseline(cfg.baselineFile);
  log("  → 基线来自本地文件：" + Object.keys(fromFile).length + " 条");
  return fromFile;
}

/**
 * ★ 写基线：★ 文件 + Notion 两边都写 ★
 */
async function saveBaselineSmart(baseline) {
  try {
    await BASE.saveBaselineToNotion(baseline, baselineApi(), BASE.BASELINE_DB, null);
    log("  → 基线已写入 Notion（★ 云端能读到 ★）");
  } catch (e) {
    log("  → Notion 基线写入失败：" + String(e.message).slice(0, 60));
  }
}

// ════════════════════════════════════════════
// ★ 五、执行同步 ★
// ════════════════════════════════════════════
async function runSync(pairs, todoCtx, baseline) {
  log("【3/4】执行同步…");
  const { client, list } = todoCtx;

  for (const pair of pairs) {
    const title = pair.notion
      ? pair.notion.title
      : pair.todo
        ? pair.todo.title
        : "(无标题)";

    try {
      // ═══ 情况 A：Notion 有、To Do 没有 → 【交给归位轮处理】═══
      // ★ ★★★ 【★ 2026-11-09 改：★ 主同步【不再新建】★★】★★★ ★
      // ★ ★ 原因：★ 「新建」和「归位」两件事都在动同一批任务，★ 会互相打架 ★
      // ★ ★       ★ 主同步建一条 → ★ 归位轮又搬一次 → ★ 下一轮再建 → ★ 死循环 ★
      // ★ ★ ★ 归位轮（★ relocateAll ★）已经会：★★
      // ★ ★   ★ 目标列表没有 → ★ 从当前列表【搬】过去（★ 等价于新建 ★）★★
      // ★ ★   ★ 目标列表有 → ★ 把 Notion 的 ID 指过去 ★★
      // ★ ★ ★ 所以主同步只做【已有任务的字段同步】，★ 不碰创建 ★★★
      if (pair.isNew) {
        if (DRY) {
          stat.created.push({
            title,
            action:
              "待归位到「" +
              (pair.notion.targetListName || list.displayName) +
              "」（干跑）",
          });
        }
        continue;
      }

      // ═══ 情况 B：To Do 有、Notion 没有 → 拉回新建 ═══
      if (pair.isNewFromTodo) {
        if (!ONLY_PUSH && !DRY) {
          const props = todoToNotionProps(pair.todo);
          const created = await nc.createPage(
            nc.bareDataSourceId(cfg.notionDbId),
            props
          );
          stat.created.push({ title, action: "从 To Do 拉回 Notion" });
        } else {
          stat.created.push({ title, action: "从 To Do 拉回（干跑）" });
        }
        continue;
      }

      // ═══ 情况 C：两边都有 → 字段级合并 ═══
      const m = mergePair(pair, baseline);

      // ★ 推送到 To Do ★
      if (!ONLY_PULL && Object.keys(m.pushPatch).length > 0) {
        if (DRY) {
          stat.pushed.push({ title, fields: Object.keys(m.pushPatch).join("、") });
        } else {
          // ★ ★★ 【★ 2026-11-09 改：★ 用任务【实际所在列表】★★】★★★ ★
          // ★ ★ 以前写死 list.id（★ 默认列表 ★）→ ★ 多列表后更新会找不到任务 ★★
          const curList =
            todoCtx.targets.find((l) => l.displayName === pair.todo._list) || list;
          await client.updateTask(curList.id, pair.todo.id, m.pushPatch);
          stat.pushed.push({
            title,
            fields: Object.keys(m.pushPatch).join("、"),
          });
        }
      }

      // ★ 拉回 Notion ★
      if (!ONLY_PUSH && Object.keys(m.pullProps).length > 0) {
        if (DRY) {
          stat.pulled.push({ title, fields: Object.keys(m.pullProps).join("、") });
        } else {
          await nc.updatePage(pair.notion.pageId, m.pullProps);
          stat.pulled.push({
            title,
            fields: Object.keys(m.pullProps).join("、"),
          });
        }
      }


      // ★ 记冲突 ★
      if (m.actions.conflicts.length > 0) {
        stat.conflicts.push({
          title,
          items: m.actions.conflicts,
        });
      }

      // ★ ★★ 子任务由【独立一轮】处理（★ syncAllSubtasks ★）★★
      // ★ ★★ 原因：★ 子任务的勾选进度是持续的，★ 已完成的任务也要同步 ★★

      // ★ 写基线（★ 记录同步【后】的最终状态 ★）★★
      // ★ ★★ 【★ 关键：★ 必须记【合并后的最终值 m.final】，★★
      // ★   不是【同步前读到的旧值】★★
      // ★   否则基线永远慢一拍，★ 下次会误判「对方又改了」→ ★ 反复乱推 ★★
      if (!DRY) {
        const final = m.final || {};
        const nState = {
          title: m.pullProps.title ? title : pair.notion.title,
          status: pair.notion.status,
          importance: pair.notion.importance,
          // ★ ★★★ 【★ 2026-11-09 定稿：★ Notion 原生格式 ★】★★★ ★
          // ★ ★★ 「日期」= 任务日期（★ 纯日期，★ 按天比 ★）★★
          // ★ ★★ ★ 基线口径必须和比较口径【完全一致】，★ 否则每轮都判「改了」★★
          due: C.normDate(C.bjDay(pair.notion.due, false)),
          // ★ ★★★ 提醒时刻 = 「日期」里带的那个时刻 ★★★ ★
          // ★ ★★ Notion 原生格式：★ 一个 date 属性装下日期+时刻 ★★
          // ★ ★★ ★ 所以基线里记【「日期」的完整值】★★
          // ★ ★★ ★ ★ 不记 → ★ hasBase=false → ★ 每轮都判「提醒要推」★★
          reminder: C.normDate(pair.notion.due || ""),
        };
        const tState = {
          title: pair.todo.title,
          status: pair.todo.status,
          importance: pair.todo.importance,
          due: C.normDate(pair.todo.dueDateTime ? pair.todo.dueDateTime.dateTime : ""),
          // ★ ★★ To Do 侧的提醒时刻 ★★
          reminder: C.normDate(
            pair.todo.reminderDateTime ? pair.todo.reminderDateTime.dateTime : ""
          ),
        };

        // ★ ★ 用合并结果覆盖成【同步后的最终值】★★
        // ★ Notion 侧的最终值（★ 拉回时改的是 Notion ★）★★
        if (final.title !== undefined) nState.title = final.title;
        if (final.status !== undefined) nState.status = final.status;
        if (final.importance !== undefined) nState.importance = final.importance;
        if (final.due !== undefined) nState.due = C.normDate(final.due);
        // ★ ★★ 提醒时刻（★ 合并后的最终值 ★）★★
        // ★ ★ 必须记，★ 否则基线里没有这个键 → ★ hasBase=false ★
        // ★ ★ → ★ 每次同步都判「提醒要改」→ ★ 反复重推 ★★
        if (final.reminder !== undefined)
          nState.reminder = C.normDate(final.reminder);
        // ★ To Do 侧的最终值（★ 推送时改的是 To Do ★）★★
        if (final.title !== undefined) tState.title = final.title;
        if (final.status !== undefined)
          tState.status = C.FIELD_MAP.status.map[final.status] || tState.status;
        if (final.importance !== undefined)
          tState.importance = C.FIELD_MAP.importance.map[final.importance] || tState.importance;
        if (final.due !== undefined) tState.due = C.normDate(final.due);
        // ★ ★★ To Do 侧的提醒最终值 ★★
        if (final.reminder !== undefined)
          tState.reminder = C.normDate(final.reminder);

        C.setBaseline(baseline, m.key, nState, tState, {
          nT: Date.parse(pair.notion.lastEdited || 0),
          tT: Date.parse(pair.todo.lastModifiedDateTime || 0),
        });
      }
    } catch (e) {
      stat.errors.push({ title, msg: String(e.message).slice(0, 160) });
    }
  }
}

// ════════════════════════════════════════════
// ★ ★★ 列表归位（★ 独立一轮 ★）★★
// ════════════════════════════════════════════
/**
 * ★★★ 把 To Do 任务搬到【它该在的列表】 ★★★
 *
 * ★ ★★ 为什么独立成一轮（★ 不挂在主同步里 ★）：★★
 * ★   主同步是【按 ID / 标题配对】的，★ 而归位需要【按类别找目标】★★
 * ★   ★ 两者混在一起时，★ 同名多份会导致配对错乱 → ★ 反复搬家 ★
 * ★   ★ 独立一轮：★ 直接遍历 Notion 的活跃页面 ★
 * ★     → ★ 按【类别】找到目标列表 ★
 * ★     → ★ 按【标题】找到该列表里对应的那条 ★
 * ★     → ★ 不在目标列表就搬过去 ★★
 *
 * @param notionRows Notion 全部任务
 * @param todoCtx     To Do 上下文
 */
async function relocateAll(notionRows, todoCtx) {
  const { client, targets } = todoCtx;
  const map = cfg.todoListCategoryMap || {};

  // ★ 按列表缓存任务（★ 避免反复读 API ★）★★
  const tasksByList = {};
  for (const L of targets) {
    try {
      tasksByList[L.displayName] = await client.tasks(L.id);
    } catch (e) {
      tasksByList[L.displayName] = [];
    }
  }

  let moved = 0;
  let checked = 0;
  for (const page of notionRows) {
    const pr = page.properties || {};
    const status = C.readNotionProp(pr, C.FIELD_MAP.status.notion) || "";
    if (status === "完成") continue;
    const title = C.readNotionProp(pr, C.FIELD_MAP.title.notion) || "";
    if (!title) continue;
    const relIds = C.readNotionProp(pr, "类别") || [];
    const cat = relIds.length ? (catCache.idToName[relIds[0]] || "") : "";
    if (!cat) continue;
    const wantName = C.listOfCategory(map, cat);
    if (!wantName) continue;
    const wantList = targets.find((l) => l.displayName === wantName);
    if (!wantList) continue;
    checked++;

    // ★ ★ 目标列表里有没有同名任务？★★
    const inTarget = (tasksByList[wantName] || []).filter(
      (t) => C.norm(t.title) === C.norm(title) && t.status !== "completed"
    );
    if (inTarget.length) {
      // ★ ★ 有了 → ★ 确认 Notion 的 ID 指向它 ★★
      const todoId = C.readNotionProp(pr, "ToDo ID") || "";
      const target = inTarget.find((t) => t.id === todoId) || inTarget[0];
      if (target.id !== todoId) {
        if (DRY) {
          stat.moved.push({
            title,
            action: "ID 改指向「" + wantName + "」里的那条（干跑）",
          });
        } else {
          await nc.updatePage(page.id, {
            "ToDo ID": { rich_text: [{ text: { content: target.id } }] },
          });
          stat.moved.push({
            title,
            action: "ID 改指向「" + wantName + "」里的那条",
          });
          moved++;
        }
      }
      continue;
    }

    // ★ ★ 目标列表里没有 → ★ 从【当前列表】搬过去 ★★
    const allTasks = Object.keys(tasksByList).flatMap((k) => tasksByList[k]);
    const same = allTasks.filter(
      (t) => C.norm(t.title) === C.norm(title) && t.status !== "completed"
    );
    if (!same.length) {
      // ★ ★★★ 【★ 2026-11-09 新增：★ 两边都没有 → ★ 直接在目标列表新建 ★】★★★ ★
      // ★ ★ 原因：★ 主同步已不再新建，★ 新建职责全在归位轮 ★★
      const payload = notionToTodoTask(readNotionTask(page));
      if (DRY) {
        stat.created.push({
          title,
          action: "新建到「" + wantName + "」（干跑）",
        });
      } else {
        const created = await client.createTask(wantList.id, payload);
        await nc.updatePage(page.id, {
          "ToDo ID": { rich_text: [{ text: { content: created.id } }] },
        });
        created._list = wantName;
        tasksByList[wantName].push(created);
        stat.created.push({
          title,
          action: "新建到「" + wantName + "」（类别：" + cat + "）",
        });
        moved++;
      }
      continue;
    }
    const src = same[0];
    const fromList = targets.find((l) => l.displayName === src._list);
    if (!fromList) continue;

    if (DRY) {
      stat.moved.push({
        title,
        action: "「" + src._list + "」→ 「" + wantName + "」（干跑）",
      });
    } else {
      const mv = await client.moveTask(fromList.id, src.id, wantList.id);
      if (mv.ok && mv.newTask) {
        await nc.updatePage(page.id, {
          "ToDo ID": { rich_text: [{ text: { content: mv.newTask.id } }] },
        });
        // ★ 目标列表的缓存也要更新 ★
        mv.newTask._list = wantName;
        tasksByList[wantName].push(mv.newTask);
        stat.moved.push({
          title,
          action:
            "「" + src._list + "」→ 「" + wantName + "」" +
            "（类别：" + cat + "）（清单项 " + mv.movedItems + " 项）",
        });
        moved++;
      } else {
        stat.errors.push({
          title,
          msg: "迁移失败：" + String(mv.error || "未知原因"),
        });
      }
    }
  }
  log("  → 归位检查 " + checked + " 条，★ 调整 " + moved + " 条 ★");
}

// ════════════════════════════════════════════
// ★ ★★ 子任务同步（★ 独立一轮 ★）★★
// ════════════════════════════════════════════
/**
 * ★ ★★ 把 Notion 正文里的子任务（to_do 块）同步成 To Do 的清单项 ★★
 *
 * ★ ★★ 为什么【独立一轮】而不是挂在主同步里：★★
 * ★   主同步只处理【未开始/进行中】的任务（★ 同步范围 ★）★★
 * ★   ★ 但子任务的【勾选进度】是持续的 ★——★★
 * ★   ★ 一个已完成的任务，★ 它的子任务可能还在推进 ★
 * ★   ★ 而且用户在 To Do 里勾了子任务，★ 也该回写到 Notion ★★
 * ★ → ★ 所以这一轮扫【所有有 ToDo ID 的任务】，★ 不受同步范围限制 ★★
 *
 * ★ ★★ 成本控制：★★
 * ★   只有【有子任务】的任务才会真正写 To Do ★
 * ★   绝大多数任务没有子任务 → ★ 只是多读一次 Notion 块 ★★
 *
 * ★ ★★★ 【★ 2026-11-09 修：★ 改用【配对结果】而不是自己按 ID 找 ★★★】★★
 * ★ ★★ 原来：★ 只处理【Notion 侧有 ToDo ID】的任务 ★★
 * ★ ★★ 问题：★ ① 今天新建的任务（★ 还没回写 ID ★）★ 子任务不会同步 ★★
 * ★ ★★       ② 昨天已完成的任务（★ 有 ID ★）★ 子任务会同步过去 ★★
 * ★ ★★       → ★★ 在 To Do 里看到「今天的任务 + 昨天的子任务（已勾选）」★★
 * ★ ★★ 现在：★ 用主流程算好的配对（★ pairs ★）★ ★ 配到哪条就同步到哪条 ★★
 */
async function syncAllSubtasks(notionRows, todoCtx, pairs) {
  const { client, list } = todoCtx;

  // ★ ★★ 建索引：★ Notion 页面 id → 配对到的 To Do 任务 ★
  const pairedTodoByPage = new Map();
  for (const pr of pairs || []) {
    if (pr.notion && pr.todo) {
      pairedTodoByPage.set(pr.notion.pageId, pr.todo);
    }
  }

  let checked = 0, changed = 0;

  // ★ ★★ 【★ 2026-11-09 修：★ 只遍历【真正配对成功】的页面 ★】★★
  // ★ ★★ 原因：★ Notion 每天一条同名任务，★ 遍历全部会【同一条 To Do 任务处理两次】★★
  // ★ ★★       ★ → ★ 第二次看到「子任务已存在」→ ★ 不新增 ★
  // ★ ★★       ★ → ★ 而且会把【今天】的子任务状态写成【昨天】的 ★★★
  const pairedPages = (pairs || [])
    .filter((pr) => pr.notion && pr.todo)
    .map((pr) => pr.page)
    .filter(Boolean);
  // ★ ★ 加上没配对但有 ID 的（★ 兼容旧数据 ★）★★
  // ★ ★★ 【★ 2026-11-09 修：★ 只加【未完成】的 ★】★★
  // ★ ★★ 原因：★ 已完成的历史记录让位给今天的 ★★
  for (const pg of notionRows) {
    const tid = C.readNotionProp(pg.properties || {}, "ToDo ID");
    const st = C.readNotionProp(pg.properties || {}, C.FIELD_MAP.status.notion);
    if (tid && st !== "完成" && !pairedPages.some((x) => x.id === pg.id)) pairedPages.push(pg);
  }

  for (const page of pairedPages) {
    const p = page.properties || {};
    const title = C.readNotionProp(p, C.FIELD_MAP.title.notion) || "";

    // ★ ★★ 取配对到的 To Do 任务 ★★
    // ★ ★ 优先用配对结果；★ 没有就退回按 ToDo ID 找（★ 兼容旧数据 ★）★★
    let td = pairedTodoByPage.get(page.id);
    if (!td) {
      const todoId = C.readNotionProp(p, "ToDo ID") || "";
      if (!todoId) continue;
      td = (todoCtx.tasks || []).find((t) => t.id === todoId);
      if (!td) continue;
    }

    try {
      const subs = await SUB.readNotionSubtasks(page.id);
      if (!subs.length) continue;
      checked++;

      if (DRY) {
        stat.subtasks.push({
          title,
          action: "子任务 " + subs.length + " 项（干跑）",
        });
        continue;
      }

      // ★ ★★ 方向裁决需要时间戳 ★★
      // ★ Notion 侧：★ 页面最后编辑时间 ★
      // ★ To Do 侧：★ 任务最后修改时间 ★（★ 清单项本身没有时间戳 ★）★★
      // ★ ★ 新建的任务没有 lastModifiedDateTime → ★ 传 undefined ★
      // ★ ★（★ undefined 时 decideCheckSource 会认为「没时间」→ ★ 听 Notion 的 ★）★★
      const r = await SUB.syncSubtasksToTodo(
        client,
        list.id,
        td.id,
        subs,
        {
          nTime: page.last_edited_time,
          tTime: td.lastModifiedDateTime || null,
        }
      );
      if (r.added || r.updated || r.removed || r.backToNotion) {
        changed++;
        stat.subtasks.push({
          title,
          action:
            "新增 " + r.added + " / 改 " + r.updated + " / 删 " + r.removed +
            (r.backToNotion ? " / 回写Notion " + r.backToNotion : ""),
        });
      }

      // ★ ★★ 反向：★ To Do 里勾了 → Notion 正文也打勾 ★★
      // ★ ★★ 只在【To Do 侧更新过】时才回写，★ 避免和上面的推送打架 ★★
      if (r.backToNotion > 0) {
        try {
          const items = await client.checklistItems(list.id, td.id);
          const stateMap = SUB.buildCheckStateFromTodo(items);
          if (Object.keys(stateMap).length) {
            const blocks = await nc.listBlockChildren(page.id);
            const n = await SUB.writeNotionSubtaskChecks(
              page.id,
              blocks,
              stateMap
            );
            if (n) {
              stat.subtasks.push({
                title,
                action: "回写 Notion 勾选 " + n + " 项",
              });
            }
          }
        } catch (e) {
          /* 反向失败不致命 */
        }
      }
    } catch (e) {
      /* 子任务同步失败不致命，★ 不影响主流程 ★ */
    }
  }

  log("  → 子任务：扫到 " + checked + " 个带子任务的任务，★ 改动 " + changed + " 个 ★");
}

// ════════════════════════════════════════════
// ★ 六、中文 HTML 报告 ★
// ════════════════════════════════════════════
function esc(s) {
  return String(s === null || s === undefined ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildReport() {
  const total =
    stat.created.length + stat.pushed.length + stat.pulled.length +
    stat.conflicts.length + stat.errors.length;

  let issues = 0;
  if (stat.errors.length) issues += stat.errors.length;
  if (stat.conflicts.length) issues += stat.conflicts.length;

  const items = (arr, renderFn) =>
    arr.length
      ? "<ul>" + arr.map(renderFn).join("") + "</ul>"
      : '<p class="empty">（没有）</p>';

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Notion ↔ To Do 同步报告</title>
<style>
  :root{
    --bg:#f7f8fa; --card:#fff; --line:#e4e7ec; --text:#1a1d21;
    --muted:#656d76; --ok:#1a7f4b; --okbg:#e8f6ee;
    --warn:#9a6400; --warnbg:#fff4e0;
    --err:#c0392b; --errbg:#fdecea; --info:#1f6feb; --infobg:#eaf2ff;
  }
  *{box-sizing:border-box}
  body{margin:0;padding:28px 20px;background:var(--bg);color:var(--text);
    font-family:"Microsoft YaHei","PingFang SC",-apple-system,sans-serif;line-height:1.65}
  .wrap{max-width:900px;margin:0 auto}
  h1{font-size:22px;margin:0 0 4px}
  .sub{color:var(--muted);font-size:13px;margin-bottom:22px}
  .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:24px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px}
  .card .n{font-size:26px;font-weight:600;line-height:1.2}
  .card .l{font-size:12px;color:var(--muted);margin-top:2px}
  .n.ok{color:var(--ok)} .n.warn{color:var(--warn)} .n.err{color:var(--err)} .n.info{color:var(--info)}
  section{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px 20px;margin-bottom:14px}
  h2{font-size:15px;margin:0 0 10px;display:flex;align-items:center;gap:8px}
  .badge{font-size:11px;padding:2px 8px;border-radius:20px;font-weight:400}
  .b-ok{background:var(--okbg);color:var(--ok)}
  .b-warn{background:var(--warnbg);color:var(--warn)}
  .b-err{background:var(--errbg);color:var(--err)}
  .b-info{background:var(--infobg);color:var(--info)}
  ul{margin:0;padding-left:20px}
  li{margin:4px 0;font-size:13px}
  .empty{color:var(--muted);font-size:13px;margin:0}
  .field{color:var(--muted);font-size:12px}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line)}
  th{color:var(--muted);font-weight:500;font-size:12px}
  .banner{padding:14px 18px;border-radius:10px;margin-bottom:18px;font-size:14px}
  .b-good{background:var(--okbg);color:var(--ok)}
  .b-warn{background:var(--warnbg);color:var(--warn)}
  .b-bad{background:var(--errbg);color:var(--err)}
  code{background:#eef0f3;padding:1px 5px;border-radius:4px;font-size:12px}
</style>
</head>
<body>
<div class="wrap">

<h1>Notion ↔ Microsoft To Do 同步报告</h1>
<div class="sub">
  ${new Date().toLocaleString("zh-CN")}　｜　模式：${DRY ? "干跑（未实际修改）" : "实际同步"}　｜　冲突策略：${esc(cfg.conflictStrategy)}
</div>

${
  issues === 0
    ? `<div class="banner b-good">✔ 同步完成，没有冲突也没有错误。</div>`
    : `<div class="banner ${stat.errors.length ? "b-bad" : "b-warn"}">${
        stat.errors.length
          ? "✘ 有 " + stat.errors.length + " 条出错"
          : "⚠ 有 " + stat.conflicts.length + " 条冲突"
      }，详见下方。</div>`
}

<div class="cards">
  <div class="card"><div class="n info">${stat.totalNotion}</div><div class="l">Notion 任务数</div></div>
  <div class="card"><div class="n info">${stat.totalTodo}</div><div class="l">To Do 任务数</div></div>
  <div class="card"><div class="n ${stat.matched ? "ok" : ""}">${stat.matched}</div><div class="l">成功配对</div></div>
  <div class="card"><div class="n ${stat.created.length ? "info" : ""}">${stat.created.length}</div><div class="l">新建</div></div>
  <div class="card"><div class="n ${stat.pushed.length ? "ok" : ""}">${stat.pushed.length}</div><div class="l">推到 To Do</div></div>
  <div class="card"><div class="n ${stat.moved.length ? "ok" : ""}">${stat.moved.length}</div><div class="l">列表迁移</div></div>
  <div class="card"><div class="n ${stat.pulled.length ? "ok" : ""}">${stat.pulled.length}</div><div class="l">拉回 Notion</div></div>
  <div class="card"><div class="n ${stat.conflicts.length ? "warn" : ""}">${stat.conflicts.length}</div><div class="l">冲突</div></div>
  <div class="card"><div class="n ${stat.errors.length ? "err" : ""}">${stat.errors.length}</div><div class="l">错误</div></div>
</div>

<section>
  <h2>➕ 新建 <span class="badge ${stat.created.length ? "b-info" : "b-ok"}">${stat.created.length}</span></h2>
  ${items(stat.created, (x) => `<li>${esc(x.title)} <span class="field">— ${esc(x.action)}</span></li>`)}
</section>

<section>
  <h2>↑ 推送到 To Do <span class="badge ${stat.pushed.length ? "b-ok" : "b-ok"}">${stat.pushed.length}</span></h2>
  ${items(stat.pushed, (x) => `<li>${esc(x.title)} <span class="field">— 改字段：${esc(x.fields)}</span></li>`)}
</section>

<section>
  <h2>↓ 拉回 Notion <span class="badge ${stat.pulled.length ? "b-ok" : "b-ok"}">${stat.pulled.length}</span></h2>
  ${items(stat.pulled, (x) => `<li>${esc(x.title)} <span class="field">— 改字段：${esc(x.fields)}</span></li>`)}
</section>

${
  stat.subtasks.length
    ? `<section>
  <h2>☑ 子任务（★ Notion 正文 ↔ To Do 清单项 ★）<span class="badge b-info">${stat.subtasks.length}</span></h2>
  <ul>${stat.subtasks.map((x) => `<li>${esc(x.title)} <span class="field">— ${esc(x.action)}</span></li>`).join("")}</ul>
</section>`
    : ""
}

${
  stat.conflicts.length
    ? `<section>
  <h2>⚠ 冲突（两边都改了同一字段）<span class="badge b-warn">${stat.conflicts.length}</span></h2>
  <p class="empty" style="margin-bottom:8px">按策略 <code>${esc(cfg.conflictStrategy)}</code> 裁决，获胜方已写入。</p>
  <table><thead><tr><th>任务</th><th>字段</th><th>Notion 值</th><th>To Do 值</th><th>采用</th></tr></thead><tbody>
  ${stat.conflicts
    .map(
      (c) =>
        c.items
          .map(
            (i) =>
              `<tr><td>${esc(c.title)}</td><td>${esc(i.field)}</td><td>${esc(i.notion)}</td><td>${esc(i.todo)}</td><td><strong>${esc(i.winner)}</strong></td></tr>`
          )
          .join("")
    )
    .join("")}
  </tbody></table>
</section>`
    : ""
}

${
  stat.errors.length
    ? `<section>
  <h2>✘ 错误 <span class="badge b-err">${stat.errors.length}</span></h2>
  <ul>${stat.errors.map((e) => `<li>${esc(e.title)} <span class="field">— ${esc(e.msg)}</span></li>`).join("")}</ul>
</section>`
    : ""
}

<section>
  <h2>↔ 列表迁移 <span class="badge b-ok">${stat.moved.length}</span></h2>
  ${items(stat.moved, (x) => `<li>${esc(x.title)} <span class="field">— ${esc(x.action)}</span></li>`)}
</section>

<section>
  <h2>ℹ 本次配置</h2>
  <table>
    <tr><th>Notion 库</th><td><code>${esc(cfg.notionDbId)}</code>（✅ 任务管理 / 待办清单）</td></tr>
    <tr><th>To Do 列表</th><td><code>${esc(cfg.todoListName || "Tasks（默认）")}</code></td></tr>
    <tr><th>列表映射</th><td><code>${esc(Object.entries(cfg.todoListCategoryMap || {}).map(([a, b]) => a + " → " + b).join("　/　") || "（未配置）")}</code></td></tr>
    <tr><th>冲突策略</th><td><code>${esc(cfg.conflictStrategy)}</code>（newer = 谁改得晚听谁的）</td></tr>
    <tr><th>基线文件</th><td><code>${esc(cfg.baselineFile)}</code></td></tr>
  </table>
</section>

</div>
</body>
</html>`;
  return html;
}

function writeReport() {
  const dir = path.dirname(REPORT);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(REPORT, buildReport(), "utf8");
  return REPORT;
}

// ════════════════════════════════════════════
// ★ 主流程 ★
// ════════════════════════════════════════════
async function main() {
  console.log("");
  console.log("============================================================");
  console.log("  Notion ↔ Microsoft To Do 双向同步");
  console.log("  " + (DRY ? "【干跑模式】只看不改" : "【实际同步】"));
  console.log("============================================================");
  console.log("");

  applyCloudEnv(cfg);

  // ═══ 读基线（★ 优先从 Notion 读，★ 保证本地/云端一致 ★）═══
  const baseline = await loadBaselineSmart();

  // ★ ★★ 读类别库（★ 必须在 readNotion 之前，★ 因为 readNotionTask 要用 ★）★★
  catCache = await loadCategories();

  const notionData = await readNotion();
  const todoCtx = await readTodo();

  log("【3/5】配对…");
  const pairs = buildPairs(
    notionData.kept,
    todoCtx.tasks,
    todoCtx.list.displayName,
    notionData.all
  );
  log(
    "  → 配对成功 " + stat.matched + " 组，新建 " +
    (pairs.filter((p) => p.isNew).length + pairs.filter((p) => p.isNewFromTodo).length) +
    " 组"
  );

  await runSync(pairs, todoCtx, baseline);

  // ★ ★★ 列表归位（★ 独立一轮，★ 类别 ↔ 列表 联动 ★）★★
  // ★ ★ 放在主同步【之后】★★
  // ★ ★ 原因：★ 归位会改 To Do 的任务 ID，★ 主同步的配对基于旧 ID ★★
  // ★ ★ ★ 先做完字段同步，★ 再统一归位，★ 避免来回打架 ★★★
  if (!ONLY_PULL && !ONLY_PUSH && cfg.migrateToCorrectList) {
    log("【3.4/5】列表归位…");
    await relocateAll(notionData.all, todoCtx);
  }

  // ★ ★★ 子任务同步（★ 独立一轮，★ 扫全部任务 ★）★★
  if (!ONLY_PULL && !ONLY_PUSH) {
    log("【3.5/5】同步子任务…");
    await syncAllSubtasks(notionData.all, todoCtx, pairs);
  }

  if (!DRY) {
    // ★ ★ 写基线：★ 文件 + Notion 两边都写 ★★
    C.saveBaseline(cfg.baselineFile, baseline);
    await saveBaselineSmart(baseline);
    saveConfig(cfg);
  }

  log("【4/5】生成报告…");
  const rp = writeReport();
  log("  → " + rp);

  log("【5/5】完成");
  console.log("");
  console.log("  ────────────────────────────────────────");
  console.log("   新建 " + stat.created.length +
    " ｜ 推送 " + stat.pushed.length +
    " ｜ 拉回 " + stat.pulled.length +
    " ｜ 迁移 " + stat.moved.length +
    " ｜ 冲突 " + stat.conflicts.length +
    " ｜ 错误 " + stat.errors.length);
  console.log("  ────────────────────────────────────────");
  console.log("");
  console.log("  报告已生成，双击查看：");
  console.log("    " + rp);
  console.log("");

  if (stat.errors.length) process.exit(1);
}

main().catch((e) => {
  console.error("");
  console.error("  ✘ 同步失败：" + (e && e.message ? e.message : String(e)));
  console.error("");
  if (e && e.stack) console.error(e.stack.split("\n").slice(1, 4).join("\n"));
  process.exit(1);
});
