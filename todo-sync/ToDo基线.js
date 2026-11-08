/**
 * ★★★ To Do 同步基线（★ 存 Notion，★ 跨机器一致 ★）★★★
 *
 * ★★ 为什么存 Notion 而不是本地文件：★★
 * ★ 云端（GitHub Actions）跑同步时，★ 本地文件不存在 ★
 * ★ → 基线丢了 → 三方合并退化成「永远以 Notion 为准」★
 * ★ → 用户在 To Do 里改的东西会被覆盖 ★
 *
 * ★★★ 所以基线存 Notion 的一个特殊页面 ★★★
 * ★ → 本地和云端读写同一份 ★ → 跨机器一致 ★
 *
 * ★★★ 完全复用 flomo 基线的成熟实现（★ 2026-11-07 验证过 ★）★★★
 */
const fs = require("fs");
const path = require("path");

// ★★★ 基线文件位置（★ 两个地方 ★）★★★
//   ① 本机：D:/Obsidian/同步状态/ToDo基线.json（★ vault 外 ★）
//   ② 云端：仓库里的 todo-baseline.json
//   → 用环境变量 TODO_BASELINE_FILE 覆盖（★ 云端入口会设 ★）
const BASELINE_FILE = process.env.TODO_BASELINE_FILE
  ? path.resolve(process.env.TODO_BASELINE_FILE)
  : path.join("D:", "Obsidian", "同步状态", "ToDo基线.json");

const STATE_DIR = path.dirname(BASELINE_FILE);

// ★★★ Notion 里的基线页面标题（★ 认这个标题找到页面 ★）★★★
const BASELINE_PAGE_TITLE = "🔒 ToDo同步基线（勿删）";

// ★★★ 存基线的 Notion 库 ★★★
// ★★★ 「笔记」库（★ 和 flomo 基线同一个库 ★）★★★ ★
const BASELINE_DB = "c6192bf9-b4d9-83b6-8da0-07f518321a0e";
// ★ ★ title 属性名（★ 千万别写错，★ 错了会报 "is not a property that exists" ★）★★
const BASELINE_TITLE_PROP = "标题";

// ════════════════════════════════════════════
// ★ 一、文件版（★ 本机用 ★）
// ════════════════════════════════════════════

/** 读基线（★ 文件 ★） */
function readBaseline() {
  try {
    if (!fs.existsSync(BASELINE_FILE)) return {};
    return JSON.parse(fs.readFileSync(BASELINE_FILE, "utf8")) || {};
  } catch (e) {
    return {};
  }
}

/** 写基线（★ 文件 ★） */
function saveBaseline(b) {
  try {
    if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(BASELINE_FILE, JSON.stringify(b, null, 0), "utf8");
  } catch (e) {
    console.error("  [warn] 基线写入失败：" + String(e.message).slice(0, 80));
  }
}

/**
 * ★★★ 取某条的基线 ★★★
 * @param {Object} baseline
 * @param {String} key  ★ 配对键（★ To Do 任务 id ★）★★
 */
function getBaseline(baseline, key) {
  return (baseline && baseline[key]) || null;
}

/**
 * ★★★ 记某条的基线 ★★★
 * @param {Object} baseline
 * @param {String} key
 * @param {Object} notionVals  ★ 同步后的 Notion 值 ★
 * @param {Object} todoVals    ★ 同步后的 To Do 值 ★
 * @param {Object} meta        ★ 时间戳等 ★
 */
function setBaseline(baseline, key, notionVals, todoVals, meta) {
  baseline[key] = {
    n: notionVals || {},
    t: todoVals || {},
    nt: (meta && meta.nT) || 0,
    tt: (meta && meta.tT) || 0,
    u: Date.now(),
  };
}

// ════════════════════════════════════════════
// ★ 二、Notion 版（★ 本地和云端都用这个 ★）
// ════════════════════════════════════════════

/**
 * ★ 基线存进 Notion（★ 建成/更新一个特殊页面 ★）
 * @param {Object} baseline  基线对象
 * @param {Object} api        { api(path, method, body, token) }
 * @param {String} dsId       笔记库的数据源 id
 * @param {String} token
 */
