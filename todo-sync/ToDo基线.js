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

/** 找出所有同名基线页（★ 防止多页并存导致读到不同基线 ★） */
async function getBaselinePages(api, dsId, token) {
  const q = await api("/data_sources/" + dsId + "/query", "POST", { page_size: 100 }, token);
  const ids = [];
  console.error("  [diag] 基线库查询返回 " + (q.results || []).length + " 条 / has_more=" + q.has_more);
  for (const p of q.results || []) {
    const pr = p.properties || {};
    let title = "";
    for (const k of Object.keys(pr)) {
      if (pr[k].type === "title") {
        title = (pr[k].title || []).map((x) => x.plain_text).join("");
      }
    }
    if (title === BASELINE_PAGE_TITLE) ids.push(p.id);
  }
  return ids;
}

/** 完整翻页读一页的全部 code 块文本 */
async function readPageText(api, pageId, token) {
  const parts = [];
  let cursor = null;
  do {
    const url = "/blocks/" + pageId + "/children?page_size=100" +
      (cursor ? "&start_cursor=" + cursor : "");
    const k = await api(url, "GET", null, token);
    for (const b of k.results || []) {
      if (b.type === "code") {
        parts.push((b.code.rich_text || []).map((x) => x.plain_text || "").join(""));
      }
    }
    cursor = k.has_more ? k.next_cursor : null;
  } while (cursor);
  return parts.join("");
}

/**
 * ★ 基线存进 Notion（★ 建成/更新一个特殊页面 ★）
 * @param {Object} baseline  基线对象
 * @param {Object} api        { api(path, method, body, token) }
 * @param {String} dsId       笔记库的数据源 id
 * @param {String} token
 */
