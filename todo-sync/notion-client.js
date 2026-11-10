/**
 * Notion API 客户端 + 字段转换
 * ══════════════════════════════════════════════════════════════
 *  ★ 认证 ★
 *    Authorization: Bearer <token>
 *    Notion-Version: 2022-06-28
 *
 *  ★ 凭证 ★
 *    https://www.notion.so/my-integrations → New integration → 复制 Internal Integration Secret
 *    ★★ 必须把目标页面「Share → Invite」给这个 integration，否则它看不到任何数据 ★★
 *    存放：~/.config/notion/token  或环境变量 NOTION_TOKEN
 *
 *  ★ 硬限制（设计时必须考虑）★
 *    · 速率 ≈3 req/s（付费也提不上去）
 *    · 单页最多 100 个子块 / 单次请求最多 100 个块
 *    · 单段 rich_text 上限 2000 字符
 *    · 文件 URL 约 1 小时过期
 *    · 关联数据源（linked data sources）不支持
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

// ★ BASE 可被环境变量覆盖 —— 只给测试用（mock 服务）★
const BASE = (process.env.NOTION_API_BASE || "https://api.notion.com/v1").replace(/\/+$/, "");
const VERSION = "2022-06-28";
// ★ 2025-09-03 版（★ database / data_source 分离 ★）★★
const API_VERSION_V2 = "2025-09-03";
const MAX_BLOCKS_PER_REQUEST = 100;

// ── 凭证 ─────────────────────────────────────────────────
function loadToken() {
  const fromEnv = process.env.NOTION_TOKEN || process.env.NOTION_API_KEY;
  if (fromEnv) return fromEnv.trim();
  try {
    const p = path.join(os.homedir(), ".config", "notion", "token");
    return fs.readFileSync(p, "utf8").trim();
  } catch (e) {
    return "";
  }
}

function hasToken() {
  return !!loadToken();
}

// ── 限速器（3 req/s）─────────────────────────────────────
class RateLimiter {
  constructor(perSecond) {
    this.minInterval = 1000 / (perSecond || 3);
    this.last = 0;
  }
  async wait() {
    const now = Date.now();
    const gap = now - this.last;
    if (gap < this.minInterval) {
      await new Promise((r) => setTimeout(r, this.minInterval - gap));
    }
    this.last = Date.now();
  }
}
const limiter = new RateLimiter(3);

// ── 统一请求 ─────────────────────────────────────────────
/**
 * ★★★★★ ★★★★★ 【★ 2026-11-10 加了重试次数 ★★★★★★★★★★★
 * @param {Number} retryCount 已重试次数（内部调用）
 */
async function callApi(method, endpoint, body, apiVersion, retryCount) {
  const token = loadToken();
  if (!token) {
    throw new Error(
      "缺少 Notion token。请在 https://www.notion.so/my-integrations 创建，" +
        "并写入 ~/.config/notion/token 或设置环境变量 NOTION_TOKEN"
    );
  }
  await limiter.wait();

  const opts = {
    __retry: retryCount || 0,
    method: method,
    headers: {
      Authorization: "Bearer " + token,
      "Notion-Version": apiVersion || VERSION,
      "Content-Type": "application/json",
    },
  };
  // ★ ★ GET/HEAD 不能带 body，★ 且 null 也不能 stringify（★ 会变成 "null" 字符串 ★）★★
  // ★ ★ 症状：★ "Request with GET/HEAD method cannot have body." ★★
  const m = String(method || "").toUpperCase();
  if (body !== undefined && body !== null && m !== "GET" && m !== "HEAD") {
    opts.body = JSON.stringify(body);
  }

  const resp = await fetch(BASE + "/" + endpoint.replace(/^\/+/, ""), opts);
  const text = await resp.text();

  if (resp.status === 429) {
    // ★ ★★★★ 【★ 2026-11-10 修：★ 429 自动重试 ★】★★★ ★
    // ★ ★★
    // ★ ★★ 原因（★ 实测踩到 ★）：★★
    // ★ ★★   · Notion 的限流是【每分钟 N 次】★★ → ★ 密集同步必然触发 ★★
    // ★ ★★   · 原来 429 直接抛错 → ★ 整轮失败 → ★ exit 1 ★★
    // ★ ★★   · ★ 实测连挂 3 轮（★ 都是 429 ★）★★
    // ★ ★★
    // ★ ★★ 修法：★ 按 retry-after 等一会再重试 ★★
    // ★ ★★   · 最多重试 4 次 ★★ → ★ 累计可等约 2 分钟 ★★
    // ★ ★★   · 仍失败才抛错（★ 那才是真问题 ★）★★
    const retryAfter = parseInt(
      resp.headers.get("retry-after") || "3", 10
    ) || 3;
    if ((opts.__retry || 0) < 4) {
      opts.__retry = (opts.__retry || 0) + 1;
      const waitMs = Math.min(retryAfter, 30) * 1000 + 800;
      console.log(
        "  ⏳ Notion 限速（429）→ ★ 等 " + Math.ceil(waitMs / 1000) +
        " 秒后重试（★ 第 " + opts.__retry + "/4 次 ★）"
      );
      await new Promise((r) => setTimeout(r, waitMs));
      return callApi(method, endpoint, body, apiVersion, opts.__retry);
    }
    throw new Error(
      "Notion 触发限速（429），已重试 " + opts.__retry + " 次仍失败"
    );
  }
  if (!resp.ok) {
    let msg = text.slice(0, 400);
    try {
      const j = JSON.parse(text);
      msg = j.message || msg;
    } catch (e) {}
    throw new Error("Notion HTTP " + resp.status + "：" + msg);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error("响应不是 JSON：" + text.slice(0, 200));
  }
}

