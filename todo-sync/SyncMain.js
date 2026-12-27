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
  deleted: [],      // ★ ★★ 【★ 2026-11-09 新增：★ 「用户在 To Do 删除了」的页面 ★】★★
  idRetargeted: [], // ★ ★★ 【★ 2026-11-09 新增：★ ID 失效后改跟同名的那条 ★】★★
  errors: [],      // ★ 出错的 ★
  subtasks: [],    // ★ 子任务同步的 ★
  skipped: [],     // ★ ★★ 【★ 2026-11-09 晚 新增：★ 跳过的（★ 如「属性已删」★）★★
  matched: 0,      // ★ 配对成功的 ★
  totalNotion: 0,
  totalTodo: 0,
};

// ════════════════════════════════════════════
// ★ ★★★ 【★ 2026-11-09 晚 新增：★ Notion 库属性白名单 ★】★★★ ★
// ★ ★★ 目的：★ 属性被用户删了 / 改名了 → ★ 代码不该再往里写 ★★
// ★ ★★ 否则：★ Notion 返 400 → ★ 整轮 exit 1 → ★ 【自续链断掉】★★★ ★
// ★ ★★ ★ 这是 2026-11-09 20:55 链条断裂的【真正原因】★★★ ★
// ★
// ★ ★★ 教训（★ 同源 ★）：★「保护要按字段精确，★ 不能整块 return」★★★ ★
// ★ ★★ 属性清单 = ★ 每轮读一次库 schema ★（★ 成本 1 次请求 ★）★★
let notionPropNames = null;   // ★ null = 还没读 ★

/** ★ 读 Notion 库的属性清单（★ 每轮一次 ★） */
async function loadNotionPropNames() {
  const dbId = nc.bareDataSourceId(cfg.notionDbId);
  try {
    const r = await nc.callApi(
      "GET",
      "databases/" + dbId,
      null,
      "2022-06-28"
    );
    const names = Object.keys(r.properties || {});
    notionPropNames = new Set(names);
    log("  → Notion 属性清单：" + names.join("、"));
  } catch (e) {
    // ★ 读不到就【不启用白名单】★ → 保持旧行为（★ 宁可报错也不静默丢数据 ★）
    notionPropNames = null;
    log("  → ★ 读属性清单失败（★ 不启用白名单 ★）：" + String(e.message).slice(0, 80));
  }
}

/**
 * ★ 把要写的属性【过滤成库里真实存在的】★
 *
 * ★ ★★ 关键：★ 被过滤掉的属性要【记一笔】★★
 * ★ ★★ 否则用户完全不知道「提醒同步不过去」是因为属性被删了 ★★★★
 *
 * @param {Object} props  待写的属性
 * @returns {Object} 过滤后的属性
 */
