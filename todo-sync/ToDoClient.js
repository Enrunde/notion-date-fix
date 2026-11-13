#!/usr/bin/env node
/**
 * ============================================================
 *  Microsoft To Do 客户端（★ Graph API 封装 ★）
 * ============================================================
 *  职责：
 *    ① 拿 access token（★ 含自动续期 ★）
 *    ② 读任务列表 / 读任务 / 建任务 / 改任务 / 删任务
 *    ③ 增量读（★ delta query，★ 省配额 ★）
 *
 *  ★ 凭据从 微软凭据.json 读（★ 由 微软授权.js 生成 ★）★★
 * ============================================================
 */

const fs = require("fs");
const path = require("path");
const https = require("https");

const GRAPH = "https://graph.microsoft.com/v1.0";
const AUTH = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";
const CLIENT_ID = "d3590ed6-52b3-4102-aeff-aad2292ab01c";
const SCOPES = "Tasks.ReadWrite offline_access";

const CRED_FILE = path.join(__dirname, "ms-credential.json");

class TodoClient {
  constructor(credFile) {
    this.credFile = credFile || CRED_FILE;
    this.cred = null;
    this._raw = null;
  }

  /**
   * ★★ 读凭据 ★★
   * ★ 优先级：★ 环境变量（★ 云端 GitHub Secret ★）→ 本地文件 ★
   */
  _load() {
    if (this.cred) return this.cred;

    // ★ 云端模式：★ 从环境变量拿 refresh token ★
    // ★ 只放 refresh token（★ 长期有效 ★），★ access token 每次现换 ★
    const envRefresh = process.env.MS_REFRESH_TOKEN;
    if (envRefresh) {
      this.cred = {
        refresh_token: envRefresh,
        access_token: null,
        expires_at: 0,
        client_id: process.env.MS_CLIENT_ID || CLIENT_ID,
      };
      return this.cred;
    }

    try {
      this.cred = JSON.parse(fs.readFileSync(this.credFile, "utf8"));
      return this.cred;
    } catch (e) {
      throw new Error(
        "未找到微软凭据（" + this.credFile + "）\n" +
        "请先运行 MSAuth.js 完成一次授权。"
      );
    }
  }