async function saveBaselineToNotion(baseline, api, dsId, token) {
  const payload = JSON.stringify(baseline);
  // ★★★ Notion rich_text 单段上限 2000 字符 → 必须切片 ★★★
  const CHUNK = 1800;
  const chunks = [];
  for (let i = 0; i < payload.length; i += CHUNK) {
    chunks.push(payload.slice(i, i + CHUNK));
  }

  // ① 找已有页面
  const q = await api("/data_sources/" + dsId + "/query", "POST", { page_size: 100 }, token);
  let pageId = null;
  for (const p of q.results || []) {
    const pr = p.properties || {};
    let title = "";
    for (const k of Object.keys(pr)) {
      if (pr[k].type === "title") {
        title = (pr[k].title || []).map((x) => x.plain_text).join("");
      }
    }
    if (title === BASELINE_PAGE_TITLE) {
      pageId = p.id;
      break;
    }
  }

  // ② 写正文（★ 每块一段 code ★）
  const blocks = chunks.map((c) => ({
    object: "block",
    type: "code",
    code: { rich_text: [{ type: "text", text: { content: c } }], language: "json" },
  }));

  if (pageId) {
    // ★ 清掉旧块 ★
    // ★ ★★ 2026-11-08 修：★ 已归档的块不能再 PATCH ★★
    // ★ 报错：★ "Can't edit block that is archived" ★
    // ★ 原因：★ 上一轮已经归档过，★ 这轮又去归档同一个块 → ★ Notion 拒绝 ★
    // ★ 修法：★ 先判断 archived 状态，★ 只归档还没归档的 ★
    const kids = await api("/blocks/" + pageId + "/children?page_size=100", "GET", null, token);
    for (const b of kids.results || []) {
      if (b.archived || b.in_trash) continue;   // ★ 已归档 → 跳过 ★
      try {
        await api("/blocks/" + b.id, "PATCH", { archived: true }, token);
      } catch (e) {
        // ★ 归档失败不致命，★ 大概率是已被 Notion 自动清理 ★
      }
    }
    for (let i = 0; i < blocks.length; i += 80) {
      await api(
        "/blocks/" + pageId + "/children",
        "PATCH",
        { children: blocks.slice(i, i + 80) },
        token
      );
    }
  } else {
    const created = await api(
      "/pages",
      "POST",
      {
        parent: { type: "data_source_id", data_source_id: dsId },
        properties: {
          [BASELINE_TITLE_PROP]: {
            title: [{ type: "text", text: { content: BASELINE_PAGE_TITLE } }],
          },
        },
        children: blocks.slice(0, 80),
      },
      token
    );
    pageId = created && created.id;
    // ★ 超过 80 块要分批追加 ★
    for (let i = 80; i < blocks.length; i += 80) {
      await api(
        "/blocks/" + pageId + "/children",
        "PATCH",
        { children: blocks.slice(i, i + 80) },
        token
      );
    }
  }
  return pageId;
}

/**
 * ★ 从 Notion 读回基线 ★
 */
async function loadBaselineFromNotion(api, dsId, token) {
  try {
    const q = await api("/data_sources/" + dsId + "/query", "POST", { page_size: 100 }, token);
    for (const p of q.results || []) {
      const pr = p.properties || {};
      let title = "";
      for (const k of Object.keys(pr)) {
        if (pr[k].type === "title") {
          title = (pr[k].title || []).map((x) => x.plain_text).join("");
        }
      }
      if (title !== BASELINE_PAGE_TITLE) continue;

      // ★ 基线可能分成多个 code 块（★ Notion rich_text 单段上限 2000 ★）→ 拼接 ★
      const parts = [];
      let cursor = null;
      do {
        const url =
          "/blocks/" + p.id + "/children?page_size=100" +
          (cursor ? "&start_cursor=" + cursor : "");
        const kids = await api(url, "GET", null, token);
        for (const b of kids.results || []) {
          if (b.type !== "code") continue;
          parts.push(
            ((b.code.rich_text || [])
              .map((x) => x.plain_text || (x.text && x.text.content) || "")
              .join(""))
          );
        }
        cursor = kids.has_more ? kids.next_cursor : null;
      } while (cursor);

      if (!parts.length) continue;
      const txt = parts.join("");
      try {
        return JSON.parse(txt);
      } catch (e) {
        /* ★ 这一页解析失败 → 继续找下一页 ★ */
      }
    }
  } catch (e) {
    // ★ 读不到就用文件版的 ★
    console.error("  [warn] 从 Notion 读基线失败：" + String(e.message).slice(0, 80));
  }
  return null;
}

module.exports = {
  BASELINE_FILE,
  STATE_DIR,
  BASELINE_PAGE_TITLE,
  BASELINE_DB,
  BASELINE_TITLE_PROP,
  readBaseline,
  saveBaseline,
  getBaseline,
  setBaseline,
  saveBaselineToNotion,
  loadBaselineFromNotion,
};