function filterProps(props) {
  if (!notionPropNames) return props;   // ★ 没启用白名单 → 原样返回 ★
  const out = {};
  const dropped = [];
  for (const k of Object.keys(props || {})) {
    if (notionPropNames.has(k)) out[k] = props[k];
    else dropped.push(k);
  }
  if (dropped.length) {
    log("  → ★ 跳过库里不存在的属性：" + dropped.join("、"));
  }
  return out;
}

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
  // ★ ★★★★ 【★ 2026-11-10 修：★ 提醒时刻【只从「日期」读】★★★★ ★
  // ★ ★★★★ ★ 完全原生（★ 用户定案 ★）：★ 一个「日期」属性装【到期日+时刻】★★
  // ★ ★★ ★ 那个时刻就是提醒时刻 ★★（★ 闹钟铃铛也挂在这个属性上 ★）★★
  // ★ ★★ ⇒ ★ 不再依赖任何额外的属性 ★★★★
  out.reminderRaw = out.due || "";
  out.reminder = C.computeReminder(out.due, out.reminderRaw);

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
    C.findListByName(targets, cfg.todoListName) || targets[0];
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
      // ★ ★★★ 【★ 2026-11-09 晚 新增：★ 记 listId ★】★★★ ★
      // ★ ★★ 用途：★ 删任务时需要 listId（★ deleteTask 要 ★）★★
      t._listId = l.id;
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
function buildPairs(notionRows, todoTasks, mainListName, allNotionRows, baseline) {
  const byTodoId = new Map();
  for (const t of todoTasks) byTodoId.set(t.id, t);

  // ★ ★★★ 【★ 2026-11-09 新增：★ To Do 全库 ID 集合 ★】★★★ ★
  // ★ ★★ 用途：★ 判定「用户在 To Do 删除了任务」★★
  // ★ ★★ ★ 判据：★ Notion 页面有 ToDo ID ★ 但这个 ID 不在集合里 ★
  // ★ ★★★ ★ 实测：★ Notion 侧 21 个活跃页面 ★ ID 命中率 100% ★★
  // ★ ★★★ ★ ⇒ ★ 「ID 找不到」= 用户主动删除 ★ ★（★ 可靠判据 ★）★★
  const todoIdsAll = new Set();
  for (const t of todoTasks) todoIdsAll.add(t.id);

  // ★ ★★★ 【★ 2026-11-09 晚 新增：★ 「用户在 Notion 删除了」的 To Do 任务清单 ★】★★★ ★
  // ★ ★★ 用途：★ Notion 页面没了 → ★ To Do 侧对应任务【也删掉】★★★ ★
  // ★ ★★ ★ 目的：★ 实现「删除」的双向同步 ★★★★
  // ★ ★★ ★ 没有它 → ★ Notion 删了 → ★ To Do 任务还在 → ★ 【被第四轮拉回】★★
  // ★ ★★ ★ ★ → ★ Notion 里又出现一个同名页面 → ★ 「删了又出来」★★★ ★
  const deletedInNotion = [];
  // ★ ★★★ 【★ 2026-11-09 晚 新增：★ 「待删」名单 ★】★★★ ★
  // ★ ★★ 用途：★ Notion 页面没了 ★ → ★ 先【拦下拉回】★★
  // ★ ★★ ★ 等 5 分钟确认后 ★ → ★ 才真正删 To Do 任务 ★★★★
  const pendingDeletedInNotion = [];

  // ★ ★★★ 【★ 2026-11-09 新增：★ 「用户在 To Do 删除了」的页面清单 ★】★★★ ★
  // ★ ★★ 用途：★ 第三轮检出 → ★ 交给主同步把 Notion 侧标成完成 ★★
  // ★ ★★ ★ 【绝不重建】★★（★ 这就是「删了又出来」的根治点 ★）
  const deletedInTodo = [];

  const byTitle = new Map();
  for (const t of todoTasks) {
    const k = C.norm(t.title);
    if (!byTitle.has(k)) byTitle.set(k, []);
    byTitle.get(k).push(t);
  }

  // ══════════════════════════════════════════════════════════════
  // ★ ★★★ 【★ 2026-11-13 新增：★ 删除判定【熔断闸门】★★】★★★ ★
  // ══════════════════════════════════════════════════════════════
  // ★ ★★ 根因（★ 实测取证 ★）：★★
  // ★   · C.confirmDeleted 用【基线的 u】（★ 最后一次成功配对时间 ★）★ 判断「连续多轮读不到」★★
  // ★   · Graph 故障期间【整轮 exit 1】⇒ ★ 基线【根本不写】★★ ⇒ ★ u 停在故障前 ★★
  // ★   · 2026-11-13 Graph 断了 11.5 小时 ⇒ ★ u 停在 11.5 小时前 ★★
  // ★   · ⇒ ★★ 恢复后【第一轮】，★ 任何被 Graph 漏返的任务 ★★
  // ★     ★ → now - u 远超 5 分钟 ⇒ ★ 5 分钟容忍期【完全失效】★★ ★
  // ★     ★ → 【立刻】被判「用户删除」★ → ★ Notion 页被归档 ⇒ ★★ 批量误删 ★★★ ★★
  // ★   · 注释里写的 miss（★ 首次发现读不到的时间 ★）★ 【代码从未实现】★★（★ 只存在于注释 ★）★★
  // ★
  // ★ ★★ 修法（★ 本闸门 ★）：★ 用【基线最新 u 距今多久】判断证据是否可信 ★★
  // ★   · ★ 正常：★ 每 1~2 分钟一轮 ⇒ ★ 最新 u 很新鲜 ⇒ ★ 闸门放行 ★★
  // ★   · ★ 长故障刚恢复：★ 最新 u 停在故障前 ⇒ ★ 【本轮禁止一切删除判定】★★ ★
  // ★   · ★ 本轮仍正常配对/同步（★ 会刷新 u ★）★ ⇒ ★ 下一轮闸门自动解除 ★★ ★
  // ★   · ★ ⇒ ★★ 【★ 只挡「删除」★ ★ 不挡「读/写/新建/配对」★★】★★（★ 同铁律：★ 保护按字段精确 ★）★★
  // ★
  // ★ ★★ 阈值：★ 30 分钟（★ 正常轮间隔 1~2 分钟 ⇒ ★ 30 分钟没成功 = 链路异常 ★）★★
  const BASELINE_FRESH_MS = 60 * 60 * 1000;
  let newestU = 0;
  for (const bk of Object.keys(baseline || {})) {
    // ★ ★★ 2026-11-14 修：★ 跳过 __ 闸门标记（★ 与 SyncCore 口径一致 ★）★★
    if (String(bk).indexOf("__") === 0) continue;
    const bu = (baseline[bk] && baseline[bk].u) || 0;
    if (bu > newestU) newestU = bu;
  }
  // ══════════════════════════════════════════════════════════════
  // ★ ★★★ 【★ 2026-11-13 第二道闸门：★ Graph 读数骤降 ★】★★★ ★
  // ══════════════════════════════════════════════════════════════
  // ★ ★★ 为什么需要第二道：★★ ★
  // ★   · 第一道（★ 基线 u 过期 ★）★ 只挡【长故障刚恢复】那一轮 ★★
  // ★   · 但【基线 u 是新鲜的】时，★ Graph 仍可能【单轮漏返一批任务】★★ ★
  // ★   · ★ 尤其【唯一标题】的任务：★ 今早的「同名 + 同日期」修复【保护不到】★★ ★
  // ★     ★ ⇒ ★ To Do 里一个同名都没有 ⇒ ★ allSameTitle = 0 ⇒ ★ 直接落到 confirmDeleted ★★ ★
  // ★   · ★ 实测：★ 「看《缠论概念梳理》视频」就是【唯一标题】★★（★ 用户报告短暂显示后消失 ★）★★
  // ★ ★★ 判据：★ 本轮 To Do 读到的【活跃任务数】相对基线活跃数【骤降】⇒ ★ 数据不全 ★★
  // ★   · ★ To Do 里活跃任务【本来就不多】（★ 810 条里绝大多数是已完成历史 ★）★★
  // ★   · ★ ⇒ ★ 用【活跃数】而不是【总数】★ ★ 才能看出漏返 ★★★ ★
  // ★   · ★ 骤降阈值 50%：★ 少于基线活跃数的一半 ⇒ ★ 判 Graph 漏返 ⇒ ★ 熔断 ★★ ★
  const activeTodoCount = todoTasks.filter((t) => t.status !== "completed").length;
  const activeBaseCount = Object.keys(baseline || {}).filter((bk) => {
    const bt = baseline[bk] && baseline[bk].t;
    return bt && (bt.status === "notStarted" || bt.status === "inProgress");
  }).length;
  const graphThinned = activeBaseCount >= 4 &&
                       activeTodoCount < Math.ceil(activeBaseCount * 0.5);
  if (graphThinned) {
    log("  ⛔ 【删除判定熔断②】★ Graph 读数骤降：★ 本轮活跃 " + activeTodoCount +
        " 条 vs 基线活跃 " + activeBaseCount + " 条 ★ ⇒ ★ 疑似 Graph 漏返 ★");
    log("     ⇒ ★ 本轮【禁止一切删除判定】★★（★ 保护唯一标题任务 ★）★★");
  }

  const graphDegraded = (!newestU || (Date.now() - newestU) > BASELINE_FRESH_MS) || graphThinned;
  // ★ ★★★ 【★ 2026-11-13：★ 把闸门【标记进基线对象】★★】★★★ ★
  // ★ ★★ 目的：★ confirmDeleted 内部已下沉了闸门 ★ ★ 会读 baseline.__degraded ★★
  // ★ ★★ ⇒ ★★ 【★ 归位轮那处调用也自动受保护 ★】★★（★ 不用在每处重复写闸门 ★）★★ ★
  // ★ ★★ 记忆铁律：★ 「判据能失败」+「保护按字段精确」★★ ⇒ ★ 集中一处 ★★ ★
  C.setGraphDegraded(baseline, graphDegraded, activeTodoCount, activeBaseCount);
  if (graphDegraded) {
    log("  ⛔ 【删除判定熔断】★ 基线最新 u 距今 " +
        (newestU ? Math.round((Date.now() - newestU) / 60000) + " 分钟" : "无记录") +
        " ⇒ ★ 同步链刚从长故障恢复 / 或基线读不出来 ★");
    log("     ⇒ ★ 本轮【禁止一切删除判定】★★（★ 但正常配对与同步照做 ★）★★");
    log("     ⇒ ★ 下一轮 u 刷新后自动解除 ★（★ 防恢复后第一轮批量误删 ★）★★");
  }

  // ★ ★★★ 【★ 2026-11-09 新增：★ Notion 侧的【标题+类别】索引 ★】★★★ ★
  // ★ ★ 用途：★ 第四轮拉回时判断「Notion 是不是已经有这条了」★★
  // ★ ★ ★ 必须用【全部】Notion 页面（含已完成），★ 否则会重复拉 ★★
  const notionTitleCat = new Set();
  for (const page of allNotionRows || notionRows) {
    const pr = page.properties || {};
    // ★ ★★★ 【★ 2026-11-09 修：★ 【不要】跳过「完成」状态的页面 ★】★★★ ★
    // ★ ★★ 根因：★ 注释写着「必须用全部 Notion 页面（含已完成）」★★
    // ★ ★★   ★ 但代码却 `if (st === "完成") continue;` ★ → ★ 已完成的页退出索引 ★
    // ★ ★★   → ★ 用户在 Notion 勾完成 ★ → ★ 第四轮拉回认为「没有同名页」★★
    // ★ ★★   → ★ 【又建一个】★ → ★ 表现为「点了完成，★ 后面又出来」★★★★ ★
    // ★ ★★ ⇒ ★ 已完成的同名页【必须】留在索引里，★ 才能拦住重复拉回 ★★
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

  // ══════════════════════════════════════════════════════════

  // ★ ★★★★ 【★ 2026-11-09 改：★ 【ID 配对】优先于【标题配对】★★★★ ★
  // ★ ★★ 原因（★ 实测踩出来的 ★）：★★
  // ★   ★ To Do 里可能有【两条同名】任务（★ 一条重复的 + ★ 一条普通的 ★）★★
  // ★   ★ 两条的 due 日期可能【完全相同】★★
  // ★   ★ ★ ★ 如果先按【标题+日期】配 → ★ 可能抢到【重复那条】★★
  // ★   ★ ★ ★ 而重复任务的 due 会【自己滚动】→ ★ Notion 日期被改成下一天 ★★
  // ★   ★ ★ ★ ★ → ★ 任务掉出「今日待办」→ ★ 下一轮又滚回来 → ★★ 时隐时现 ★★★★
  // ★   ★ ★ ★ ⇒ ★ 已有 ID 的页面【一律按 ID 配】，★ 绝不被标题抢走 ★★
  //
  // ★ ★★ 已完成的历史记录让位给今天的（★ 历史档案不占 To Do 的任务 ★）★★
  for (const page of notionRows) {
    const n = readNotionTask(page);
    if (!n.todoId) continue;
    if (pairs.some((p) => p.notion.pageId === n.pageId)) continue;
    let t = byTodoId.get(n.todoId);
    if (!t) {
      // ★ ★★★★ 【★ 2026-11-09 晚 新增：★ ID 找不到 → ★ 退回【同名·最近修改的】★★★★ ★
      // ★ ★★ 原因：★ To Do 侧可能有【同名多条】（★ 重复任务的系列+实例 ★）★★
      // ★ ★★ ★ 而 Graph 的重复任务【实例 ID 每次读都变】★★
      // ★ ★★ ★ → ★ Notion 存的旧 ID 会【突然找不到】★★
      // ★ ★★ ★ → ★ 如果直接放弃配对，★ 用户在 To Do 侧的操作【就传不过去】★★★ ★
      // ★ ★★ ★ ⇒ ★ 退回按【同标题】配，★ 取【最近修改】的那条 ★★
      const sameLive = (byTitle.get(C.norm(n.title)) || []).filter(
        (x) => x.status !== "completed" && !usedTodo.has(x.id)
      );
      if (sameLive.length) {
        sameLive.sort((a, b) =>
          String(b.lastModifiedDateTime || "").localeCompare(
            String(a.lastModifiedDateTime || "")
          )
        );
        t = sameLive[0];
        // ★ 记一笔：★ 这个 ID 变了，★ 归位轮会把它改回去 ★
        stat.idRetargeted.push({
          title: n.title,
          action: "ID 失效 → 改跟「同名·最近修改」的那条",
        });
      } else {
        continue;
      }
    }
    if (usedTodo.has(t.id)) continue;   // ★ 已被别的 Notion 页面占了 ★
    // ★ ★★★★ 【★ 2026-11-09 晚 修：★ 【不要】跳过「完成」的页面 ★★★★ ★
    // ★ ★★ 根因：★ 这行 `if (n.status === "完成") continue;` ★★
    // ★ ★★ ★ → ★ 用户在 Notion 勾选完成 ★ → ★ 页面状态变「完成」★★
    // ★ ★★ ★ → ★ ★★ 被这行跳过配对 ★★ → ★ 永远不会同步到 To Do ★★★★
    // ★ ★★ ★ → ★ 表现为「Notion 侧勾选完成，★ To Do 侧没反应」★★★★ ★
    // ★ ★★ ★★ 正确逻辑：★ 已完成的页面【要参与配对】★★
    // ★ ★★ ★★ ★ 这样才能把「完成」这个状态变更【传过去】★★
    // ★ ★★ ★★ ★ 名额问题由下一行的 usedTodo 判断管（★ 谁先占上算谁的 ★）★★
    pairs.push({ notion: n, todo: t, page, matchedBy: "id" });
    usedTodo.add(t.id);
  }

  // ★ 第一轮：★ 按【标题 + 日期】配（★ 解决同名不同日期 ★）★★
  // ★ ★ ★★★ 【★ 2026-11-09：★ 只处理【没有 ToDo ID】的页面 ★】★★★ ★
  // ★ ★ ★ ★ 已有 ID 的在上面按 ID 配好了，★ 这里绝不再碰 ★
  const ordered = notionRows.slice().sort((a, b) => {
    const ia = C.readNotionProp(a.properties || {}, "ToDo ID") ? 1 : 0;
    const ib = C.readNotionProp(b.properties || {}, "ToDo ID") ? 1 : 0;
    return ia - ib;   // ★ 有 ID 的排后面 ★
  });

  for (const page of ordered) {
    const n = readNotionTask(page);
    if (pairs.some((p) => p.notion.pageId === n.pageId)) continue;
    // ★ ★★★★ 【★ 2026-11-09：★ 已有 ToDo ID 的页面【跳过】★★★★ ★
    // ★ ★★ 原因：★ 它已经在上面按 ID 精确配对了，★ 这里再按标题配会抢走 ★★
    if (n.todoId) continue;

    const cands = byTitle.get(C.norm(n.title)) || [];
    let free = cands.filter((t) => !usedTodo.has(t.id));
    if (!free.length) continue;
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


  // ★ 第二轮：★ 没 ID 的，★ 按标题找（★ 唯一可能出错的点 ★）★★
  // ★ ★★★ 【★ 2026-11-09：★ 已并入新的第一轮（标题+日期）★★】★★
  // ★ ★★★ 【★ 2026-11-08 修：★ 同名任务要按【日期】再筛一次 ★★★】★★
  // ★ ★★ 保留说明：★ 配对优先按【标题+日期】★★
  // ★ ★★ 【★ 2026-11-09 修：★ 候选必须【排除已完成的】★★★】★★
  // ★ ★★ 候选只取【未完成】的（★ completed 的排除掉 ★）★★

  // ═══ ★★★ 【★ 2026-11-09 晚 新增：★ 第五轮 ★】★★★ ★
  // ★ ★★★ 【★ Notion 侧删除 → To Do 侧也删 ★】★★★ ★
  // ★ ★★
  // ★ ★★ 原理：★ 基线里记了每条配对的 Notion 页面 ID（★ pid ★）★★★ ★
  // ★ ★★ ★ 这一轮把 Notion 全部页面 ID 收集起来 → ★ 基线里的 pid 都不在 → ★ 页面没了 ★★★★
  // ★ ★★
  // ★ ★★ 【★ 为什么必须做这一步 ★】★★★ ★
  // ★ ★★   ① 不做 → ★ Notion 删了 ★ To Do 任务【还在】→ ★ 用户看到「删了没反应」★★
  // ★ ★★   ② 不做 → ★ 那个 To Do 任务会被【第四轮拉回】→ ★ Notion 里又冒出来 ★★★★
  // ★ ★★      ★ → ★ 「删了又出来」★（★ 用户 2026-11-09 亲测报过 ★）★★
  // ★ ★★
  // ★ ★★ 【★ 防误伤：★ 多重确认 ★】★★★ ★
  // ★ ★★   ① 基线里有这条（★ 且有 pid ★）★★
  // ★ ★★   ② To Do 侧这个 ID【还在】（★ 不然两边都删了，★ 无需处理 ★）★★
  // ★ ★★   ③ 【连续 5 分钟】页��都不在（★ 用基线 u 判断 ★）★★
  // ★ ★★   ④ 同名页面在 Notion【也不存在】（★ 防止【改名/移动】被误判成删除 ★）★★
  {
    const livePageIds = new Set();
    for (const p of allNotionRows || notionRows) livePageIds.add(p.id);
    const gone = [];
    for (const key of Object.keys(baseline || {})) {
      const b = baseline[key];
      if (!b || !b.pid) continue;
      if (livePageIds.has(b.pid)) continue;        // ★ 页面还在 → ★ 不是删除 ★
      if (!todoIdsAll.has(key)) continue;          // ★ To Do 侧也没了 → ★ 无需处理 ★
      gone.push({ key: key, title: (b.n && b.n.title) || "" });
    }
    for (const g of gone) {
      // ★ ★★★ 【★ 2026-11-13 熔断 ★】★★ ★
      // ★ ★ 基线证据不可信（★ 长故障刚恢复 ★）⇒ ★ 【绝不】删 To Do 侧任何任务 ★★ ★
      if (graphDegraded) {
        log("    → ⛔ 熔断拦下：★ 本轮不删 To Do 任务：" + g.title);
        continue;
      }
      // ★ ④ 同名页面在 Notion 还有吗？★ 有 → ★ 可能是【改名/移动】★★
      const sameTitleLive = (notionRows || []).filter(
        (p) => C.norm(C.readNotionProp(p.properties || {}, "任务") || "") ===
               C.norm(g.title)
      );
      if (sameTitleLive.length) continue;
      // ★ ★★★★ 【★ 2026-11-09 晚 修：★ 先【拦下拉回】，★ 再等确认 ★】★★★★ ★
      // ★ ★★★★ ★ 这是「删了又出来」的最后一道闸 ★★★★ ★
      // ★ ★★ Notion 页面没了 ★ → ★ 这个 To Do 任务【绝不能被拉回新建】★★
      // ★ ★★ ★ ★ 不然：★ 拉回 → ★ 新页面 → ★ 新 pid → ★ 判据失效 → ★ 永远删不掉 ★★★★
      // ★ ★★ ★ ★ → ★ 用户看到的：★「删了又出来」★★★★ ★
      // ★ ★★
      // ★ ★★ ⇒ ★ 立即加入【待删名单】（★ 用于阻止拉回 ★）★★
      // ★ ★★ ★ 但【真正删除】仍要等 5 分钟确认（★ 防 Notion 漏返 ★）★★
      pendingDeletedInNotion.push(g);
      // ★ ★★★ 【★ 2026-11-13 ★】：★ 先记「本轮首次读不到」★ ★ 再判连续时长 ★★ ★
      // ★ ★★ 不 mark ⇒ ★ confirmDeleted 永远 false ⇒ ★ 删除同步彻底失效 ★★★ ★★
      C.markMissing(baseline, g.key, Date.now());
      // ★ ③ 连续多轮确认 → ★ 才真正执行删除 ★
      if (!C.confirmDeleted(baseline, g.key, Date.now())) continue;
      deletedInNotion.push(g);
    }
  }

  // ★ 第三轮：★ Notion 有、To Do 没有 → 【判断是【新建】还是【用户在 To Do 删了】】★★
  // ★ ★★★ 【★ 2026-11-09 修：★ 加【删除】判据，★ 根治「删了又出来」★★★ ★
  // ★ ★★ 根因（★ 用户实测 + 与昨天稳定版的 diff ★）：★★
  // ★   ★ 昨天（21fb6a50）★ 没有 relocateAll ★ → ★ Notion 有、To Do 没有 ★
  // ★   ★      → ★ 主同步直接 createTask ★ → ★ 不会复活 ★
  // ★   ★ 今天我加了 relocateAll（列表归位轮）★ → ★ 新建责任搬到了那一轮 ★
  // ★   ★ ★ 而 relocateAll【没有删除概念】★ → ★ 用户删了 To Do 的任务 ★
  // ★   ★ ★ → ★ 它发现「To Do 里没这条」★ → ★ 当成【该新建】★ → ★ 重建 ★★★★
  // ★   ★ ★ ⇒ ★ 表现为「我在 To Do 删了，★ 它马上又出来」★★★★ ★
  // ★
  // ★ ★★ 判据（★ 已实测验证 ★）：★★
  // ★   ★ 【页面有 ToDo ID】+ ★ To Do 全库按 ID 找不到 ★
  // ★   ★   → ★ 100% 是【用户主动删除了】★ → ★ 绝不重建 ★★
  // ★   ★ 【页面无 ToDo ID】★
  // ★   ★   → ★ 从没配对过 ★ → ★ 是【Notion 侧新建的】★ → ★ 该推到 To Do ★★
  for (const page of notionRows) {
    const n = readNotionTask(page);
    if (pairs.some((p) => p.notion.pageId === n.pageId)) continue;
    // ★ ★ 已完成 → ★ 跳过（★ 历史记录不该在 To Do 里复活 ★）★★
    if (n.status === "完成") continue;

    // ★ ★★★ 【★ 2026-11-09 修：★ 【删除】判据 ★】★★★ ★
    // ★ ★★ 页面有 ToDo ID ★ 但 To Do 全库按 ID 找不到 ★
    // ★ ★★ ⇒ ★ 用户在 To Do 把它删了 ★ ⇒ ★ 【绝不重建】★★
    // ★ ★★ ★ 而且要把 Notion 侧也标成完成 ★ ★ ★（★ 不然它会一直显示成待办 ★）
    // ★ ★★★ ★ 实测：★ Notion 侧 21 个活跃页面 ★ ID 命中率 100% ★★
    // ★ ★★★ ★ ⇒ ★ 「ID 找不到」是可靠判据 ★ ★（★ 不会误伤正常任务 ★）★★
    // ★ ★★★ 【★ 2026-11-09 晚 修：★ 【删除】判据必须【三重确认】★★★ ★
    // ★ ★★ 上一版只有【ID 找不到】一个条件，★ 结果误伤了「冥想」★★
    // ★ ★★ ★ 原因：★ Graph 的列表 API【会偶发返回不全】★★
    // ★ ★★ ★   （★ 实测：重复任务会整条从列表里消失 ★）★★
    // ★ ★★ ★   → ★ 某一轮读不到 → ★ 误判成「用户删除了」★ → ★ 把正常的任务标成完成 ★★★★
    // ★ ★★
    // ★ ★★ 现在的三重确认（★ 三个都满足才判删除 ★）：★★
    // ★   ① Notion 页面【有 ToDo ID】+ ★ To Do 全库按 ID 找不到 ★
    // ★   ② 同标题在 To Do 全库【也没有活跃任务】（★ 防 Graph 漏返 ★ + 防改名 ★）★★
    // ★   ③ 【基线里确实有这条】（★ 从没配对过的页面不该被判删除 ★）★★
    // ★ ★★ ★⇒ ★ 任一条件不满足 → ★ 一律当作【正常任务】★ → ★ 绝不误伤 ★★★★
    if (n.todoId && !todoIdsAll.has(n.todoId)) {
      // ★ ★★★ 【★ 2026-11-13 熔断 ★】★★ ★
      // ★ ★ 这是 2026-11-13「iPhone 16 / Pura80 被误归档」的【同一条路径】★★ ★
      // ★ ★ 基线证据不可信 ⇒ ★ 【绝不】归档 Notion 页 ★★ ⇒ ★ 任务不会从待办清单消失 ★★ ★
      if (graphDegraded) {
        log("    → ⛔ 熔断拦下：★ 本轮不归档 Notion 页：" + n.title);
        continue;
      }
      // ★ ★★ 【★ 2026-11-10 诊断保留 ★】★★ ★
      // ★ 作用：★ 删除判据卡住时，★ 一眼看出卡在哪一步 ★★★★
      log("  → ◇ 候选（★ Notion 有 ID ★ To Do 找不到 ★）：" + n.title);
      // ★ ② 同标题还有活跃任务吗？★ 有 → ★ 不是删除 ★★
      // ★ ★★★ 【★ 2026-11-13 修：★ 【同名】改成【同名 + 同日期】★★】★★★ ★
      // ★ ★★ 根因（★ 实测踩到 ★）：★★
      // ★ ★★   · Notion 的提醒列表【每天自动生成一条同名任务】（★ iPhone 16 / Pura80 / 冥想… ★）★★
      // ★ ★★   · 于是 To Do 里【同名有多条】，★ 但【只有当天那条是活跃的】★★
      // ★ ★★     ★ 其余同名的【全是 completed】（★ 昨天/前天的都做完了 ★）★★
      // ★ ★★   · 旧判据：★ 同名【且 status !== completed】★ ⇒ ★ ★ 昨天那条已完成的不算数 ★★
      // ★ ★★     ★ ⇒ ★ 只剩今天那条 ⇒ ★ ★ 一旦今天这条被 Graph 漏返 ⇒ ★ 拦不住 ⇒ ★ 误判删除 ★★★ ★★
      // ★ ★★   · ⇒ ★★ Notion 侧被归档（★ 任务在两边同时消失 ★）★★ ★★
      // ★ ★★ 修法：★ ★ 必须是【同名 + 同到期日】★ ★ 才是「另一条同名任务」★★
      // ★ ★★   · ★ 这样昨天那条【日期不同】⇒ ★ 【不再遮住】今天这条 ★★★ ★★
      // ★ ★★   · ★ 而【真正的同名同日期】（★ 重复条目 ★）★ 依然能拦住 ⇒ ★ 不削弱原保护 ★★★ ★★
      const candDue = n.due || "";
      // ★ ★★★ 【★ 2026-11-13 修 ★ ★ ★】★★★ ★
      // ★ ★★ 【★ 关键修正 ★ ★】★★：★ 要看【全部同名任务】★ ★ ★ 【不是只看活跃的】★★ ★★
      // ★ ★★ ★★ 我第一版写成「同名 + status !== completed」⇒ ★★ 结果漏掉了【最危险的那种】★★ ★★
      // ★ ★★ ★★ 【★ 昨天/前天的同名【全是 completed】★★ ⇒ ★★ 过滤后【长度 = 0】★★
      // ★ ★★ ★★ ⇒ ★★ 分支根本不进 ⇒ ★★ 照样误判删除 ★★★ ⇒ ★★ 验收脚本当场抓到 ★★★ ★★
      // ★ ★★ ★★ ⇒ ★★ 【★ 必须看【全部同名】（★ 含 completed ★）★★ ★★ ★★
      const allSameTitle = byTitle.get(C.norm(n.title)) || [];
      const sameTitleLive = allSameTitle.filter((t) => t.status !== "completed");
      // ★ ★★ 【同日期】的同名任务（★ 日期为空时【只有两边都为空】才算同日期 ★）★★
      const sameDueAll = allSameTitle.filter((t) =>
        (C.normDate(t.dueDateTime || "") || "") === (C.normDate(candDue) || "")
      );
      if (allSameTitle.length) {
        // ★ ★★ 有同名任务（★ 不管它完成没完成 ★）★★
        if (sameDueAll.length) {
          log("    → 拦下：★ To Do 里有【同名 + 同日期】的任务 " + sameDueAll.length + " 条 ★");
          // ★ 同名同日期还在 ★ → ★ 可能是【改名】或【Graph 漏返】★ → ★ 【绝不判删除】★★
          continue;
        }
        // ══════════════════════════════════════════════════════════
        // ★ ★★★ 【★ 2026-11-13 晚 重写 ★】：★ 解决「同名不同日期必然重复生成」★★★ ★
        // ══════════════════════════════════════════════════════════
        // ★ ★★ 用户定案：★ 「因日期不同而重复生成任务是【必然情况】」★★ ★
        // ★ ★★ 早上一刀切「同名不同日期 ⇒ 一律不判删除」的毛病：★★
        // ★   ★ ⇒ ★★ 真删除【永远同步不过来】★★（★ 漏删 ★）★★ ⇒ ★ 影响正常使用 ★★
        // ★ ★★ 历史定案（★ 2026-11-09-todo-notion-2.md:55 ★）：★★
        // ★   ★★ 「同标题 + 同一天 → 真重复 → 删；★ 同标题不同天 → 历史 → 保留」★★ ★★
        // ★ ★★ 本修法（★ 精确按日期配对，★ 不搞一刀切 ★）：★★
        // ★   ① 同名 + 同日期还在 ⇒ ★ 上面【已拦下】★★（★ 防 Graph 漏返 / 防改名 ★）★★
        // ★   ② 同名 + 不同日期 ⇒ ★★ 昨天的条目【不遮住】今天的 ★★
        // ★      ★ ⇒ ★ 【继续往下走】★ ★ 交给 ③④（★ 基线 + 连续 5 分钟 miss ★）★ 精确裁决 ★★
        // ★      ★ ⇒ ★★ 真删除【照样同步】，★ 误伤【被 miss 挡住】★★ ★★
        // ★   ③ 唯一标题（★ 一个同名都没有 ★）⇒ ★ 走下面的闸门② + miss ★★
        // ★ ★★ 关键：★ 闸门②（★ Graph 读数骤降 ★）★ 与 miss（★ 连续多轮 ★）★ 是双保险 ★★
        // ★ ★★   ★ ⇒ ★★ 既解决必然重复，★ 又不影响正常使用 ★★★ ★★
        log("    → ★ 同名但【日期不同】（★ 每日自动生成 ★）⇒ ★ 不按同名拦下，" +
            "交给「基线 + 连续确认」精确裁决 ★");
      }
      // ★ ★★ 【★ 到这里 = To Do 里【一个同名都没有】★★ ⇒ ★ 才可能真被删了 ★★
      // ★ ★★   ★ ★ 但仍要过 ③④ 两关（基线 + 连续多轮）★★ ★★
      if (sameTitleLive.length) {
        log("    → 拦下：★ To Do 里有同名活跃任务 " + sameTitleLive.length + " 条 ★");
        continue;
      }
      // ★ ③ 基线里有这条吗？★ 没有 → ★ 从没配对过 → ★ 不是删除 ★★
      const baseEntry = baseline ? C.getBaseline(baseline, n.todoId) : null;
      if (!baseEntry) {
        log("    → 拦下：★ 基线里没有这条（★ 从没配对过 ★）★");
        // ★ ★★ 基线里没有 ★★ → ★ 从没成功同步过 ★★ → ★ 【保守：不当成删除】★★
        continue;
      }
      // ★ ★★★★ ④ 【连续多轮】确认（★ 根治 Graph 偶发漏返 ★）★★★★ ★
      // ★ ★★★ 【★ 2026-11-13 重写 ★】：★ 用【真正的 miss】★ ★ 不再用 u 代理 ★★ ★
      // ★ ★★ 第一次发现读不到 → ★ markMissing 记时间，★ 【不动作】★★ ★
      // ★ ★★ 连续 5 分钟以上还读不到 → ★ 才判真删除 ★★
      C.markMissing(baseline, n.todoId, Date.now());
      if (!C.confirmDeleted(baseline, n.todoId, Date.now())) {
        const e0 = C.getBaseline(baseline, n.todoId);
        log("  → ★ 疑似删除但未满 5 分钟：" + n.title +
          "（★ 已读不到 " + Math.round((Date.now() - ((e0 && e0.miss) || 0)) / 1000) + " 秒 ★）");
        continue;
      }
      // ★ ★★ 四重确认通过 → ★ 确实是用户删除了 ★★
      log("  → ★ 判为【To Do 已删除】：" + n.title);
      deletedInTodo.push({ page, n, title: n.title });
      continue;
    }

    // ★ ★★★ 【★ 2026-11-09 新增：★ 无 ID 且无日期 → ★ 不新建到 To Do ★】★★★ ★
    // ★ ★★ 原因：★ Notion 里会有大量【随手建的空页面】★★
    // ★ ★★       ★ 它们没有 ToDo ID，★ 也没有日期 ★
    // ★ ★★ ★ 如果无条件新建 → ★ To Do 里会冒出一堆莫名其妙的空任务 ★★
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
    // ★ ★★★ 【★ 2026-11-09 晚 新增：★ 「Notion 侧已删除」的 To Do 任务 ★】★★★ ★
    // ★ ★★ 这些任务【绝不能被拉回 Notion】→ ★ 否则「删了又出来」★★★ ★
    const deletedInNotionIds = new Set(
      (pendingDeletedInNotion || deletedInNotion || []).map((x) => x.key)
    );
    for (const t of todoTasks) {
      if (usedTodo.has(t.id)) continue;
      if (deletedInNotionIds.has(t.id)) {
        stat.skipped.push({
          title: t.title,
          action: "Notion 侧已删除 → ★ 不拉回（★ 防止删了又出来 ★）",
        });
        continue;
      }
      // ★ 必须是【活跃】的 ★ → ★ 已完成的历史不拉 ★
      if (t.status === "completed") continue;
      // ★ ★★★ 【★ 2026-11-09 修：★ 默认列表也拉【有日期/提醒】的活跃任务 ★】★★★ ★
      // ★ ★★ 原因：★ 用户在 To Do 默认列表【新建的任务】★ ★
      // ★ ★★       ★ 之前完全不拉 → ★ Notion 里看不到 → ★ "提醒同步不过来" ★★
      // ★ ★★ ★ 判据：★ 有到期日 或 有提醒 ★（★ 纯历史任务大多没这些 ★）★★
      if (t._list && t._list === mainName) {
        const hasDue = !!t.dueDateTime;
        const hasRem = !!t.reminderDateTime;
        if (!hasDue && !hasRem) continue;
      }
      // ★ ★★★★ 【★ 2026-11-09 修：★ 重复任务【绝不拉回新建】★★★★ ★
      // ★ ★★ 原因（★ 用户实测 + 根因分析 ★）：★★
      // ★   ★ Graph 的重复任务【每完成一轮就生成新实例】，★ 而且【实例 ID 每次都变】★★
      // ★   ★ ★★ 实测：★ 4ACccwUW0AAAA= → cwUW0AAAA= → CccwUW0AAAA= ★★★★
      // ★   ★ ★★ 于是：★ Notion 侧按 ID 永远配不上 → ★ 判定「To Do 有、Notion 没有」★★
      // ★   ★ ★★ → ★ 每滚一次就【新建一个 Notion 页面】★★
      // ★   ★ ★★ → ★ 用户看到的现象：★「点了完成，★ 后面又出来」★★
      // ★   ★ ★★ → ★ Notion 里堆出一堆同名页面（★ 实测「关注金十」7 个 ★）★★
      // ★   ★ ★★ ★★ ⇒ ★ 重复任务【不拉回新建】，★ 由归位逻辑按标题复用已有页面 ★★★★
      if (isRecurring(t)) continue;

      // ★ ★★★ 【★ 2026-11-09 修：★ Notion 已有【同名+同类】页面时不拉 ★】★★★ ★
      // ★ ★★ 原因：★ Notion 页面被归档后，★ 它的 To Do 任务就成了「孤儿」★★
      // ★ ★★       ★ 但 Notion 那边【其实还有一条活跃页面】管着同一个任务 ★★
      // ★ ★★       ★ 不检查就会重复拉 → ★ Notion 里堆出一堆同名页面 ★★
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
  return {
    pairs: pairs,
    deletedInTodo: deletedInTodo,
    deletedInNotion: deletedInNotion,
    // ★ ★★ 【★ 2026-11-13 ★】：★ 让主同步知道本轮删除判定被熔断 ★★
    graphDegraded: graphDegraded,
    pendingDeletedInNotion: pendingDeletedInNotion,
  };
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

  // ★ ★★★ 到期日 + 提醒时刻 ★★★ ★
  // ★ Graph 的 dueDateTime 是【UTC 挂钟】，★ 存的是「北京时间午夜」★★
  // ★   写 2026-11-21（北京时间）→ ★ Graph 存 UTC 2026-11-20T16:00 ★
  // ★ ⇒ ★ 读回来加 8 小时才是北京日期 ★★
  // ★ ★★★ 【★ 2026-11-09 按用户最终澄清定稿 ★】★★★ ★
  // ★ ★★ To Do 的那个时刻【同时套进两处】★★
  // ★ ★★   ① 「日期」     = 到期日 + 时刻（★ = Notion 原生的任务时间 ★）★★
  // ★ ★★   ② 「提醒时间」 = 同一时刻（★ = Notion 原生的提醒 ★）★★
  // ★ ★★ ★ 两处都是 Notion 本来就有的属性，★ 不新增任何列 ★★★★
  // ★ ★★
  // ★ ★★ 【★ 为什么「日期」必须带时刻 ★】★★
  // ★   ★ 「今日待办」的筛选是 date_is_relative_to + surrounding day ★
  // ★   ★ ★ 纯日期值 → ★ 客户端按「当天 00:00」定位 ★★
  // ★   ★ ★ 带时刻的值 → ★ 客户端按【真实时刻】定位 ★★
  // ★   ★ ★ ★ ★ 判定基准不同 → ★ 纯日期的【客户端界面筛不出来】★★
  // ★   ★ ★ ★ 服务端 query 能查到，★ 界面看不到 → ★★ 极难察觉 ★★
  // ★   ★ ★ ★ ⇒ ★ 日期一律带时刻（★ 没提醒才写纯日期 ★）★★
  const bjDay = t.dueDateTime ? C.graphDueToBjDay(t.dueDateTime.dateTime) : "";
  const bjReminder = t.reminderDateTime
    ? C.graphReminderToBjMoment(t.reminderDateTime.dateTime)
    : "";

  if (bjDay) {
    const val = C.notionDateWithMoment(bjDay, bjReminder);
    if (val) props[m.due.notion] = { date: { start: val } };
  }

  // ★ ★★★★ 【★ 2026-11-10 修：★ 不再单独写「提醒时间」属性 ★】★★★★ ★
  // ★ ★★★★ ★ 完全原生（★ 用户 2026-11-10 定案 ★）：★★★★ ★
  // ★ ★★★★ ★   Notion 的【「日期」属性本来就带时刻选择器】★★★★ ★
  // ★ ★★★★ ★   ★ → ★ 到期日 + 几点提醒 = ★ 一个属性 ★★★★ ★
  // ★ ★★★★ ★   ★ → ★ 不需要额外的列 ★★（★ 闹钟铃铛也挂在这个属性上 ★）★★
  // ★ ★★★★ ★ 提醒时刻已经写进上面的「日期」了（★ notionDateWithMoment ★）★★
  // ★ ★★★★ ★ ⇒ ★ 这里【什么都不用写】★★★★ ★

  props["ToDo ID"] = {
    rich_text: [{ text: { content: t.id } }],
  };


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

  // ★★★★ 【★ 2026-11-09 晚 修：★ 已完成的任务【只同步 status】，★ 其他字段不写 ★★★★ ★
  // ★ ★★ 原因（★ 实测踩出来的 ★）：★★
  // ★   ★ 已完成的任务在 To Do 侧【仍保留 reminderDateTime 字段】★★
  // ★   ★ ★ 但 Graph 不再更新它的 lastModifiedDateTime ★
  // ★   ★ ★ → ★ 合并逻辑每轮都判「改了」→ ★ 反复推送 ★★
  // ★   ★ ★ ★ 而且推的是【已过期的时间点】，★ 毫无意义 ★★
  // ★ ★★ ⇒ ★ 完成态的任务【只读不写】★★
  //
  // ★ ★★★★ 【★ 关键修正 ★】★★★★ ★
  // ★ ★★ 原来：★ 【整个 return】★ → ★ 连 status 也不传 ★★★★
  // ★ ★★ ★ → ★ 用户在 To Do 勾选完成 ★ → ★ Notion 侧【永远不变】★★★ ★
  // ★ ★★ ★ → ★ 表现为「从 To Do 侧勾选，★ Notion 侧没反应」★★★★ ★
  // ★ ★★ ★★ 现在：★ 只挡【除 status 外的字段】★★
  // ★ ★★ ★★ ★ status 必须传过去 ★ ★ ★（★ 它就是「完成」这个信息本身 ★）★★
  // ★ ★★★★ 【★ 2026-11-09 晚 修：★ 「已完成」只【按字段】保护，★ 不再整块 return ★★★★ ★
  // ★ ★★ 【★ 这是「取消勾选同步不了」的根因 ★】★★★ ★
  // ★ ★★
  // ★ ★★ 原来的写法（★ 整块 return ★）有三个致命问题：★★
  // ★ ★★   ① To Do 侧一旦 completed → ★ 后面【所有字段】都不再参与合并 ★★★★
  // ★ ★★      ★ → ★ 用户在 Notion【取消勾选】（完成→未开始）★ → ★ Notion 侧改了 ★★
  // ★ ★★      ★ → ★ 但代码【根本不读】Notion 的新状态 ★★ → ★ 直接把「完成」写回去 ★★★★
  // ★ ★★      ★ → ★ 表现为「取消勾选永远不生效」★★★★ ★
  // ★ ★★   ② 标题/日期/优先级/提醒【全部被挡掉】→ ★ 「编辑修改」同步不了 ★★★★
  // ★ ★★   ③ 基线里的 title/due/reminder 【不更新】→ ★ 基线与实际脱节 ★★★★
  // ★ ★★
  // ★ ★★ 正确做法（★ 同源教训：★ 保护要按字段精确 ★★）：★★
  // ★ ★★   · 状态【始终】参与合并 → ★ 勾选和取消勾选【双向都能传】★★
  // ★ ★★   · 只有【提醒/日期】对已完成任务【只读不写】→ ★ 防 Graph 抖动 ★★★★
  // ★ ★★   · 标题/优先级【照常同步】→ ★ 编辑能过去 ★★★★
  const todoDone = !!(t && t.status === "completed");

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
      // ★ ★★★★ 【★ 2026-11-09：★ 提醒字段【必须排在 due 前面】★★★★ ★
      // ★ ★★ 原因：★ 拉回时「日期」要带上提醒时刻（★ Notion 原生任务时间 ★）★★
      // ★ ★★ ★ 而 due 分支要用【合并后的提醒时刻】→ ★ 得先算出来 ★★
      // ★ ★★ ★ ⇒ ★ 把 reminder 挪到 due 前面 ★★
      // ★ ★★★★ 提醒时刻（★ 纳入三方合并 ★）★★★ ★
      // ★ ★ 为什么单独列一个字段：★★
      // ★   提醒【必须按【时刻】比】，★ 不能按天比（★ 15:00 和 16:00 是不同的提醒 ★）★★
      // ★   ★ 而且它要进基线，★ 否则每次同步都重判「要改」★★
      name: "reminder",
      // ★ ★ Notion 侧：★ 读「提醒时间」属性（★ 提醒的独立属性 ★）★★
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
    {
      name: "due",
      // ★ ★ Notion 侧：★ 按偏移解析，★ 取北京日期 ★★★
      // ★ ★ 现在 Notion 侧可能带时刻（★ 有提醒就带 ★），★ 要正确解析成北京日期 ★★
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
  ];
  const pushPatch = {};
  const pullProps = {};

  // ★ ★★★★ 【★ 2026-11-09：★ 合并循环拆成【两阶段】★★★★ ★
  // ★ ★★ 原因：★ 拉回「日期」时，★ 要带上【合并后的提醒时刻】★★
  // ★ ★★ ★ 而提醒字段在 due 之后处理（★ 或者之前）★★
  // ★ ★★ ★ ★ ⇒ ★ 必须先算完全部字段的合并结果，★ 再统一执行写入 ★★★★
  //
  // ★ 阶段一：★ 算出每个字段的合并结果 ★
  const merged = [];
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
    merged.push({ f, m });
  }

  // ★ ★★ 【★ 2026-11-10 新增：★ 「提醒时刻变了」的标记 ★】★★ ★
  // ★ ★★ 用途：★ 提醒时刻【也写在「日期」里】★ → ★ 提醒变了要重算「日期」★★
  // ★ ★★ ★ 这是「To Do 改提醒 → Notion 收不到」的根治点 ★★★★
  // ★ ★★ ★ 必须在【执行循环之前】算好 ★★ → ★ 否则 due 分支读不到 ★★★★
  let reminderChanged = false;
  for (const { f, m } of merged) {
    if (f.name !== "reminder") continue;
    // ★ ★★ Notion 侧当前时刻（★ 从「日期」读 ★）★★
    const nRemNow = f.nVal ? String(f.nVal) : "";
    const tRemNow = f.tVal ? String(f.tVal) : "";
    // ★ ★★ 合并结果和 Notion 当前值不同 → ★ 说明提醒要变 ★★
    if (!C.sameMoment(nRemNow, m.value, false, false)) {
      reminderChanged = true;
    }
    // ★ ★★ 另一头变了（★ To Do 侧改了 ★）★ 也要重算 ★★
    if (!C.sameMoment(nRemNow, tRemNow, false, false)) {
      reminderChanged = true;
    }
  }

  // ★ 阶段二：★ 统一执行写入 ★
  for (const { f, m } of merged) {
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
    // ★ ★★★ 【★ 2026-11-09 晚 修：★ 已完成任务的【提醒/日期】不写 ★】★★★ ★
    // ★ ★★ 原因（★ 实测 ★）：★★
    // ★   ★ 已完成任务在 To Do 侧【仍保留 reminderDateTime】，★ 但 Graph 不再更新它 ★★
    // ★   ★ ★ → ★ 每轮都判「改了」→ ★ 反复推送【已过期的时间点】★★
    // ★ ★★ ⇒ ★ 只挡【提醒/日期】这两个字段 ★★（★ 状态/标题/优先级照常 ★★）★★
    // ★ ★★★ ★ 挡【状态】就会导致「取消勾选」被写回去 ★★★★
    const skipPush =
      todoDone && (f.name === "reminder" || f.name === "due");
    if (skipPush) {
      stat.skipped.push({
        title: pair.notion ? pair.notion.title : "",
        action: "已完成任务：★ 不推送「" + f.name + "」（★ 防 Graph 抖动 ★）",
      });
    }
    if (m.action === "push" && needPush && !skipPush) {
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
        // ★ ★★★★ 【★ 2026-11-10 修：★ 有提醒时用【合并结果】★】★★★★ ★
        // ★ ★★★★ ★ 原来：★ To Do 侧有提醒 → ★ 就按【To Do 原值】推 ★★★★ ★
        // ★ ★★★★ ★ → ★ Notion 改了时刻 ★ → ★ 合并结果是新时刻 ★★★★
        // ★ ★★★★ ★ → ★ 但推过去的却是【To Do 的旧值】★ → ★ Notion 的修改传不过去 ★★★★
        // ★ ★★★★ ★ → ★ 「在 Notion 侧设提醒」这个核心诉求就废了 ★★★★ ★
        // ★ ★★
        // ★ ★★ 正确做法：★ 用合并结果 m.value（★ 双方一致后的值 ★）★★
        // ★ ★★ ★ 但【只在 To Do 确实没有提醒】时才用它（★ 避免凭空加提醒 ★）★★
        if (t && t.reminderDateTime) {
          // ★ ★★ To Do 侧有提醒 → ★ 用【合并后的时刻】推 ★★
          // ★ ★★ （★ 合并结果与两边当前值都不同 → ★ 说明有一边改了 ★）★★
          const bj = String(m.value || "");
          if (bj && /T\d{2}:\d{2}/.test(bj)) {
            pushPatch.reminderDateTime = {
              dateTime: bj.slice(0, 16) + ":00",
              timeZone: "China Standard Time",
            };
            pushPatch.isReminderOn = true;
          } else {
            // ★ ★★ 合并结果没有时刻（★ 异常 ★）→ ★ 退回 To Do 原值 ★★
            const bjOld = C.graphReminderToBjMoment(t.reminderDateTime.dateTime);
            if (bjOld) {
              pushPatch.reminderDateTime = {
                dateTime: bjOld.slice(0, 16) + ":00",
                timeZone: "China Standard Time",
              };
              pushPatch.isReminderOn = true;
            }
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
    // ★ ★★★ 【★ 2026-11-09 晚 修：★ 已完成任务的【提醒/日期】不写回 ★】★★★ ★
    // ★ ★★ 同上：★ 防止把【过期时间点】推回 Notion ★★★★
    const skipPull =
      todoDone && (f.name === "reminder" || f.name === "due");
    if (skipPull) {
      stat.skipped.push({
        title: pair.notion ? pair.notion.title : "",
        action: "已完成任务：★ 不写回「" + f.name + "」（★ 防 Graph 抖动 ★）",
      });
    }
    // ★ ★★★★ 【★ 2026-11-10 修：★ 触发条件要包含【提醒变了】★★★★ ★
    // ★ ★★★★ ★ 「日期」这一个属性同时装【到期日】+【提醒时刻】★★★★ ★
    // ★ ★★★★ ★ → ★ 提醒变了 → ★ 也得重算并写「日期」★★★★ ★
    const pullNow =
      (m.action === "pull" && needPull) ||
      (f.name === "due" && reminderChanged);
    if (pullNow && !skipPull) {
      if (f.name === "title")
        pullProps[C.FIELD_MAP.title.notion] = {
          title: [{ text: { content: m.value || "" } }],
        };
      else if (f.name === "status")
        pullProps[C.FIELD_MAP.status.notion] = { status: { name: m.value } };
      else if (f.name === "importance")
        pullProps[C.FIELD_MAP.importance.notion] = { select: { name: m.value } };
      else if (f.name === "due")
        // ★ ★ 拉回 Notion：★ 「日期」= 到期日 + 提醒时刻 ★★
        // ★ ★ ★ Notion 原生：★ 一个 date 属性装下日期和时刻 ★★
        // ★ ★ ★ ★ 同一天 → ★ 带时刻（★ 客户端的 surrounding day 才筛得到 ★）★★
        // ★ ★ ★ ★ 不同天（★ 提前一天提醒 ★）→ ★ 只写日期 ★★
        {
          const remStr = String(final.reminder || "");
          const val = C.notionDateWithMoment(m.value, remStr);
          // ★ ★★★★ 【★ 保护：★ 值没变就【不写】★】★★★★ ★
          // ★ ★★ 原因（★ 用户实测踩出来的 ★）：★★
          // ★   ★ Notion 界面上手动设的【闹钟图标】依附在 date 属性上 ★
          // ★   ★ ★ ★ PATCH 一次 date → ★ 客户端的原生提醒可能被冲掉 ★★
          // ★   ★ ★ ★ 而 API 读不到也写不了它（★ 实测 5 种写法全被拒 ★）★★
          // ★   ★ ★ ★ ⇒ ★ 【值相同就绝对不 PATCH】★★
          // ★   ★ ★ ★ ★ ★ 这是保住原生闹钟的唯一办法 ★★
          const cur = n && n.due ? String(n.due) : "";
          const same = C.sameMoment(cur, val, false, false);
          if (val && !same) pullProps[C.FIELD_MAP.due.notion] = { date: { start: val } };
        }
      else if (f.name === "reminder")
        // ★ ★★★★ 【★ 2026-11-10 修：★ 提醒时刻【不再单独写一列】★★★★ ★
        // ★ ★★★★ ★ 改为【统一写进「日期」属性的时刻部分】★★★★ ★
        // ★ ★★
        // ★ ★★ 根因（★ 昨天一整天没解决的那个 ★）：★★
        // ★ ★★   以前：★ 提醒时刻写进【「提醒时间」属性】★★
        // ★ ★★   ★ → ★ 那个属性【已从库里删掉】★★
        // ★ ★★   ★ → ★ 写不进去（★ 白名单会跳过 ★）★★
        // ★ ★★   ★ → ★ 【To Do 改了提醒，★ Notion 侧永远收不到】★★★★ ★
        // ★ ★★
        // ★ ★★ 完全原生的做法（★ 用户 2026-11-10 定案 ★）：★★
        // ★ ★★   Notion 的【「日期」属性本来就带时刻选择器】★★
        // ★ ★★   ★ → ★ 到期日 + 几点提醒 = ★ 一个属性 ★★★★
        // ★ ★★   ★ → ★ 不需要额外的列 ★★（★ 闹钟铃铛也挂在这个属性上 ★）★★
        // ★ ★★
        // ★ ★★ ⇒ ★ 提醒时刻变化时，★ 由【due 分支】统一重算「日期」并写入 ★★★★
        // ★ ★★ ★ 本分支【不写任何属性】★★（★ 标记已在循环前算好 ★）★★
        {
          // ★ 什么都不做 ★（★ 提醒统一由「日期」承载 ★）
        }
    }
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
      // ★ ★★★ 【★ 2026-11-14 修：★ 本地文件同步成 Notion 基线的镜像 ★】★★★ ★
      // ★ ★★ 起因：★ 本地文件与 Notion 基线【分叉】（★ 实测 69 vs 72 ★）★★ ★
      // ★ ★★ 危害：★ Notion 读取失败时会【降级用本地文件】★ ★
      // ★ ★★   → ★ 那 3 条缺失的条目会被当成【新建】★ → ★ 重复创建 ★★★ ★
      // ★ ★★ 修法：★ 读到 Notion 基线后【立刻落一份到本地文件】★★ ★
      // ★ ★★   ⇒ ★ 本地文件永远是最新的 Notion 镜像 ★ ⇒ ★ 降级也不会拿到旧数据 ★★★ ★
      // ★ ★★ 注意：★ 这次写入不改变任何同步语义 ★（★ 本地文件只是兜底缓存 ★）★★
      try {
        C.saveBaseline(cfg.baselineFile, fromNotion);
      } catch (e) {
        log("  → 本地基线镜像写入失败（★ 不影响同步 ★）：" + String(e.message).slice(0, 60));
      }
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
      // ═══ 情况 A：Notion 有、To Do 没有 → 新建到 To Do ═══
      // ★ ★★★ 【★ 2026-11-09 修：★ 恢复【新建】能力，★ 但只限【无 ToDo ID】★★★ ★
      // ★ ★★ 昨天（21fb6a50）★ 这里直接 createTask ★ → ★ 「Notion 新建推 To Do」能用 ★
      // ★ ★★ 今天我把它改成「交给归位轮」，★ 而归位轮【没有删除概念】★★
      // ★ ★★   → ★ 用户在 To Do 删了任务 ★ → ★ 归位轮当成「该新建」★ → ★ 复活 ★★★★
      // ★ ★★ ★⇒★ 现在：★ 主同步只处理【无 ID 的】（★ Notion 侧新建的 ★）★★
      // ★ ★★ ★   有 ID 但 To Do 已删的 ★ → ★ 第三轮已判为【删除】★ → ★ 不会走到这里 ★★
      if (pair.isNew) {
        if (DRY) {
          stat.created.push({
            title,
            action:
              "新建到「" +
              (pair.notion.targetListName || list.displayName) +
              "」（干跑）",
          });
        } else {
          // ★ 目标列表：★ 按 Notion 的【类别】找 ★（★ 没类别就用默认列表 ★）★★
          const wantName = pair.notion.targetListName;
          const wantList =
            (wantName &&
              C.findListByName(todoCtx.targets, wantName)) ||
            list;
          const payload = notionToTodoTask(pair.notion);
          const created = await client.createTask(wantList.id, payload);
          // ★ 回写 ToDo ID 到 Notion（★ 下次就能精确配对 ★）★★
          await nc.updatePage(pair.notion.pageId, filterProps({
            "ToDo ID": { rich_text: [{ text: { content: created.id } }] },
          }));
          stat.created.push({
            title,
            action: "新建到「" + wantList.displayName + "」",
          });
          // ★ ★★★★ 【★ 2026-11-09 晚 新增：★ 新建后【写基线】★★★★ ★
          // ★ ★★ 同上：★ 不写基线 → ★ 删除判据不认它 → ★ 删了没反应 ★★★★
          C.setBaseline(
            baseline,
            created.id,
            {
              title: title,
              status: pair.notion.status || "未开始",
              importance: pair.notion.importance || "",
              due: C.normDate(C.bjDay(pair.notion.due, false)),
              reminder: pair.notion.reminder
                ? C.bjMoment(pair.notion.reminder.dateTime, false)
                : "",
            },
            {
              title: title,
              status: payload.status || "notStarted",
              importance: payload.importance || "",
              due: C.normDate(
                payload.dueDateTime ? payload.dueDateTime.dateTime : ""
              ),
              reminder: C.normDate(
                payload.reminderDateTime
                  ? payload.reminderDateTime.dateTime
                  : ""
              ),
            },
            {
              nT: Date.parse(pair.notion.lastEdited || 0),
              tT: 0,
              pid: pair.notion.pageId || "",
            }
          );
        }
        continue;
      }

      // ═══ 情况 B：To Do 有、Notion 没有 → 拉回新建 ═══
      if (pair.isNewFromTodo) {
        if (!ONLY_PUSH && !DRY) {
          const props = todoToNotionProps(pair.todo);
          const created = await nc.createPage(
            nc.bareDataSourceId(cfg.notionDbId),
            filterProps(props)
          );
          stat.created.push({ title, action: "从 To Do 拉回 Notion" });
          // ★ ★★★★ 【★ 2026-11-09 晚 新增：★ 新建后【写基线】★★★★ ★
          // ★ ★★★★ ★ 这是「删除同步不生效」的一个根因 ★★★★ ★
          // ★ ★★ 不写基线 → ★ 这条永远「没配对过」→ ★ 删除判据不认它 ★★★★
          // ★ ★★ ★ → ★ 用户删了它 → ★ Notion 侧【没反应】★★★★ ★
          // ★ ★★ ★ ⇒ ★ 新建成功就必须写基线 ★★★★
          C.setBaseline(
            baseline,
            pair.todo.id,
            {
              title: pair.todo.title,
              status: C.FIELD_MAP.status.mapBack[pair.todo.status] || "未开始",
              importance:
                C.FIELD_MAP.importance.mapBack[pair.todo.importance] || "",
              due: C.normDate(
                pair.todo.dueDateTime ? pair.todo.dueDateTime.dateTime : ""
              ),
              reminder: C.normDate(
                pair.todo.reminderDateTime
                  ? pair.todo.reminderDateTime.dateTime
                  : ""
              ),
            },
            {
              title: pair.todo.title,
              status: pair.todo.status,
              importance: pair.todo.importance,
              due: C.normDate(
                pair.todo.dueDateTime ? pair.todo.dueDateTime.dateTime : ""
              ),
              reminder: C.normDate(
                pair.todo.reminderDateTime
                  ? pair.todo.reminderDateTime.dateTime
                  : ""
              ),
            },
            {
              nT: 0,
              tT: Date.parse(pair.todo.lastModifiedDateTime || 0),
              pid: created.id || "",
            }
          );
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
            C.findListByName(todoCtx.targets, pair.todo._list) || list;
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
          await nc.updatePage(pair.notion.pageId, filterProps(m.pullProps));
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
        // ★ ★★ 【★ 2026-11-10 诊断：★ 记下这条用的 key ★】★★
        // ★ ★★ ★ 保留：★ 排查「基线分裂」时很有用（★ 只在调试开关下输出 ★）★★
        const nState = {
          title: m.pullProps.title ? title : pair.notion.title,
          status: pair.notion.status,
          importance: pair.notion.importance,
          // ★ ★★★ 「日期」= 任务日期 + 任务时间 ★★★ ★
          // ★ ★★ Notion 侧现在【带时刻】（★ 有提醒就带 ★）★★
          // ★ ★★ ★ 基线口径必须和比较口径【完全一致】，★ 否则每轮都判「改了」★★
          // ★ ★★ ★ ★ 用 bjDay 取北京日期（★ 比较口径 sameDate 也只看日期 ★）★★
          due: C.normDate(C.bjDay(pair.notion.due, false)),
          // ★ ★★★ 提醒时刻 = 「提醒时间」属性里的值 ★★★ ★
          // ★ ★★ Notion 原生：★「日期」= 任务日期(+任务时间)，★「提醒时间」= 独立的提醒 ★★
          // ★ ★★★ 【★ 口径必须和 nVal【完全一致】★★★ ★
          // ★ ★★ nVal = C.bjMoment(n.reminder.dateTime, false) ★
          // ★ ★★ ★ 用 normDate 会给纯日期补 "T00:00:00+08:00" ★
          // ★ ★★ ★ 而 bjMoment 对纯日期只返回 "2026-11-21" ★
          // ★ ★★ ★ → ★ 两者不等 → ★ 每轮都判「要改」→ ★ 反复推送 ★★
          // ★ ★★ ⇒ ★ 这里也用 bjMoment，★ 保证基线和比较同口径 ★★
          reminder:
            pair.notion && pair.notion.reminder
              ? C.bjMoment(pair.notion.reminder.dateTime, false)
              : "",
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
          // ★ ★★★ 【★ 2026-11-09 晚 新增：★ 记 Notion 页面 ID ★】★★★ ★
          // ★ ★★ 用途：★ 检出「用户在 Notion 删了页面」→ ★ To Do 侧也删 ★★★★
          pid: (pair.notion && pair.notion.pageId) || "",
          // ★ ★★★★ 【★ 2026-11-10 修：★ 【不要】在这里写 tl / nc ★】★★★ ★
          // ★ ★★
          // ★ ★★ 原因（★ 实测踩到 ★★ 这是「移了又回来」的真正根因 ★）：★★
          // ★ ★★   · 主同步 runSync 【在归位轮之前】写基线 ★★
          // ★ ★★   · 如果这里把 tl 更新成【当前列表】★★
          // ★ ★★     → ★ 归位轮做裁决时 ★ 「上轮的位置」这个证据【已经被覆盖】★★
          // ★ ★★     → ★ 永远判「两边都没变」★★
          // ★ ★★     → ★ 于是【照旧按 Notion 类别搬回去】★★ → ★ 「移了又回来」★★★★ ★
          // ★ ★★
          // ★ ★★ ⇒ ★ tl / nc 只能由【归位轮】在【裁决完之后】写 ★★
          // ★ ★★ ⇒ ★ 这里【不传】→ ★ setBaseline 会自动保留【上一轮的值】★★★★ ★
        });
        // ★ ★★★★ 【★ 2026-11-10 诊断：★ 确认 runSync 有没有冲掉 tl/nc ★】★★★ ★
        if (process.env.TODO_DEBUG_CAT === "1") {
          const dbg = baseline[m.key];
          log("  · 主同步写基线后「" + title.slice(0, 14) + "」tl=" +
            JSON.stringify(dbg && dbg.tl) + " nc=" + JSON.stringify(dbg && dbg.nc));
        }
      }
    } catch (e) {
      stat.errors.push({ title, msg: String(e.message).slice(0, 160) });
    }
  }
}

/**
 * ★★★ 【★ Notion 侧删除 → To Do 侧也删 ★】★★★ ★
 *
 * ★ ★★ 为什么需要（★ 用户诉求：★ 删除也要同步 ★）：★★
 * ★   ★ Notion 页面被删 → ★ To Do 任务【还在】→ ★ 用户看到「删了没反应」★★
 * ★   ★ ★ 而且那个任务会被【第四轮拉回】→ ★ Notion 里又冒出来 ★★★★
 * ★ ★★ ⇒ ★ 必须把 To Do 侧的对应任务也删掉 ★★★★
 *
 * @param {Array}  deletedList  [{ key: toDoId, title }]
 * @param {Object} todoCtx      To Do 上下文
 * @returns {Number} 删了几条
 */
async function handleDeletedInNotion(deletedList, todoCtx) {
  if (!deletedList || !deletedList.length) return 0;
  const client = todoCtx.client;
  let n = 0;
  for (const d of deletedList) {
    const title = d.title || "(无标题)";
    const t = todoCtx.tasks.find((x) => x.id === d.key);
    if (!t) continue;                    // ★ To Do 侧已经没了 ★
    // ★ listId：★ 优先用任务自带的 ★ → ★ 兜底用映射表反查 ★
    const listId = t._listId ||
      (C.findListByName(todoCtx.targets, t._list) || {}).id;
    if (!listId) {
      stat.errors.push({ title, msg: "找不到所属列表，★ 无法删除 ★" });
      continue;
    }
    if (DRY) {
      stat.deleted.push({
        title,
        action: "Notion 已删除 → To Do 也删除（干跑）",
      });
      n++;
      continue;
    }
    try {
      await client.deleteTask(listId, t.id);
      stat.deleted.push({
        title,
        action: "Notion 已删除 → To Do 也删除",
      });
      n++;
    } catch (e) {
      stat.errors.push({
        title,
        msg: "删除 To Do 失败：" + String(e.message).slice(0, 140),
      });
    }
  }
  return n;
}

async function handleDeletedInTodo(deletedList) {
  if (!deletedList || !deletedList.length) return 0;
  let n = 0;
  // ★ ★★★★ 【★ 2026-11-10 改：★ To Do 删除 → Notion 侧【同步删除】★★★★ ★
  // ★ ★★ 用户诉求（★ 2026-11-10 ★）：★「需要能同步删除」★★
  // ★ ★★
  // ★ ★★ 原来：★ 只把 Notion 状态标成「完成」★★ → ★ 页面还在 ★ → ★ 不算删除 ★★
  // ★ ★★
  // ★ ★★ 现在：★ 按配置执行【归档】或【真删】★★
  // ★ ★★   · archive（★ 默认 ★）→ ★ Notion 页面归档（★ 可在回收站找回 ★）
  // ★ ★★   · delete              → ★ Notion 页面移到回收站（★ 彻底移除 ★）
  // ★ ★★
  // ★ ★★ ★ 安全保证（★ 沿用已有的多重确认 ★）：★★
  // ★ ★★   · deletedList 本身【已经过连续多轮确认】才传进来 ★
  // ★ ★★   · 归档优先（★ 可撤销 ★）
  const mode = String(cfg.todoDeletedAction || "archive").toLowerCase();
  for (const d of deletedList) {
    const title = d.title || "(无标题)";
    if (DRY) {
      stat.deleted.push({
        title,
        action:
          "To Do 已删除 → Notion " +
          (mode === "delete" ? "删除（干跑）" : "归档（干跑）"),
      });
      n++;
      continue;
    }
    try {
      if (mode === "delete") {
        // ★ 真删（★ Notion 会把页面移到回收站，★ 30 天内可恢复 ★）★★
        await nc.archivePage(d.page.id, true);
        stat.deleted.push({
          title,
          action: "To Do 已删除 → Notion 页面已删除（★ 回收站 30 天可恢复 ★）",
        });
      } else {
        // ★ 归档（★ 默认 ★ 更安全 ★）
        await nc.archivePage(d.page.id, false);
        stat.deleted.push({
          title,
          action: "To Do 已删除 → Notion 页面已归档（★ 可在回收站找回 ★）",
        });
      }
      n++;
    } catch (e) {
      stat.errors.push({
        title,
        msg: "删除同步失败：" + String(e.message).slice(0, 140),
      });
    }
  }
  return n;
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
/**
 * ★ ★★★ 【★ 2026-11-09 新增：★ 处理「用户在 To Do 删除了任务」 ★】★★★ ★
 *
 * ★ ★★ 症状（★ 用户实测 ★）：★★
 * ★   ★ 「我在 To Do 把任务删了，★ 它马上又出来」★★
 * ★   ★ 「我点了完成，★ 后面它又出来」★★
 *
 * ★ ★★ 根因（★ 与昨天稳定版 21fb6a50 的精确 diff ★）：★★
 * ★   ★ 昨天没有 relocateAll（列表归位轮），★ 主同步自己 createTask ★
 * ★   ★ 今天新建责任搬进了 relocateAll，★ 而它【没有删除概念】★★
 * ★   ★   → ★ Notion 有页面 + To Do 里找不到 ★ → ★ 当成「该新建」★ → ★ 复活 ★★★★
 *
 * ★ ★★ 处理：★★
 * ★   ★ 把 Notion 侧的状态改成「完成」★★
 * ★   ★ ★ 为什么不是【删掉页面】★：★ 用户的历史档案要留 ★★
 * ★   ★ ★ 为什么不是【什么都不做】★：★ 它会一直显示成待办 ★★ ★
 *
 * @param deletedList buildPairs 第三轮检出的「已删除」页面
 */

async function relocateAll(notionRows, todoCtx, baseline) {
  const { client, targets } = todoCtx;
  const map = cfg.todoListCategoryMap || {};

  // ★ 按列表缓存任务（★ 避免反复读 API ★）★★
  const tasksByList = {};
  for (const L of targets) {
    try {
      const ts = await client.tasks(L.id);
      // ★ ★★★★ 【★ 2026-11-10 修：★ 必须给每条打上 _list / _listId 标记 ★】★★★★ ★
      // ★ ★★★★ ★ 这是【类别 → 列表归位】一直不生效的根因 ★★★★ ★
      // ★ ★★★★ ★ client.tasks() 返回的是【原始对象】，★ 不带 _list ★★★★
      // ★ ★★★★ ★ 而下面搬移时用 src._list 去反查 fromList ★★★★ ★
      // ★ ★★★★ ★ → ★ src._list 是 undefined ★ → ★ fromList 找不到 ★★★★★★
      // ★ ★★★★ ★ → ★ 直接 continue ★ → ★ 归位轮【一条都搬不动】★★★★ ★
      // ★ ★★★★ ★ 症状：★ Notion 类别改了，★ To Do 任务还在旧列表 ★★★★ ★
      for (const t of ts) {
        t._list = L.displayName;
        t._listId = L.id;
      }
      tasksByList[L.displayName] = ts;
    } catch (e) {
      tasksByList[L.displayName] = [];
    }
  }

  // ★ ★★★ 【★ 2026-11-09 新增：★ To Do 全库 ID 集合 ★】★★★ ★
  // ★ ★★ 用途：★ 判定「用户在 To Do 删除了任务」★★
  // ★ ★★ ★ 【关键】★ 这一轮也会重建任务，★ 所以【必须】有同样的删除判据 ★★
  const todoIdsAll = new Set();
  for (const L of targets) {
    (tasksByList[L.displayName] || []).forEach((t) => todoIdsAll.add(t.id));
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
    const wantList = C.findListByName(targets, wantName);
    if (!wantList) continue;
    checked++;

    // ★ ★★★★ 【★ 2026-11-10 新增：★ 三方裁决 ★★★★ ★
    // ★
    // ★ ★★ 为什么要有裁决（★ 用户实测报的两个 bug 的共同根因 ★）：★★
    // ★ ★★   · 用户在 To Do 手动把任务从「收集」移到「任务」★★
    // ★ ★★     ⇒ ★ 当时进去了 ★ ★ 但过一两分钟【又回到收集】★★
    // ★ ★★   · 用户在 To Do 手动把「缠论视频」从「备忘」移到「学习」★★
    // ★ ★★     ⇒ ★ To Do 侧没被还原 ★ ★ 但 Notion 侧类别也没跟着改 ★★★★
    // ★ ★★
    // ★ ★★ 共同根因：★ 归位轮【只看 Notion 类别】★ → ★ 单向 ★★
    // ★ ★★   ⇒ ★ 用户在 To Do 侧的改动被【无视】★★ → ★ 被 Notion 的旧值拉回去 ★★
    // ★ ★★
    // ★ ★★ 裁决依据（★ 用基线当「第三份证据」★★）：★★
    // ★ ★★   · base.tl = 上轮同步后在 To Do 的列表 ★
    // ★ ★★   · base.nc = 上轮同步后 Notion 的类别名 ★
    // ★ ★★   · 只有 To Do 变了 → ★ 写回 Notion 类别（★ 不搬 ★）★★
    // ★ ★★   · 只有 Notion 变了 → ★ 搬 To Do 任务（★ 原有行为 ★）★★
    // ★ ★★   · 两边都变了 → ★ 按「谁更新」裁决 ★★
    const todoIdOfPage = C.readNotionProp(pr, "ToDo ID") || "";
    const allTodoTasks = Object.keys(tasksByList).flatMap(
      (k) => tasksByList[k]
    );
    const curTask = todoIdOfPage
      ? allTodoTasks.find((t) => t.id === todoIdOfPage)
      : null;
    // ★ ★★★★ 【★ 2026-11-10 修：★ curTask 找不到时【按标题回退】★★★★ ★
    // ★ ★★ 背景（★ 实测踩到 ★）：★★
    // ★ ★★   To Do 任务 ID 会随【所在列表】变化（★ 拖动列表 → ID 变 ★）★★
    // ★ ★★   ⇒ ★ 用户拖动后 ★ Notion 存的还是【旧 ID】★★
    // ★ ★★   ⇒ ★ allTodoTasks.find(t => t.id === 旧ID) → ★ 找不到 → ★ curTask=null ★★
    // ★ ★★   ⇒ ★ 整条裁决【被跳过】★★ → ★ 归位轮按 Notion 类别【搬回去】★★
    // ★ ★★   ⇒ ★★ 「移了又回来」★★★★ ★
    // ★ ★★ 修法：★ 按【标题】找同名任务 ★（★ 排除已完成的 ★）★★
    let curTaskByTitle = null;
    if (!curTask) {
      const sameTitle = allTodoTasks.filter(
        (t) => C.norm(t.title) === C.norm(title) && t.status !== "completed"
      );
      if (sameTitle.length) {
        // ★ 取【最近修改】的那条（★ 与主同步的 idRetargeted 逻辑一致 ★）★★
        sameTitle.sort((a, b) =>
          String(b.lastModifiedDateTime || "").localeCompare(
            String(a.lastModifiedDateTime || "")
          )
        );
        curTaskByTitle = sameTitle[0];
      }
    }
    const taskForVerdict = curTask || curTaskByTitle;

    if (taskForVerdict) {
      // ★ ★★ 基线查找：★ 先按 To Do ID，★ 找不到再按 Notion 页面 ID（pid）★★
      // ★ ★★ ★ pid 不会随列表变化 ★ → ★ 拖动后证据不丢 ★★
      const baseEntry = baseline
        ? C.getBaselineAny(baseline, taskForVerdict.id, page.id)
        : null;
      const verdict = C.resolveCategoryChange({
        todoList: taskForVerdict._list || "",
        notionCat: cat || "",
        base: baseEntry,
        todoTime: Date.parse(taskForVerdict.lastModifiedDateTime || 0),
        notionTime: Date.parse(page.last_edited_time || 0),
      });
      // ★ ★★★ 【★ 2026-11-10 诊断：★ 打印裁决明细（★ 只看，★ 不改行为 ★）★★★ ★
      if (process.env.TODO_DEBUG_CAT === "1") {
        log("  ◇ 裁决「" + title.slice(0, 16) + "」" +
          " | ToDo侧=" + C.stripEmoji(taskForVerdict._list || "") +
          (curTaskByTitle ? "（★ 按标题回退 ★）" : "") +
          " | 基线tl=" + JSON.stringify(baseEntry ? baseEntry.tl : null) +
          " nc=" + JSON.stringify(baseEntry ? baseEntry.nc : null) +
          " | Notion类别=" + cat +
          " → " + verdict.action + "（" + verdict.reason + "）");
      }
      if (verdict.action === "pull-cat") {
        // ★ ★★ 用户在 To Do 改了分类 → ★ 把 Notion 的「类别」同步过去 ★★
        // ★ ★★ ⇒ ★ 下一轮 Notion 类别也对了 → ★ 不会再被拉回来 ★★
        const newCatName = C.categoryOfList(map || {}, taskForVerdict._list || "");
        const newCatId = newCatName ? catCache.nameToId[newCatName] : "";
        if (newCatId) {
          if (DRY) {
            stat.moved.push({
              title,
              action:
                "★ 用户在 To Do 移到「" + (taskForVerdict._list || "") +
                "」★ → ★ 应写回 Notion 类别「" + newCatName + "」（干跑）",
            });
          } else {
            // ★ ★★★★ 【★ 2026-11-10 修：★ 写回类别时【保留你的其它类别】★★★ ★
            // ★ ★★ 背景（★ 用户 2026-11-10 指出 ★）：★★
            // ★ ★★   Notion 一个任务可以设【多个类别】★ 而 To Do 只能选【一个分类】★★
            // ★ ★★   ★ Notion 写 relation 是【整组替换】★★
            // ★ ★★   ★ 原来 `relation: [{id:newCatId}]` → ★ 你设的其它类别【全被抹掉】★★
            // ★ ★★ ⇒ ★ 改成：★ 保留其它类别 ★ 只替换【映射到 To Do 列表的那个】★★
            const curCatIds = C.readNotionProp(pr, "类别") || [];
            const oldCatId = catCache.nameToId[cat] || "";
            const mergedIds = C.mergeCategoryIds(curCatIds, newCatId, oldCatId);
            await nc.updatePage(
              page.id,
              filterProps({ "类别": { relation: mergedIds.map((id) => ({ id })) } })
            );
            stat.moved.push({
              title,
              action:
                "★ 用户在 To Do 移到「" + (taskForVerdict._list || "") +
                "」★ → ★ 已写回 Notion 类别「" + newCatName + "」",
            });
            moved++;
          }
          // ★ ★★★★ 【★ 2026-11-10 新增：★ 裁决后【更新基线的 tl / nc】★】★★★ ★
          // ★ ★★ 用途：★ 把「新的共识」记下来 ★★
          // ★ ★★ ★ tl = 现在它在哪个列表 ★★ nc = 现在 Notion 的类别 ★★
          // ★ ★★ ★ 不更新 → ★ 下一轮又拿【旧证据】判 → ★ 反复裁决 ★★
          if (baseline) {
            const be = C.getBaselineAny(baseline, taskForVerdict.id, page.id);
            if (be) {
              be.tl = C.stripEmoji(taskForVerdict._list || "");
              be.nc = newCatName || cat || "";
              be.u = Date.now();
            }
          }
        }
        continue;
      }
    }

    // ★ ★ 目标列表里有没有同名任务？★★
    // ★ ★★ 【★ 2026-11-10 修：★ key 用【实际显示名】★】★★
    // ★ ★★ ★ tasksByList 的 key 是 L.displayName（★ 实际名 ★）★★
    // ★ ★★ ★ 而 wantName 是【配置里的旧名】（★ emoji 可能已变 ★）★★
    // ★ ★★ ★ ⇒ ★ 用 wantName 查会拿到 undefined ★ → ★ 目标列表的任务查不到 ★★★
    const wantKey = wantList.displayName;
    const inTarget = (tasksByList[wantKey] || []).filter(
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
          await nc.updatePage(page.id, filterProps({
            "ToDo ID": { rich_text: [{ text: { content: target.id } }] },
          }));
          stat.moved.push({
            title,
            action: "ID 改指向「" + wantName + "」里的那条",
          });
          moved++;
        }
      }
      // ★ ★★★★ 【★ 2026-11-10 新增：★ 已在正确位置 → ★ 刷新基线的 tl / nc ★】★★★ ★
      // ★ ★★ ★ 不刷新 → ★ 下一轮拿【旧 tl】当证据 ★→ ★ 误判成「用户在 To Do 改了」★★
      // ★ ★★ ★ ⇒ ★ 白白把 Notion 类别改回去 ★★★★ ★
      // ★ ★★★★ 【★ 2026-11-10 修（★ 「移了又回来」的真正根因 ★）：★★ ★★
      // ★ ★★ ★ tl 必须写【任务【实际】所在的列表】★ ★ 而不是【目标列表 wantKey】★★
      // ★ ★★ ★ ★ 原来写 wantKey（★ 按 Notion 类别算出来的 ★）★★
      // ★ ★★ ★ ★ → ★ 任务被拖到别的列表时 ★ tl 被写成【它【应该】在的列表】★★
      // ★ ★★ ★ ★ → ★ 【证据被污染】★★ → ★ 下一轮判成「两边都没变」★★
      // ★ ★★ ★ ★ → ★ 于是照旧按 Notion 类别【搬回去】★★ → ★ ★「移了又回来」★★★ ★★
      // ★ ★★ ★ ★ ⇒ ★ tl = 实际位置 ★ nc = Notion 现在的类别 ★★
      if (baseline && todoId) {
        const nb = C.getBaseline(baseline, todoId);
        if (nb) {
          // ★ ★★ 实际所在列表：★ 用 target._list（★ 它确实在那个列表里 ★）★★
          // ★ ★★ 找不到就退回 wantKey（★ 至少不是错的证据 ★）★★
          nb.tl = C.stripEmoji(target._list || wantKey || "");
          nb.nc = cat || "";
          nb.u = Date.now();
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
      // ★ ★★★★ 【★ 2026-11-09 修：★ Notion 侧【无 ToDo ID】的页面不再新建 To Do 任务 ★】★★★★
      // ★ ★★ 原因（★ 用户反馈「点了完成，后面又出来」+ 根因分析 ★）：★★
      // ★   ★ 这条路径是【Notion 建页 → To Do 建任务】的对建循环 ★
      // ★   ★ ★ ★ Notion 侧那些【每天一条】的历史页面 ★
      // ★   ★ ★ ★ ★（★ 实测 created 都在每天 16:01，★ 是 date-fix 造的 ★）★★
      // ★   ★ ★ ★ ★ → ★ 同步给它们在 To Do 建任务 ★★
      // ★   ★ ★ ★ ★ → ★ 每天多一条 To Do 任务 ★★ ★★ ★★ ★★ ★★ ★★
      // ★   ★ ★ ★ ★ → ★ 任务越堆越多 ★★★★
      // ★   ★ ★★ ★ ★ 而且 To Do 侧完成后 ★ Notion 侧是【新页面】★
      // ★   ★ ★★ ★ ★ → ★ 表现为「点了完成，后面又出来」 ★★★★
      // ★   ★ ★★ ⇒ ★ 无 ID 的 Notion 页面 = 【历史档案】★ → ★ 不新建 ★★
      // ★   ★ ★★ ⇒ ★ 有 ID 的才需要【新建】（★ 归位到正确列表 ★）★★
      // ★ ★★★ 【★ 2026-11-09 修：★ 【删除】判据（★ 根治「删了又出来」★★★ ★
      // ★ ★★ 【关键】★ 这一轮会【新建】To Do 任务，★ 所以必须有删除判据 ★★
      // ★ ★★ ★ 没有它 → ★ 主同步检出了删除，★ 但归位轮又把它建回来 ★
      // ★ ★★ ★ ⇒ ★ 删除无效 ★★（★ 破坏性测试实测复现过 ★）★★
      // ★ ★★
      // ★ ★★ 判据：★ 页面有 ToDo ID ★ 但 To Do 全库按 ID 找不到 ★
      // ★ ★★   ⇒ ★ 用户在 To Do 主动删除了它 ★ ⇒ ★ 【绝不重建】★★
      // ★ ★★ ★ 实测：★ Notion 侧 21 个活跃页面 ★ ID 命中率 100% ★ ★（★ 可靠 ★）★★
      const pageTodoId = C.readNotionProp(pr, "ToDo ID");
      if (pageTodoId && !todoIdsAll.has(pageTodoId)) {
        // ★ ★★ 保护 1：★ 同标题还有活跃任务吗？★ 有 → ★ 不是删除 ★★
        const sameLive = allTasks.filter(
          (t) => C.norm(t.title) === C.norm(title) && t.status !== "completed"
        );
        if (sameLive.length) {
          // ★ ★★ 保护 2：★ 基线里有这条吗？★ 没有 → ★ 从没配对过 → ★ 不是删除 ★★
          const bEntry = baseline ? C.getBaseline(baseline, pageTodoId) : null;
          if (!bEntry) continue;   // ★ 保守：★ 不判删除 ★★
        } else {
          // ★ ★★ 保护 3：★ 基线里有这条吗？★ 没有 → ★ 从没配对过 → ★ 不是删除 ★★
          const bEntry2 = baseline ? C.getBaseline(baseline, pageTodoId) : null;
          if (!bEntry2) {
            // ★ ★★ 保守：★ 基线里没有 → ★ 【绝不判删除】★★
            // ★ ★★ ★ ★ 这是「冥想」被误标的原因：★ Graph 偶发漏返 ★★★★
            continue;
          }
          // ★ ★★★★ 保护 4：★ 【连续多轮】确认 ★★★★ ★
          // ★ ★★ 【★ 2026-11-13 ★】：★ 先 mark 再判（★ 与上面两处一致 ★）★★
          C.markMissing(baseline, pageTodoId, Date.now());
          if (!C.confirmDeleted(baseline, pageTodoId, Date.now())) {
            continue;
          }
          // ★ ★★ 四重确认通过 → ★ 真删除 → ★ 跳过重建 ★★
          if (DRY) {
            stat.deleted.push({
              title,
              action: "To Do 已删除 → 不重建（干跑）",
            });
          }
          continue;
        }
      }
      // ★ ★★★★ 【★ 2026-11-09 晚 修：★ 归位轮【不再新建任务】★★★★ ★
      // ★ ★★ 原因：★ 实测发现【主同步的 isNew 分支】和【归位轮】都会建 ★
      // ★ ★★ ★ → ★ 同一个 Notion 页面 ★ 建出【两条】To Do 任务 ★★（★ 实测 ★）★★
      // ★ ★★ ★ → ★ 用户看到【重复任务】★ ★（★ 这正是要根治的 ★）★★
      // ★ ★★
      // ★ ★★ 职责归一：★★
      // ★ ★★   ★ 【主同步 isNew】★ → ★ 唯一负责【新建】★★
      // ★ ★★   ★ 【归位轮】★ → ★ 只负责【把已有任务搬到正确列表】★★
      // ★ ★★ ★ ⇒ ★ 不可能重复建 ★★
      if (!pageTodoId) {
        // ★ ★★ 无 ToDo ID ★★ → ★ 说明主同步还没建 ★ ★（★ 或它自己会处理 ★）★★
        // ★ ★★ ★ 这一轮【不建】★ ★ → ★ 避免和主同步重复 ★★★★
        continue;
      }
      // ★ ★★ 有 ToDo ID ★ 但 To Do 里找不到 ★ ★ → ★ 前面已判为删除或 ID 漂移 ★★★★
      // ★ ★★ ★ 这一轮【不建】★ ★ → ★ 交给主同步 / 归位轮的下一轮 ★★★★
      continue;
    }
    const src = same[0];
    const fromList = C.findListByName(targets, src._list);
    if (!fromList) continue;

    if (DRY) {
      stat.moved.push({
        title,
        action: "「" + src._list + "」→ 「" + wantName + "」（干跑）",
      });
    } else {
      const mv = await client.moveTask(fromList.id, src.id, wantList.id);
      if (mv.ok && mv.newTask) {
        await nc.updatePage(page.id, filterProps({
          "ToDo ID": { rich_text: [{ text: { content: mv.newTask.id } }] },
        }));
        // ★ 目标列表的缓存也要更新 ★
        mv.newTask._list = wantKey;
        tasksByList[wantKey].push(mv.newTask);
        // ★ ★★★★ 【★ 2026-11-10 新增：★ 搬完必须更新基线 ★】★★★ ★
        // ★ ★★ 原因（★ 实测踩到 ★）：★★
        // ★ ★★ 搬移会【换任务 ID】★★ → ★ 旧 key（★ 原 ID ★）留在基线里 ★
        // ★ ★★ ⇒ ★ 下一轮裁决读到的是【旧基线】★★
        // ★ ★★ ⇒ ★ 判成「用户在 To Do 改了」→ ★ 反向写 Notion 类别 ★★ → ★ 循环 ★★
        // ★ ★★ ⇒ ★ 必须把【新 ID + 新列表 + 新类别】写进基线 ★★★★
        if (baseline) {
          const oldEntry = C.getBaseline(baseline, src.id);
          C.setBaseline(
            baseline,
            mv.newTask.id,
            oldEntry && oldEntry.n ? oldEntry.n : { title: title },
            oldEntry && oldEntry.t ? oldEntry.t : { title: title },
            {
              nT: Date.parse(page.last_edited_time || 0),
              tT: Date.parse(mv.newTask.lastModifiedDateTime || 0),
              pid: page.id,
              tl: C.stripEmoji(wantKey),
              nc: cat,
            }
          );
          // ★ ★★ 旧 key 删掉（★ 任务已经不存在了 ★）★★
          delete baseline[src.id];
          // ★ ★★★★ 【★ 2026-11-10 新增：★ 裁决后的新共识也要写 ★】★★★ ★
          // ★ ★★ ★ tl = 搬完后的列表 ★★ nc = Notion 侧的类别 ★★
          // ★ ★★ ★ 不写 → ★ 下一轮拿【旧 tl】判 → ★ 误判成「用户在 To Do 改了」★★
          const nb = baseline[mv.newTask.id];
          if (nb) {
            nb.tl = C.stripEmoji(wantKey);
            nb.nc = cat || "";
            nb.u = Date.now();
          }
        }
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
      // ★ ★★★★ 【★ 2026-11-10 修：★ 用任务【实际所在列表】的 listId ★】★★★★ ★
      // ★ ★★★★ ★ 这是「11-10 的子任务不同步」的根因 ★★★★ ★
      // ★ ★★ 原来写死 list.id（★ 默认「任务」列表 ★）★★
      // ★ ★★ ★ 而 iPhone / HUAWEI 这些任务在【❤备忘】列表 → ★ Graph 直接报：★★
      // ★ ★★ ★   HTTP 400: Parent folder specified does not contain a Task with this id ★★
      // ★ ★★ ★ → ★ SubtaskSync 里 catch 吞掉 → ★ 【静默失败】→ ★ 清单项永远是 0 ★★★★
      // ★ ★★ ⇒ ★ 必须用任务自己所在列表的 ID ★★★★
      const tdListId =
        td._listId ||
        (C.findListByName(todoCtx.targets, td._list) || {}).id ||
        list.id;
      const r = await SUB.syncSubtasksToTodo(
        client,
        tdListId,
        td.id,
        subs,
        {
          nTime: page.last_edited_time,
          tTime: td.lastModifiedDateTime || null,
          // ★ ★★ 【★ 2026-11-10 新增：★ 子任务写入顺序开关 ★】★★ ★
          // ★ ★★ true = ★ 倒序写入（★ 用于修正客户端界面的渲染顺序 ★）★★
          reverseWrite: !!cfg.subtaskReverseWrite,
        }
      );
      // ★ ★★ 【★ 2026-11-10 新增：★ 子任务错误【要出现在报告里】★★ ★
      // ★ ★★ 不然：★ 同步失败但报告「一片正常」→ ★ 根本没法发现 ★★★★
      if (r.error) {
        stat.errors.push({
          title: title + "（子任务）",
          msg: r.error,
        });
      }
      if (r.errors && r.errors.length) {
        for (const em of r.errors.slice(0, 5)) {
          stat.errors.push({ title: title + "（子任务）", msg: em });
        }
      }
      // ★ ★★ 【★ 2026-11-10 新增：★ 顺序重建的提示 ★】★★ ★
      if (r.rebuilt) {
        stat.moved.push({
          title,
          action:
            "子任务顺序与 Notion 不一致 → ★ 已重建（★ 删掉重写，★ 顺序对齐 ★）",
        });
      }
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
      // ★ ★★★★ 【★ 2026-11-10 新增：★ 重建过的这一轮【不回写】★★★★ ★
      // ★ ★★★★ ★ 原因：★ 重建时 To Do 侧被清空重写，★ 状态是临时的 ★★★★
      // ★ ★★★★ ★ ★ 回写会把 Notion 的勾选状态污染 ★★ → ★ 死循环 ★★★★
      if (r.skipBackToNotion) {
        stat.subtasks.push({
          title,
          action: "★ 本轮重建过 → ★ 跳过回写 Notion（★ 防污染 ★）",
        });
      } else if (r.backToNotion > 0) {
        try {
          const items = await client.checklistItems(tdListId, td.id);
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

  // ★★★ 2026-12-12：搭自续链便车做【日期修正】★★★
  //   GitHub schedule cron 会被延迟/丢弃十几小时（凌晨01:10→下午16:31），不可靠；
  //   本 workflow 的 dispatch 自续链每5-6分钟准时跑，是唯一可靠的钟。
  //   hook 内部用北京时间判断：只在 00:30-06:00 窗口执行，窗口外零操作。
  //   全程 try/catch 隔离，日期修正出错绝不影响主同步。
  try {
    const dateFixHook = require("../date-fix-hook.js");
    dateFixHook.hook();
  } catch (e) {
    console.log("[date-fix-hook] 跳过：" + (e && e.message ? e.message : String(e)));
  }

  // ═══ 读基线（★ 优先从 Notion 读，★ 保证本地/云端一致 ★）═══
  const baseline = await loadBaselineSmart();

  // ★ ★★★★ 【★ 2026-12-27：★ 空基线熔断（★ 保住 ToDo 勾选 ★）★★★★ ★
  // ★ ★★ 根因：★ 基线读不出来时降级成 {} ⇒ merge3(base=null) 判「Notion 变了、ToDo 没变」★★
  // ★ ★★   → ★ 无条件把 Notion 状态推送到 ToDo ⇒ ★ 用户在 ToDo 勾选完成又被还原 ★★
  // ★ ★★ 修法：★ 基线 < 10 条时本轮【只读跳过】，绝不写任何任务任何字段 ★★
  // ★ ★★       ★ 自续链（if: always()）照常续上 ⇒ 基线重建后自动恢复 ★★
  if (!baseline || Object.keys(baseline).length < 10) {
    log("⛔ 【基线损坏熔断】基线为 0 条 → 本轮跳过一切写入，防 ToDo 勾选被 Notion 覆盖");
    log("   ⇒ 需重建 Notion 基线页（工具/重建基线.js --执行），重建后自动恢复");
    return;
  }

  // ★ ★★★ 【★ 2026-11-09 晚 新增：★ 读 Notion 库属性清单 ★】★★★ ★
  // ★ ★★ 目的：★ 库里没有的属性【绝不写】→ ★ 不会 400 → ★ 链条不会断 ★★★★
  await loadNotionPropNames();

  // ★ ★★ 读类别库（★ 必须在 readNotion 之前，★ 因为 readNotionTask 要用 ★）★★
  catCache = await loadCategories();

  const notionData = await readNotion();
  const todoCtx = await readTodo();

  // ★ ★★★ 【★ 2026-11-09 晚 修：★ 清理基线僵尸条目【要放在配对【之前】★】★★★ ★
  // ★ ★★★★ 【★ 这是「删除同步一直不生效」的第二个根因 ★】★★★★ ★
  // ★ ★★ 原来 prune 在 runSync【之后】★ → ★ 下一轮 buildPairs 时 ★★★★
  // ★ ★★ ★ 条目【已经被清掉】★ → ★ confirmDeleted 拿不到判据 ★★★★
  // ★ ★★ ★ ★ → ★ 永远判不出删除 ★★★★
  {
    const liveIds = new Set();
    for (const t of todoCtx.tasks) liveIds.add(t.id);
    // ★ ★★ 2026-11-14 修（★ P0 ★）：★ 把 Notion 侧存活页集合传进去 ★
    // ★ ★★ 原因：★ prune 原来只按 u（最后配对时间）判僵尸 ★
    // ★ ★★   → ★ 长故障恢复后 u 停在 11.5 小时前 ★ → ★ 先把「To Do 已删、Notion 页还在」的 ★
    // ★ ★★   → ★ 【删除判据的证据】清掉 ★ → ★ markMissing 拿不到 ★ → ★ 删除同步永久失效 ★★★
    // ★ ★★ 口径统一：★ Notion 页还在 ⇒ 条目必须留到删除判据处理完 ★★★
    const livePageIds = new Set();
    for (const p of (notionData.all || [])) if (p && p.id) livePageIds.add(p.id);
    const pruned = C.pruneBaseline(baseline, liveIds, Date.now(), livePageIds);
    if (pruned > 0) {
      log("  → 清理基线僵尸条目：" + pruned + " 条");
    }
  }

  log("【3/5】配对…");
  const built = buildPairs(
    notionData.kept,
    todoCtx.tasks,
    todoCtx.list.displayName,
    notionData.all,
    baseline
  );
  const pairs = built.pairs;
  const deletedInTodo = built.deletedInTodo || [];
  const deletedInNotion = built.deletedInNotion || [];
  log(
    "  → 配对成功 " + stat.matched + " 组，新建 " +
    (pairs.filter((p) => p.isNew).length + pairs.filter((p) => p.isNewFromTodo).length) +
    " 组"
  );

  // ★ ★★★ 【★ 2026-11-09 晚 新增：★ 处理「用户在 Notion 删除了页面」 ★】★★★ ★
  // ★ ★★ 目的：★ 让【删除】也能【双向】同步 ★★★★
  if (deletedInNotion.length) {
    log("  → ★ 检出 Notion 已删除：" + deletedInNotion.length + " 条");
    const delT = await handleDeletedInNotion(deletedInNotion, todoCtx);
    log("    → 已把 To Do 侧对应任务删除：" + delT + " 条");
  }

  // ★ ★★★ 【★ 2026-11-09 新增：★ 处理「用户在 To Do 删除了任务」 ★】★★★ ★
  // ★ ★★ 这是「删了又出来」的根治点：★ 检出后【绝不重建】★，只把 Notion 标成完成 ★★
  if (deletedInTodo.length) {
    log("  → ★ 检出 To Do 已删除：" + deletedInTodo.length + " 条");
    const delN = await handleDeletedInTodo(deletedInTodo);
    log("    → 已把 Notion 侧标成完成：" + delN + " 条");
  }

  await runSync(pairs, todoCtx, baseline);

  // ★ ★★ 列表归位（★ 独立一轮，★ 类别 ↔ 列表 联动 ★）★★
  // ★ ★ 放在主同步【之后】★★
  // ★ ★ 原因：★ 归位会改 To Do 的任务 ID，★ 主同步的配对基于旧 ID ★★
  // ★ ★ ★ 先做完字段同步，★ 再统一归位，★ 避免来回打架 ★★★
  if (!ONLY_PULL && !ONLY_PUSH && cfg.migrateToCorrectList) {
    log("【3.4/5】列表归位…");
    await relocateAll(notionData.all, todoCtx, baseline);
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

  // ★ ★★★★ 【★ 2026-11-09 晚 修：★ 单条任务出错【不再让整轮失败】★★★★ ★
  // ★ ★★★ ★ 理由：★ 退出码非 0 → ★ workflow 判失败 → ★ 报告上传 + 告警 ★★★★
  // ★ ★★★ ★ 但【链条不会断】（★ 已改成 if: always() ★）★★★
  // ★ ★★★ ★ ★ 一条偶发的网络错误不该让整轮「失败」→ ★ 噪音太大 ★★★★
  // ★ ★★★ ★ ★ ⇒ ★ 只在【错误很多】（★ 说明是大问题 ★）时才用非 0 退出码 ★★★★
  if (stat.errors.length) {
    const many = stat.errors.length >= 5;
    console.log(
      "  ★ 有 " + stat.errors.length + " 条错误" +
      (many ? "（★ 较多 ★ → 用退出码 1 标记失败 ★）" : "（★ 少量 ★ → 不标记整轮失败 ★）")
    );
    if (many) process.exit(1);
  }
}

main().catch((e) => {
  console.error("");
  console.error("  ✘ 同步失败：" + (e && e.message ? e.message : String(e)));
  console.error("");
  if (e && e.stack) console.error(e.stack.split("\n").slice(1, 4).join("\n"));
  process.exit(1);
});