async function saveBaselineToNotion(baseline, api, dsId, token) {
  // ★ ★★ 【★ 2026-11-13 ★】：★ 闸门标记是【本轮临时状态】★★
  // ★ ★★ 绝不写进 Notion 基线 ⇒ ★ 否则下一轮读到 __degraded=true ⇒ ★ 删除同步永久失效 ★★
  const clean = {};
  for (const k of Object.keys(baseline || {})) {
    if (String(k).indexOf("__") === 0) continue;
    clean[k] = baseline[k];
  }
  const payload = JSON.stringify(clean);
  // ★★★ Notion rich_text 单段上限 2000 字符 → 必须切片 ★★★
  const CHUNK = 1800;
  const chunks = [];
  for (let i = 0; i < payload.length; i += CHUNK) {
    chunks.push(payload.slice(i, i + CHUNK));
  }

  // ① 找已有页面（★ 2026-12-27：若意外并存多页，选条目最多者并归档其余，防读到小基线 ★）
  const pageIds = await getBaselinePages(api, dsId, token);
  let pageId = pageIds[0] || null;
  if (pageIds.length > 1) {
    let best = -1;
    for (const pid of pageIds) {
      let cnt = -1;
      try { cnt = Object.keys(JSON.parse(await readPageText(api, pid, token))).length; } catch (e) {}
      if (cnt > best) { best = cnt; pageId = pid; }
    }
    console.error("  [warn] 发现 " + pageIds.length + " 个同名基线页 → 保留 " + best + " 条那页，归档其余");
    for (const pid of pageIds) {
      if (pid !== pageId) {
        try { await api("/pages/" + pid, "PATCH", { archived: true }, token); } catch (e) {}
      }
    }
  }

  // ② 写正文（★ 每块一段 code ★）
  const blocks = chunks.map((c) => ({
    object: "block",
    type: "code",
    code: { rich_text: [{ type: "text", text: { content: c } }], language: "json" },
  }));

  // ★ ★★★★ 【★ 2026-12-27 修：★ 基线页块膨胀到 9200+ 的根治 ★】★★★★
  // ★ ★★ 根因：★ 原来删旧块只读了 children?page_size=100 【第一页】★★
  // ★ ★★   → ★ 旧块超过 100 个时，剩余旧块永不被删、新块继续追加 ★★
  // ★ ★★   → ★ 新旧碎片交错 → JSON 无法解析 → loadBaselineSmart 降级拿到空基线 ★★
  // ★ ★★   → ★ merge3(base=null) 无条件以 Notion 为准推送 ⇒ ★ ToDo 勾选完成被还原 ★★
  // ★ ★★ 修法：★ ① 完整翻页取【全部】旧块真删 ② 内容没变就不写 ③ 写后回读校验 ★★
  let existingKids = [];
  if (pageId) {
    let cursor = null;
    do {
      const url = "/blocks/" + pageId + "/children?page_size=100" +
        (cursor ? "&start_cursor=" + cursor : "");
      const k = await api(url, "GET", null, token);
      existingKids = existingKids.concat(k.results || []);
      cursor = k.has_more ? k.next_cursor : null;
    } while (cursor);

    // ★ 内容一致 → 直接返回（★ 平时 0 次写入，不再刷 429 ★）
    const oldTxt = existingKids
      .filter((b) => b.type === "code")
      .map((b) => ((b.code.rich_text || []).map((x) => x.plain_text || "").join("")))
      .join("");
    // ★ ★★ 【★ 2026-12-27：★ 实质内容不变且 u 新鲜 → 不写 ★】★★
    // ★ 每轮 setBaseline 都会刷新 u ⇒ 若按整串比对则每轮都会全删全写 100+ 块（≈200 次 API）⇒ 必撞 429 ★
    // ★ 判据：忽略 u 比对 n/t/nt/tt；u 距今 < 30 分钟即视为新鲜（熔断阈值 1 小时）★★
    if (oldTxt) {
      try {
        const existed = JSON.parse(oldTxt);
        const core = (o) => {
          const out = {};
          for (const k of Object.keys(o || {})) {
            const e = o[k] || {};
            out[k] = { n: e.n, t: e.t, nt: e.nt, tt: e.tt };
          }
          return JSON.stringify(out);
        };
        let maxU = 0;
        for (const k of Object.keys(existed || {})) {
          const u = existed[k] && existed[k].u;
          if (typeof u === "number" && u > maxU) maxU = u;
        }
        if (Date.now() - maxU < 30 * 60 * 1000 && core(existed) === core(clean)) {
          return pageId;
        }
      } catch (e) { /* 旧内容解析失败 → 全量重建 */ }
    }

    // ★ ★★★★ 【★ 2026-12-27：★ 原子替换 = 先追加新块 → 严格校验 → 再删旧块 ★】★★★★
    // ★ 原来先删后写：中途 429/网络失败 → 页面留半截碎片 → 基线全废且无法自愈 ★
    // ★ 现在任何时刻页面上至少有一份完整基线；新内容不完整时旧块原封不动 ★
    for (let i = 0; i < blocks.length; i += 80) {
      await api(
        "/blocks/" + pageId + "/children",
        "PATCH",
        { children: blocks.slice(i, i + 80) },
        token
      );
    }
    const afterTxt = await readPageText(api, pageId, token);
    if (!afterTxt.includes(payload)) {
      throw new Error("基线追加后校验失败：新内容不完整，旧块已保留（未删除）");
    }
    // ★ 校验通过 → 真删全部旧块（★ 不用 PATCH archived，实测不生效 ★）
    for (const b of existingKids) {
      try {
        await api("/blocks/" + b.id, "DELETE", null, token);
      } catch (e) {
        // ★ 删除失败不致命：下次写入会重新择优并归档残留 ★
      }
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
  // ★ ★★ 【★ 2026-12-27：★ 写后回读校验 ★】★★
  // ★ 禁止静默写坏基线（坏基线 = merge3(base=null) = ToDo 勾选被覆盖）
  const check = await loadBaselineFromNotion(api, dsId, token);
  if (!check || Object.keys(check).length !== Object.keys(clean).length) {
    throw new Error(
      "基线写后校验失败：期望 " + Object.keys(clean).length +
      " 条，读回 " + (check ? Object.keys(check).length : "解析失败") + " 条"
    );
  }
  return pageId;
}

/**
 * ★ 从 Notion 读回基线 ★
 */
async function loadBaselineFromNotion(api, dsId, token) {
  try {
    const pageIds = await getBaselinePages(api, dsId, token);
    console.error("  [diag] 基线候选页 " + pageIds.length + " 个：" + pageIds.join(","));
    let best = null;
    for (const pid of pageIds) {
      // ★ 基线可能分成多个 code 块（★ Notion rich_text 单段上限 2000 ★）→ 拼接 ★
      // ★ ★★ 2026-12-27：★ 遍历所有同名页，取条目最多者；txt 要在 catch 可见 ★★
      let txt = "";
      const parts = [];
      let cursor = null;
      do {
        const url =
          "/blocks/" + pid + "/children?page_size=100" +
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
      txt = parts.join("");
      try {
        const obj0 = JSON.parse(txt);
        console.error("  [diag] 基线页 " + pid + " 解析成功 " + Object.keys(obj0).length + " 条 / 字符 " + txt.length);
        if (!best || Object.keys(obj0).length > Object.keys(best).length) best = obj0;
      } catch (e) {
        // ★ ★★★★ 【★ 2026-11-10 加：★ 内容重复时的容错 ★】★★★ ★
        // ★ ★★ 根因（★ 实测踩到 ★）：★★
        // ★ ★★   旧块没被真正清掉（★ 归档不生效 ★）→ ★ 每轮追加 → ★ 内容重复两遍 ★★
        // ★ ★★   → ★ JSON 变成 }{ → ★ 整体解析失败 → ★ ★基线全废★★ ★★
        // ★ ★★   → ★ 同步退回【本地旧文件】→ ★ 裁决拿到旧证据 → ★ ★「移了又回来」★★★ ★★
        // ★ ★★
        // ★ ★★ 修法：★ 逐块试拼（★ 找出能解析的那一段 ★）★★
        // ★ ★★ ★ 内容是「完整JSON + 完整JSON」★ → ★ 找到第二个 { 的位置 → ★ 取后面那段 ★★
        // ★ ★★ 【★ 2026-12-27：★ 碎片容错（兼容旧「内容重复」容错）★★ ★
        // ★ 旧块残留导致新旧碎片交错时，最后一份完整 JSON 在尾部
        // ★ 从第二个 '{' 起逐个试起点，第一个能解析且 ≥10 条的就是最完整的尾部 JSON
        let pos = txt.indexOf("{", 1);
        for (let k = 0; k < 10000 && pos >= 0; k++) {
          try {
            const obj = JSON.parse(txt.slice(pos));
            if (obj && Object.keys(obj).length >= 10) {
              console.error("  [warn] 基线尾部碎片容错（★ 取最后一段 ★）★ " +
                Object.keys(obj).length + " 条");
              if (!best || Object.keys(obj).length > Object.keys(best).length) best = obj;
              break;
            }
          } catch (e2) { /* 继续往后试 */ }
          pos = txt.indexOf("{", pos + 1);
        }
        /* ★ 这一页解析失败 → 继续找下一页 ★ */
      }
    }
    return best;
  } catch (e) {
    // ★ 读不到就用文件版的 ★
    console.error("  [warn] 从 Notion 读基线失败：" + String(e.message).slice(0, 300));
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
