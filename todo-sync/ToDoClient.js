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

  /** HTTP 请求（自动续期 + 401 重试一次） */
  _req(method, apiPath, body, retry) {
    const self = this;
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
            if (res.statusCode === 401 && !retry) {
              try {
                await self.refresh();
                return resolve(await self._req(method, apiPath, body, true));
              } catch (e) {
                return reject(e);
              }
            }
            if (res.statusCode >= 400) {
              const msg = parsed && parsed.error
                ? parsed.error.message
                : buf.slice(0, 200);
              return reject(new Error("HTTP " + res.statusCode + ": " + msg));
            }
            resolve(parsed);
          });
        }
      );
      req.on("error", reject);
      req.on("timeout", () => {
        req.destroy();
        reject(new Error("请求超时：" + apiPath));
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
        "/tasks/" + encodeURIComponent(taskId),
      patch
    );
    return r;
  }

  /** 删除任务 */
  async deleteTask(listId, taskId) {
    await this.ensureToken();
    await this._req(
      "DELETE",
      "/me/todo/lists/" + encodeURIComponent(listId) +
        "/tasks/" + encodeURIComponent(taskId)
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
      "/tasks/" + encodeURIComponent(taskId) + "/checklistItems";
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
        "/tasks/" + encodeURIComponent(taskId) + "/checklistItems",
      body
    );
  }

  /** 改一个清单项（★ 主要是改勾选状态 ★） */
  async updateChecklistItem(listId, taskId, itemId, patch) {
    await this.ensureToken();
    return await this._req(
      "PATCH",
      "/me/todo/lists/" + encodeURIComponent(listId) +
        "/tasks/" + encodeURIComponent(taskId) +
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
        "/tasks/" + encodeURIComponent(taskId) +
        "/checklistItems/" + encodeURIComponent(itemId)
    );
  }
}

module.exports = { TodoClient, GRAPH, CRED_FILE };