// ══════════════════════════════════════════════════════════════
//  数据源 ID 处理
//  ★ 契约里写的是 collection://xxx（网页 URL 形式），
//    但 API 要的是裸 UUID —— 必须剥掉前缀 ★
// ══════════════════════════════════════════════════════════════
function bareDataSourceId(id) {
  return String(id == null ? "" : id).replace(/^collection:\/\//, "").replace(/\s/g, "");
}

// ══════════════════════════════════════════════════════════════
//  字段转换（★ 省掉一层转换的核心 ★）
//  Obsidian frontmatter 字段名 严格对齐 Notion 属性名
// ══════════════════════════════════════════════════════════════

/** 复选框：true/false ↔ __YES__/__NO__ */
function toNotionCheckbox(v) {
  if (v === true) return "__YES__";
  if (v === false) return "__NO__";
  return null;
}
function fromNotionCheckbox(v) {
  return v === "__YES__" || v === true;
}

/**
 * 取 frontmatter 里的字段值
 * ★ 支持「本地别名」—— Notion 叫 Name，Obsidian 习惯叫 书名，两边都能用 ★
 */
function pickField(fm, def) {
  const name = def["本地别名"];
  if (name && fm[name] !== undefined && fm[name] !== null && fm[name] !== "") {
    return fm[name];
  }
  return fm[def["__名"]];
}

/**
 * frontmatter 对象 → Notion properties
 * @param {object} fm     frontmatter
 * @param {object} schema 契约里的「字段」定义
 */
function frontmatterToProperties(fm, schema) {
  const props = {};
  const fields = (schema && schema["字段"]) || {};

  for (const [name, def] of Object.entries(fields)) {
    def["__名"] = name;
    const raw = pickField(fm, def);
    if (raw === undefined || raw === null || raw === "") {
      // 必填的 title 兜底：给一个空标题对象，而不是字符串 ""
      if (def["类型"] === "标题") {
        props[name] = { title: [{ type: "text", plain_text: "", text: { content: "" } }] };
      }
      continue;
    }

    switch (def["类型"]) {
      case "标题":
        props[name] = { title: [{ type: "text", plain_text: String(raw), text: { content: String(raw) } }] };
        break;

      case "文本":
        props[name] = {
          rich_text: [{ type: "text", plain_text: String(raw), text: { content: String(raw) } }],
        };
        break;

      case "单选":
        props[name] = { select: { name: String(raw) } };
        break;

      case "多选": {
        const arr = Array.isArray(raw) ? raw : String(raw).split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
        props[name] = {
          multi_select: arr.map((s) => ({ name: String(s) })),
        };
        break;
      }

      case "状态":
        props[name] = { status: { name: String(raw) } };
        break;

      case "复选框":
        props[name] = { checkbox: raw === true || raw === "true" || raw === "__YES__" };
        break;

      case "网址":
        props[name] = { url: String(raw) };
        break;

      case "数字":
        props[name] = { number: Number(raw) };
        break;

      case "日期": {
        // ★ Notion 的日期属性是嵌套结构，不是扁平键 ★
        //   { "创建时间": { "date": { "start": "2026-10-30", "end": null } } }
        const s = String(raw).trim();
        const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
        props[name] = {
          date: {
            start: isDateOnly ? s : s.replace(" ", "T"),
            end: null,
          },
        };
        break;
      }

      default:
        // 未知类型 → 当文本处理，宁可保守
        props[name] = {
          rich_text: [{ type: "text", plain_text: String(raw), text: { content: String(raw) } }],
        };
    }
  }
  return props;
}

/**
 * Notion properties → frontmatter 对象
 * @param {object} props  Notion properties
 * @param {object} schema 契约里的「字段」定义
 */
function propertiesToFrontmatter(props, schema) {
  const fm = {};
  const fields = (schema && schema["字段"]) || {};

  for (const [name, def] of Object.entries(fields)) {
    const p = props[name];
    if (!p) continue;
    // ★ 有本地别名就用别名写回（Notion 的 Name → Obsidian 的 书名）★
    const key = def["本地别名"] || name;

    switch (def["类型"]) {
      case "标题":
        fm[key] = (p.title || []).map((t) => t.plain_text || (t.text && t.text.content) || "").join("");
        break;

      case "文本":
        fm[key] = (p.rich_text || []).map((t) => t.plain_text || (t.text && t.text.content) || "").join("");
        break;

      case "单选":
        fm[key] = p.select ? p.select.name : "";
        break;

      case "多选":
        fm[key] = (p.multi_select || []).map((s) => s.name);
        break;

      case "状态":
        fm[key] = p.status ? p.status.name : "";
        break;

      case "复选框":
        fm[key] = p.checkbox === true;
        break;

      case "网址":
        fm[key] = p.url || "";
        break;

      case "数字":
        fm[key] = typeof p.number === "number" ? p.number : null;
        break;

      case "日期": {
        // ★ 读的是嵌套结构 p.date.start ★
        const d = p.date;
        if (d && d.start) {
          fm[key] = d.end
            ? String(d.start) + " ~ " + String(d.end)
            : String(d.start);
        }
        break;
      }
    }
  }
  return fm;
}

// ══════════════════════════════════════════════════════════════
//  业务操作
// ══════════════════════════════════════════════════════════════

/** 查询数据源（数据库）里的行 */
async function queryDataSource(dataSourceId, filter) {
  const body = { page_size: 100 };
  if (filter) body.filter = filter;
  const r = await callApi("POST", "databases/" + bareDataSourceId(dataSourceId) + "/query", body);
  return r.results || [];
}

/**
 * 查询数据源里的行（★ 2025-09-03 版 data_sources 端点 ★）
 *
 * ★ 为什么需要这个：
 *   Notion 在 2025-09-03 把「数据库」拆成了 database + data_source。
 *   同一个库在新版是 data_source ID，★ 用旧版 databases/{id}/query 会 404 ★
 *   （★ 2026-11-08 实测踩到 ★）
 *
 * @param dataSourceId  可传 collection://xxx 或裸 UUID
 * @param filter        可选过滤器
 * @param pageSize      每页条数
 */
async function queryDataSourceV2(dataSourceId, filter, pageSize) {
  const body = { page_size: pageSize || 100 };
  if (filter) body.filter = filter;
  const r = await callApi(
    "POST",
    "data_sources/" + bareDataSourceId(dataSourceId) + "/query",
    body,
    API_VERSION_V2
  );
  return r.results || [];
}

/** 更新数据源的一个属性（★ 2025-09-03 版 ★） */
async function updateDataSource(dataSourceId, properties) {
  return callApi(
    "PATCH",
    "data_sources/" + bareDataSourceId(dataSourceId),
    { properties: properties },
    API_VERSION_V2
  );
}

/**
 * 在数据库里新建页面
 * ★ parent 用 database_id（2022-06-28 版本的写法）★
 */
async function createPage(dataSourceId, properties, content) {
  const body = {
    parent: { database_id: bareDataSourceId(dataSourceId) },
    properties: properties,
  };
  if (content && content.length) body.children = content.slice(0, MAX_BLOCKS_PER_REQUEST);
  const page = await callApi("POST", "pages", body);

  // 超过 100 个块 → 继续追加
  const rest = content ? content.slice(MAX_BLOCKS_PER_REQUEST) : [];
  if (rest.length) {
    for (let i = 0; i < rest.length; i += MAX_BLOCKS_PER_REQUEST) {
      await callApi("PATCH", "blocks/" + page.id + "/children", {
        children: rest.slice(i, i + MAX_BLOCKS_PER_REQUEST),
      });
    }
  }
  return page;
}

/** 更新页面属性 */
async function updatePage(pageId, properties) {
  return callApi("PATCH", "pages/" + pageId, { properties: properties });
}


/** 追加子块 */
async function appendBlock(pageId, blocks) {
  return callApi("PATCH", "blocks/" + pageId + "/children", { children: blocks });
}

/** 列出子块（分页） */
async function listBlockChildren(blockId) {
  const all = [];
  let cursor = null;
  let guard = 0;
  do {
    const r = await callApi(
      "GET",
      "blocks/" + blockId + "/children?page_size=100" + (cursor ? "&start_cursor=" + cursor : "")
    );
    all.push.apply(all, r.results || []);
    cursor = r.has_more ? r.next_cursor : null;
    guard++;
  } while (cursor && guard < 30);
  return all;
}

/**
 * ★ 清空页面的正文子块 ★
 * Notion 没有"整体替换正文"的接口，只能把旧的逐个删（in_trash），
 * 再追加新的。否则每次更新都会在旧正文后面叠加一份。
 */
async function clearBlockChildren(blockId) {
  const children = await listBlockChildren(blockId);
  for (const c of children) {
    await callApi("PATCH", "blocks/" + c.id, { archived: true });
  }
  return children.length;
}

/**
 * 用新内容替换页面正文
 */
async function replacePageContent(pageId, blocks) {
  await clearBlockChildren(pageId);
  if (!blocks || !blocks.length) return;
  for (let i = 0; i < blocks.length; i += MAX_BLOCKS_PER_REQUEST) {
    await callApi("PATCH", "blocks/" + pageId + "/children", {
      children: blocks.slice(i, i + MAX_BLOCKS_PER_REQUEST),
    });
  }
}

/** 获取页面（含属性） */
async function getPage(pageId) {
  return callApi("GET", "pages/" + pageId);
}

/**
 * ★ 归档（删除）页面 ★
 *
 * ★ ★★ 【★ 2026-11-10 改：★ 加 API 版本参数 + 支持回收站 ★】★★
 * ★ ★★ 原因（★ 实测踩到 ★）：★★
 * ★ ★★   · 默认版本调 pages/{id} → ★ 400 Invalid request URL ★★
 * ★ ★★   · 归档要用 2025-09-03 版本才生效 ★★
 * ★ ★★
 * ★ ★★ @param pageId 页面 ID
 * ★ ★★ @param trash   true = 移到回收站（★ 彻底移除 ★）
 * ★ ★★                false = 归档（★ 默认 ★ 更安全，★ 可恢复 ★）
 */
async function archivePage(pageId, trash) {
  const body = { archived: true };
  if (trash) body.in_trash = true;
  return callApi("PATCH", "pages/" + pageId, body, API_VERSION_V2);
}

/** 搜索 */
async function search(query, pageSize) {
  return callApi("POST", "search", {
    query: query || "",
    page_size: pageSize || 20,
  });
}

module.exports = {
  callApi,
  hasToken,
  loadToken,
  RateLimiter,
  bareDataSourceId,
  MAX_BLOCKS_PER_REQUEST,

  frontmatterToProperties,
  propertiesToFrontmatter,
  toNotionCheckbox,
  fromNotionCheckbox,

  queryDataSource,
  queryDataSourceV2,
  updateDataSource,
  createPage,
  updatePage,
  appendBlock,
  listBlockChildren,
  clearBlockChildren,
  replacePageContent,
  getPage,
  archivePage,
  search,
};