  /**
   * HTTP 请求（自动续期 + 401 重试一次 + 5xx/网络错误指数退避重试）
   *
   * ★ ★★★ 【★ 2026-11-13 加：★ 5xx 与网络错误的重试 ★】★★★ ★
   * ★ ★★ 背景（★ 实测踩到 ★）：★★
   * ★ ★★   · 2026-11-13 凌晨，★ Graph 的 /me/todo/lists 持续返回 HTTP 502 ★
   * ★ ★★     （★ 不带 token 时 0.42s 返回 401 ⇒ ★ 服务本身活着 ★
   * ★ ★★      ★ 带 token 的查询稳定 21.4s 后 502 ⇒ ★ ★ 查询后端卡死 ★★ ★★）★★
   * ★ ★★   · 原来只有 401 会重试 ⇒ ★ ★ 502 直接抛 ⇒ ★ 整轮 exit 1 ★★
   * ★ ★★   · ⇒ ★ 云端【自续链】每轮失败都触发下一轮 ⇒ ★ ★ 连挂 129 次 ★★★ ★★
   * ★ ★★   · ⇒ ★★ 整个上午同步完全瘫痪（★ 用户看到「两个应用数据不一致」）★★ ★★
   * ★ ★★ 修法：★ 5xx / 429 / 网络错误 ⇒ ★ 指数退避重试（★ 最多 4 次 ★）★★ ★
   * ★ ★★   · ★ 退避间隔：2s → 4s → 8s → 16s（★ 累计约 30s ★）★★
   * ★ ★★   · ★ ★ 4 次都失败才抛错（★ 那才是真需要人管 ★）★★ ★★
   * ★ ★★   · ★ ★★ 重要：★ 重试【必须在同一轮内】★★ ⇒ ★ 瞬时故障不会拖垮整轮 ★★
   */
  _req(method, apiPath, body, retry) {
    const self = this;
    // ★ ★★★ 【★ 2026-11-14 修：★ 401 分支与 5xx 重试的 retry 口径统一 ★】★★★ ★
    // ★ ★★ 原来：★ 401 分支判 `!retry` ★ ★ 而 5xx 重试传的是对象 {transient:n}（★ 真值 ★）★★
    // ★ ★★   ⇒ ★ 5xx 重试途中遇到 401 ⇒ ★ 不续期 token ⇒ ★ 整轮失败 ★★★ ★
    // ★ ★★ 现在：★ 用 authRetried 单独标记「是否已续期过」★★ ★ 与 transient 次数互不干扰 ★★
    // ★ ★★ （★ retry === true 是旧调用点 ★ → ★ 也视为已续期 ★）★★
    const authRetried = retry === true || (retry && retry.authRetried === true);
    const attempt = retry && retry.transient ? retry.transient : 0;
    return new Promise((resolve, reject) => {
      const c = self._load();
      const u = new URL(GRAPH + apiPath);
      const data = body ? JSON.stringify(body) : null;
      const headers = {
        Authorization: "Bearer " + c.access_token,
        Accept: "application/json",
      };
      if (data) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = Buffer.byteLength(data);
      }
      const req = https.request(
        {
          hostname: u.hostname,
          path: u.pathname + u.search,
          method: method,
          headers: headers,
          timeout: 30000,
        },
        async (res) => {
          let buf = "";
          res.on("data", (d) => (buf += d));
          res.on("end", async () => {
            let parsed = null;
            try {
              parsed = JSON.parse(buf);
            } catch (e) {
              /* 空响应（204）*/
            }
            // ★ 401 → 续期后重试一次 ★
            // ★ ★★ 2026-11-14 修：★ 判据从 !retry 改成 !authRetried ★
            // ★ ★★ 原因：★ 5xx 重试传的是对象（真值）★ → ★ 原来的 !retry 会漏掉 ★★
            if (res.statusCode === 401 && !authRetried) {
              try {
                await self.refresh();
                return resolve(await self._req(method, apiPath, body, {
                  transient: attempt,
                  authRetried: true,
                }));
              } catch (e) {
                return reject(e);
              }
            }            if (res.statusCode >= 400) {
              const msg = parsed && parsed.error
                ? parsed.error.message
                : buf.slice(0, 200);
              // ★ ★★★ 【★ 2026-11-13 新增：★ 5xx / 429 ⇒ 指数退避重试 ★】★★★ ★
              // ★ ★★ 背景见 _req 上面的注释（★ Graph 持续 502 ⇒ 129 连败 ★）★★ ★★
              // ★ ★★ 判据：★ 5xx（★ 502/503/504 ★）与 429（★ 限流 ★）★ 都是【可重试】的 ★★
              // ★ ★★   ★ ★ 4xx（★ 400/401/403/404 ★）★ 是【请求本身有问题】⇒ ★ 不重试 ★★
              const transient = res.statusCode >= 500 || res.statusCode === 429;
              // ★ ★★ 【★ 2026-11-13 调 ★】：★ 最多重试 3 次（★ 不是 4 ★）★★
              // ★ ★★   ★ 退避 2s → 4s → 8s（★ 累计 14s ★）★★
              // ★ ★★   ★ ★ 理由：★ 每轮整体耗时【必须】压住 ★ ★
              // ★ ★★   ★ ★ 原来 4 次 × (21s 超时 + 等待) ≈ 136s ⇒ ★ 整轮接近 workflow 超时 ★★★ ★★
              // ★ ★★   ★ ★ 现在 3 次 ≈ 3×21s + 14s ≈ 77s（★ 且瞬时故障 2s 内就恢复 ★）★★ ★★
              if (transient && attempt < 3) {
                const waitMs = Math.min(2000 * Math.pow(2, attempt), 8000);
                console.error(
                  "  ⏳ Graph 暂时性错误 HTTP " + res.statusCode +
                  " ⇒ ★ 等 " + Math.ceil(waitMs / 1000) + " 秒后重试（★ 第 " +
                  (attempt + 1) + "/3 次 ★）"
                );
                await new Promise((r) => setTimeout(r, waitMs));
                try {
                  resolve(await self._req(method, apiPath, body, {
                    transient: attempt + 1,
                    authRetried: authRetried,
                  }));
                } catch (e) {
                  reject(e);
                }
                return;
              }
              return reject(new Error("HTTP " + res.statusCode + ": " + msg));
            }
            resolve(parsed);
          });
        }
      );
      // ★ ★★★ 【★ 2026-11-13 新增：★ 网络错误也走退避重试 ★】★★★ ★
      // ★ ★★ 理由：★ 502 有时表现为连接被重置 / socket hang up ★★
      // ★ ★★   ★ ⇒ ★ 不重试 ⇒ ★ 整轮失败 ⇒ ★ 自续链继续撞墙 ★★★ ★★
      // ★ ★★ 2026-11-14 修：★ attempt / authRetried 已在 _req 开头算好 ★（★ 不在此重复取 ★）★★
      const retryOrFail = async (label) => {
        if (attempt < 3) {
          const waitMs = Math.min(2000 * Math.pow(2, attempt), 8000);
          console.error(
            "  ⏳ Graph " + label + " ⇒ ★ 等 " + Math.ceil(waitMs / 1000) +
            " 秒后重试（★ 第 " + (attempt + 1) + "/3 次 ★）"
          );
          await new Promise((r) => setTimeout(r, waitMs));
          try {
            resolve(await self._req(method, apiPath, body, {
              transient: attempt + 1,
              authRetried: authRetried,
            }));
          } catch (e) {
            reject(e);
          }
          return;
        }
        reject(new Error(label));
      };
      req.on("error", (e) => {
        retryOrFail("网络错误：" + String(e && e.message ? e.message : e));
      });
      req.on("timeout", () => {
        req.destroy();
        retryOrFail("请求超时：" + apiPath);
      });
      if (data) req.write(data);
      req.end();
    });
  }

  /** 换 access token */
  async refresh() {
    const c = this._load();
    if (!c.refresh_token) throw new Error("没有 refresh_token，无法续期");
    const body = new URLSearchParams({
      client_id: c.client_id || CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: c.refresh_token,
      scope: SCOPES,
    }).toString();

    const r = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: "login.microsoftonline.com",
          path: "/consumers/oauth2/v2.0/token",
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "Content-Length": Buffer.byteLength(body),
          },
          timeout: 30000,
        },
        (res) => {
          let b = "";
          res.on("data", (d) => (b += d));
          res.on("end", () => {
            try {
              resolve(JSON.parse(b));
            } catch (e) {
              reject(new Error("续期响应异常"));
            }
          });
        }
      );
      req.on("error", reject);
      req.on("timeout", () => {
        req.destroy();
        reject(new Error("续期请求超时"));
      });
      req.write(body);
      req.end();
    });

    if (!r.access_token) {
      throw new Error(
        "续期失败：" + (r.error_description || r.error || "未知错误") +
        "\n请重新运行 微软授权.js 授权一次。"
      );
    }
    c.access_token = r.access_token;
    c.expires_at = Date.now() + (r.expires_in || 3600) * 1000;
    if (r.refresh_token) c.refresh_token = r.refresh_token;
    // ★ 云端模式：★ 只更新内存，★ 不写盘（★ 避免和基线文件混在一起 ★）★★
    if (!process.env.MS_REFRESH_TOKEN) {
      fs.writeFileSync(this.credFile, JSON.stringify(c, null, 2), "utf8");
    }
    return c;
  }

  /** 确保 token 有效（★ 快过期就提前续 ★） */
  async ensureToken() {
    const c = this._load();
    if (!c.access_token) return this.refresh();
    if (c.expires_at && Date.now() > c.expires_at - 60000) return this.refresh();
    return c;
  }

  // ══════════════════════════════════
  // ★ 任务列表 ★
  // ══════════════════════════════════

  /** 列出所有任务列表 */
  async lists() {
    await this.ensureToken();
    const r = await this._req("GET", "/me/todo/lists?$top=100");
    return r.value || [];
  }

  /** 按名字找列表（★ 找不到返回 null ★） */
  async findList(name) {
    const ls = await this.lists();
    if (!name) return ls.find((l) => l.displayName === "Tasks") || ls[0] || null;
    return ls.find((l) => l.displayName === name) || null;
  }

  // ══════════════════════════════════
  // ★ 任务 ★
  // ══════════════════════════════════

  /** 列出某列表的所有任务（★ 分页全拉 ★） */
  async tasks(listId) {
    await this.ensureToken();
    const out = [];
    let path = "/me/todo/lists/" + encodeURIComponent(listId) + "/tasks?$top=100";
    while (path) {
      const r = await this._req("GET", path);
      out.push(...(r.value || []));
      path = r["@odata.nextLink"]
        ? r["@odata.nextLink"].replace(GRAPH, "")
        : null;
    }
    return out;
  }

  /**
   * ★ 增量读（★ delta query ★）
   * ★ 首次调用返回全量 + deltaLink，★ 之后只返回变化 ★
   * @returns { tasks, deltaLink, removed }
   */
  async delta(listId, prevDeltaLink) {
    await this.ensureToken();
    const out = [];
    const removed = [];
    let deltaLink = null;
    let path = prevDeltaLink
      ? prevDeltaLink
      : "/me/todo/lists/" + encodeURIComponent(listId) +
        "/tasks/delta?$top=100&$select=id,title,status,importance,dueDateTime,startDateTime,body,createdDateTime,lastModifiedDateTime,isReminderOn,reminderDateTime,recurrence";
    while (path) {
      const r = await this._req("GET", path);
      for (const t of r.value || []) {
        if (t["@removed"]) removed.push(t.id);
        else out.push(t);
      }
      if (r["@odata.deltaLink"]) {
        deltaLink = r["@odata.deltaLink"];
        break;
      }
      path = r["@odata.nextLink"]
        ? r["@odata.nextLink"].replace(GRAPH, "")
        : null;
    }
    return { tasks: out, deltaLink, removed };
  }

  /** 创建任务 */
  async createTask(listId, task) {
    await this.ensureToken();
    const r = await this._req(
      "POST",
      "/me/todo/lists/" + encodeURIComponent(listId) + "/tasks",
      task
    );
    return r;
  }

  /** 更新任务 */
  async updateTask(listId, taskId, patch) {
    await this.ensureToken();
    const r = await this._req(
      "PATCH",
      "/me/todo/lists/" + encodeURIComponent(listId) +
        "/tasks/" + encTaskId(taskId),
      patch
    );
    return r;
  }

  /** 删除任务 */
  /**
   * ★★ 把任务移到另一个列表 ★★
   * ★
   * ★ ★★ Graph 【没有】移动任务的端点 ★★（★ POST /lists/{B}/tasks/{id} → 404 ★）★★
   * ★ ★ 而且文档明说：★ "id 在任务被移动时会变" ★★
   * ★ ⇒ ★ 只能【新建 + 迁移清单项 + 删旧】★★
   * ★
   * ★ ★ 顺序很重要：★ 先建新的、★ 再删旧的 ★★
   * ★ ★ 万一中途失败，★ 旧任务还在（★ 最多多一条，★ 不会丢数据 ★）★★
   * ★
   * @param fromListId 源列表 ID
   * @param taskId     任务 ID
   * @param toListId   目标列表 ID
   * @returns { ok, newTask, movedItems } 或 { ok:false, error }
   */
  async moveTask(fromListId, taskId, toListId) {
    await this.ensureToken();
    if (fromListId === toListId) {
      return { ok: true, newTask: null, movedItems: 0, skipped: "同一列表" };
    }
    try {
      // ① 读源任务的全部字段
      const src = await this._req(
        "GET",
        "/me/todo/lists/" + encodeURIComponent(fromListId) +
          "/tasks/" + encTaskId(taskId)
      );
      // ② 读清单项（★ 要一起搬过去 ★）★★
      let items = [];
      try {
        items = await this.checklistItems(fromListId, taskId);
      } catch (e) {
        /* 没有清单项就算了 */
      }

      // ③ 在目标列表建新任务（★ 只带可写字段 ★）★★
      const payload = { title: src.title || "" };
      if (src.status) payload.status = src.status;
      if (src.importance) payload.importance = src.importance;
      // ★ ★★ 【★ 关键：★ dueDateTime 必须【重新算】★】★★
      // ★ ★ Graph 的硬规则：★ "POST/PATCH 始终忽略 dueDateTime 的时间部分"★★
      // ★ ★ ★ 而 Graph 存的是 UTC（★ 日期部分已经是【北京时间的昨天】★★）★★★
      // ★ ★ ★ 原样传回 → ★ Graph 又按 UTC 解释日期 → ★★ 退一天 ★★
      // ★ ★ ⇒ ★ 先把 UTC 值换成【北京时间日期】，★ 再按北京时间写回去 ★★
      if (src.dueDateTime) {
        const bjDay = utcToBeijingDate(src.dueDateTime.dateTime);
        payload.dueDateTime = {
          dateTime: bjDay + "T12:00:00",
          timeZone: "China Standard Time",
        };
      }
      if (src.reminderDateTime) {
        payload.reminderDateTime = src.reminderDateTime;
        payload.isReminderOn = src.isReminderOn !== false;
      }
      const created = await this.createTask(toListId, payload);

      // ④ 迁移清单项（★ 保留勾选状态 ★）★★
      let moved = 0;
      for (const it of items) {
        try {
          await this.addChecklistItem(
            toListId,
            created.id,
            it.title || it.displayName || "",
            !!it.isChecked
          );
          moved++;
        } catch (e) {
          /* 单个失败不致命 */
        }
      }

      // ⑤ 删旧任务（★ 最后一步 ★）★★
      await this.deleteTask(fromListId, taskId);

      return { ok: true, newTask: created, movedItems: moved };
    } catch (e) {
      return {
        ok: false,
        error: String(e && e.message ? e.message : e).slice(0, 200),
      };
    }
  }

  async deleteTask(listId, taskId) {
    await this.ensureToken();
    await this._req(
      "DELETE",
      "/me/todo/lists/" + encodeURIComponent(listId) +
        "/tasks/" + encTaskId(taskId)
    );
    return true;
  }

  // ══════════════════════════════════
  // ★ 清单项（★ 子任务 ★）
  // ══════════════════════════════════
  // ★ ★★ Notion 正文里的 to_do 块 ↔ To Do 的 checklistItems ★★
  // ★ ★★ To Do 原生支持清单项，★ 不用把子任务拆成独立任务 ★★

  /** 读某任务的清单项 */
  async checklistItems(listId, taskId) {
    await this.ensureToken();
    const out = [];
    let path =
      "/me/todo/lists/" + encodeURIComponent(listId) +
      "/tasks/" + encTaskId(taskId) + "/checklistItems";
    while (path) {
      const r = await this._req("GET", path);
      out.push(...(r.value || []));
      path = r["@odata.nextLink"]
        ? r["@odata.nextLink"].replace(GRAPH, "")
        : null;
    }
    // ★ ★★ 兼容：★ Graph 的清单项文本字段叫 displayName，★ 但有的接口返回 title ★★
    // ★ 统一转成 title，★ 下游就不用管了 ★★
    for (const it of out) {
      if (!it.title && it.displayName) it.title = it.displayName;
    }
    return out;
  }

  /** 加一个清单项 */
  async addChecklistItem(listId, taskId, title, isChecked) {
    await this.ensureToken();
    // ★ ★★ 字段名是 displayName（★ 不是 title ★）★★
    // ★ Graph 的 checklistItem 用 displayName，★ 用 title 会报：★★
    // ★   "The property 'displayName' is required when creating a checklist item" ★★
    const body = { displayName: title };
    if (isChecked !== undefined && isChecked !== null) {
      body.isChecked = !!isChecked;
    }
    return await this._req(
      "POST",
      "/me/todo/lists/" + encodeURIComponent(listId) +
        "/tasks/" + encTaskId(taskId) + "/checklistItems",
      body
    );
  }

  /** 改一个清单项（★ 主要是改勾选状态 ★） */
  async updateChecklistItem(listId, taskId, itemId, patch) {
    await this.ensureToken();
    return await this._req(
      "PATCH",
      "/me/todo/lists/" + encodeURIComponent(listId) +
        "/tasks/" + encTaskId(taskId) +
        "/checklistItems/" + encodeURIComponent(itemId),
      patch
    );
  }

  /** 删一个清单项 */
  async deleteChecklistItem(listId, taskId, itemId) {
    await this.ensureToken();
    return await this._req(
      "DELETE",
      "/me/todo/lists/" + encodeURIComponent(listId) +
        "/tasks/" + encTaskId(taskId) +
        "/checklistItems/" + encodeURIComponent(itemId)
    );
  }
}

/**
 * ★★ Graph 的 UTC 时间串 → 北京时间日期 ★★
 * ★
 * ★ Graph 存 dueDateTime 时按【指定时区的午夜】转成 UTC，★ 只存日期 ★
 * ★ ★ 所以读回来的 UTC 串，★ 它的日期部分【比北京时间早一天】★★
 * ★ ★ ⇒ ★ 要拿回北京日期，★ 得先加 8 小时再取日期 ★★
 * ★
 * @param s Graph 的 dateTime（★ UTC，★ 不带 Z ★）
 * @returns {String} "YYYY-MM-DD"（★ 北京时间日期 ★）
 */
function utcToBeijingDate(s) {
  if (!s) return "";
  const m = String(s).match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/);
  if (!m) return String(s).slice(0, 10);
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
 * ★★ 任务 ID 的 URL 编码 ★★
 * ★
 * ★ Graph 的 taskId 末尾带 "="（★ 如 ...AAAA== ★）★★
 * ★ 用 encodeURIComponent 会变成 "%3D"（★ Graph 接受但【删错对象】★★）
 * ★ ⇒ ★ 只编码真正需要编码的字符，★ 保留 "=" ★
 * ★
 * @param id 任务 ID
 * @returns {String} 可安全放进 URL 路径的 ID
 */
function encTaskId(id) {
  return encodeURIComponent(String(id == null ? "" : id)).replace(/%3D/g, "=");
}

module.exports = { TodoClient, encTaskId, utcToBeijingDate, GRAPH, CRED_FILE };
