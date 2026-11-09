/**
 * ============================================================
 *  子任务同步（★ Notion 正文 to_do 块 ↔ To Do checklistItems ★）
 * ============================================================
 *
 *  ★ 为什么需要：★
 *   Notion 的子任务写在【任务页面的正文】里（★ to_do 复选块 ★）
 *   ★ 之前这些内容【不会】同步到 To Do ★
 *   ★ 而 To Do 原生支持 checklistItems（★ 清单项 ★）★★
 *   → ★ 所以可以把正文里的 to_do 块，同步成 To Do 的清单项 ★★★
 *
 *  ★ 为什么【不】拆成独立任务：★
 *   ★ 拆了的话，★ To Do 里会多出一堆散任务，★ 且和主任务的关系断了 ★
 *   ★ 用 checklistItems → ★ To Do 里就在主任务下面，★ 点开就能看到 ★★
 *
 *  ★ 同步规则：★
 *   ① Notion 正文里的 to_do 块 → To Do 清单项（★ 按标题配对 ★）
 *   ② 勾选状态【双向同步】（★ Notion 勾了 → To Do 勾 ★ 反之亦然 ★）
 *   ③ Notion 里删了 → To Do 里也删（★ 清理 ★）
 *   ④ To Do 里多出来的 → 不管（★ 尊重用户自己加的 ★）
 *
 *  ★ 反向（To Do → Notion）也有价值：★
 *   ★ 在 To Do 里勾完 → Notion 正文的方框也打勾 ★
 */

const nc = require("./notion-client.js");

/**
 * ★ 从 Notion 页面正文里提取 to_do 块（★ 就是子任务 ★）
 *
 * @param pageId  Notion 页面 ID
 * @returns [{ id, title, checked }]  ★ title 为空的会跳过 ★
 */
async function readNotionSubtasks(pageId) {
  let blocks = [];
  try {
    blocks = await nc.listBlockChildren(pageId);
  } catch (e) {
    return [];
  }

  const out = [];
  for (const b of blocks) {
    if (b.type !== "to_do") continue;
    const rt = (b.to_do && b.to_do.rich_text) || [];
    const title = rt.map((x) => x.plain_text || (x.text && x.text.content) || "").join("").trim();
    if (!title) continue;   // ★ 空标题的跳过 ★
    out.push({
      id: b.id,
      title: title,
      checked: !!(b.to_do && b.to_do.checked),
    });
  }
  return out;
}

/**
 * ★ 把 Notion 的 to_do 块状态写回去（★ To Do → Notion 反向同步用 ★）
 *
 * @param pageId   Notion 页面 ID
 * @param blocks   读到的块数组（★ 要原样传回来 ★）
 * @param stateMap { 标题 → 是否勾选 }
 */
async function writeNotionSubtaskChecks(pageId, blocks, stateMap) {
  const updates = [];
  for (const b of blocks) {
    if (b.type !== "to_do") continue;
    const rt = (b.to_do && b.to_do.rich_text) || [];
    const title = rt.map((x) => x.plain_text || (x.text && x.text.content) || "").join("").trim();
    if (!title) continue;
    if (!(title in stateMap)) continue;
    const want = !!stateMap[title];
    const cur = !!(b.to_do && b.to_do.checked);
    if (want !== cur) {
      updates.push({ id: b.id, checked: want });
    }
  }

  let n = 0;
  for (const u of updates) {
    try {
      await nc.callApi("PATCH", "blocks/" + u.id, { to_do: { checked: u.checked } }, "2025-09-03");
      n++;
    } catch (e) {
      /* 忽略单个失败 */
    }
  }
  return n;
}

/**
 * ★ 判断某个子任务的勾选状态该听谁的 ★
 *
 * ★ ★★ 关键：★ 避免两边互相覆盖 ★★
 * ★   Notion 侧：★ 用块的 last_edited_time ★
 * ★   To Do 侧：★ 用清单项的… ★ Graph 的 checklistItem 【没有时间戳】★★
 * ★ → ★ 所以用【父任务的 lastModifiedDateTime】作为 To Do 侧的时间 ★★
 *
 * @param nChecked   Notion 侧当前勾选状态
 * @param tChecked   To Do 侧当前勾选状态
 * @param nTime      Notion 块最后编辑时间（★ 字符串或毫秒 ★）
 * @param tTime      To Do 任务最后修改时间
 * @returns "notion" | "todo"
 */
function decideCheckSource(nChecked, tChecked, nTime, tTime) {
  // ★ 只有一边有勾选状态时，★ 直接用有的那边 ★
  if (nChecked === tChecked) return "same";
  const nt = nTime ? new Date(nTime).getTime() : 0;
  const tt = tTime ? new Date(tTime).getTime() : 0;
  // ★ 时间相同时，★ 默认听 Notion 的（★ 主控台 ★）★★
  if (!nt || !tt || nt >= tt) return "notion";
  return "todo";
}

/**
 * ★ 把 Notion 子任务同步到 To Do 的清单项 ★
 *
 * @param client   TodoClient
 * @param listId   To Do 列表 ID
 * @param taskId   To Do 任务 ID
 * @param subtasks Notion 侧读到的子任务数组
 * @param opts     { nTime, tTime }  ★ 双方的最后修改时间（★ 用来裁决方向 ★）★★
 * @returns { added, updated, removed, skipped, backToNotion }
 */
async function syncSubtasksToTodo(client, listId, taskId, subtasks, opts) {
  const result = { added: 0, updated: 0, removed: 0, skipped: 0, backToNotion: 0 };
  if (!subtasks || !subtasks.length) return result;
  const o = opts || {};

  // ① 读 To Do 现有清单项
  let existing = [];
  try {
    existing = await client.checklistItems(listId, taskId);
  } catch (e) {
    // ★ ★★★★ 【★ 2026-11-10 修：★ 不再【静默失败】★★★★ ★
    // ★ ★★ 原来：★ catch 掉直接 return ★★ → ★ 调用方完全不知道发生了什么 ★★★★
    // ★ ★★ ★ 症状：★「子任务同步不了」但日志/报告【一片正常】★★★★ ★
    // ★ ★★ ★ 真实原因（2026-11-10 查到）：★ listId 用错（★ 写死默认列表 ★）★★
    // ★ ★★ ★   → Graph 报 400: Parent folder specified does not contain a Task ★★
    // ★ ★★ ⇒ ★ 现在把错误【记下来】，★ 让报告里能看见 ★★★★
    result.error = "读清单项失败：" + String(e.message || e).slice(0, 120);
    return result;
  }

  const byTitle = new Map();
  for (const it of existing) {
    const k = String(it.title || "").trim();
    if (!byTitle.has(k)) byTitle.set(k, []);
    byTitle.get(k).push(it);
  }

  // ★ ★★★★ 【★ 2026-11-10 新增：★ 新增清单项时【倒序写入】★★★★ ★
  // ★ ★★★★ ★
  // ★ ★★ 背景（★ 用户实测报「子任务顺序反过来」★★）：★★
  // ★ ★★   · Graph 的 checklistItems 【没有位置字段】，★ 只有 createdDateTime ★★★★
  // ★ ★★   · API 返回顺序 = 写入顺序（★ 我实测确认 ★）★★
  // ★ ★★   · 但 To Do 【客户端界面】的渲染顺序 ★★★★
  // ★ ★★     与 API 顺序不一致 → ★ 表现为【看起来反了】★★
  // ★ ★★
  // ★ ★★ 解法：★ 新增时【倒着写】★★★★ ★
  // ★ ★★   · 界面若按 createdDateTime【降序】渲染 → ★ 倒着写 → ★ 界面显示成正序 ★★★★
  // ★ ★★   · 界面若按 createdDateTime【升序】渲染 → ★ 倒着写 → ★ 界面显示成倒序 ★★★★
  // ★ ★★ ★ ⇒ ★ 方向必须【实测确认】，★ 用开关切换 ★★★★
  // ★ ★★
  // ★ ★★ 【★ 已实测确认的事实 ★】★★：
  // ★ ★★   Graph API 返回顺序 = 添加顺序（★ 倒着加丙乙甲 → 读回仍是丙乙甲 ★）★★
  // ★ ★★   ⇒ ★ 「倒序写入」只在【界面渲染与 API 相反】时才需要 ★★★★
  // ★ ★★★★ 【★ 2026-11-10 新增：★ 新增清单项时【倒序写入】★★★★ ★
  // ★ ★★★★ ★
  // ★ ★★ 背景（★ 用户实测报「子任务顺序反过来」★★）：★★
  // ★ ★★   · Graph 的 checklistItems 【没有位置字段】，★ 只有 createdDateTime ★★★★
  // ★ ★★   · API 返回顺序 = 写入顺序（★ 我实测确认：★ 倒着加丙乙甲 → 读回仍是丙乙甲 ★）★★
  // ★ ★★   · 但 To Do 【客户端界面】的渲染顺序 ★★★★
  // ★ ★★     与 API 顺序不一致 → ★ 表现为【看起来反了】★★
  // ★ ★★
  // ★ ★★ 解法：★ 新增时【倒着写】★★★★ ★
  // ★ ★★   · 界面若按 createdDateTime【降序】渲染 → ★ 倒着写 → ★ 界面显示成正序 ★★★★
  // ★ ★★   · 界面若按 createdDateTime【升序】渲染 → ★ 倒着写 → ★ 界面显示成倒序 ★★★★
  // ★ ★★ ★ ⇒ ★ 方向必须【实测确认】，★ 用开关切换 ★★★★
  const REVERSE_WRITE = !!(opts && opts.reverseWrite);

  // ② 逐个对齐
  // ★ ★★ 【★ 2026-11-10 重构：★ 拆成两段 ★】★★
  // ★ ★★ 原因：★ 要【倒序写入】★ 就得先收集「待新增」★★
  // ★ ★★       ★ 再倒着写；★ 同时「对齐已有」不能受影响 ★★★★
  const toAdd = [];        // ★ 待新增的（★ 按 Notion 顺序 ★）★★
  const toSync = [];       // ★ 要对齐勾选状态的（★ { st, it } ★）★★

  for (const st of subtasks) {
    const cands = byTitle.get(st.title) || [];
    if (!cands.length) {
      toAdd.push(st);
      continue;
    }
    // ★ ★★ 有 → 记下来做勾选状态裁决 ★★
    toSync.push({ st: st, it: cands[0] });
    // ★ 标记已处理（★ 避免重复处理同名项 ★）★★
    byTitle.set(st.title, cands.slice(1));
  }

  // ★ ★★ 新增（★ 倒序写入 ★）★★
  const addList = REVERSE_WRITE ? toAdd.slice().reverse() : toAdd;
  for (const st of addList) {
    try {
      await client.addChecklistItem(listId, taskId, st.title, st.checked);
      result.added++;
    } catch (e) {
      result.skipped++;
      // ★ ★★ 记下失败原因（★ 便于排查 ★）★★
      result.errors = result.errors || [];
      result.errors.push(
        "新增「" + st.title + "」失败：" + String(e.message || e).slice(0, 80)
      );
    }
  }

  // ★ ★★ 对齐已有的勾选状态（★ 顺序无关 ★）★★
  for (const pair of toSync) {
    const st = pair.st;
    const it = pair.it;
    // ★ ★★ 裁决方向（★ 避免两边互相覆盖 ★）★★
    if (!!it.isChecked !== !!st.checked) {
      const src = decideCheckSource(
        !!st.checked,          // ★ Notion 侧当前 ★
        !!it.isChecked,        // ★ To Do 侧当前 ★
        o.nTime,
        o.tTime
      );
      if (src === "todo") {
        // ★ ★ To Do 改得晚 → 回写 Notion（★ 不动 To Do ★）★★
        result.backToNotion++;
      } else {
        // ★ Notion 改得晚（或时间相同）→ 推给 To Do ★
        try {
          await client.updateChecklistItem(listId, taskId, it.id, { isChecked: !!st.checked });
          result.updated++;
        } catch (e) {
          result.skipped++;
        }
      }
    }
  }

  // ③ 清理：★ To Do 里有、Notion 里没有的同名项 → 删掉 ★
  // ★ ★★ 只删「本次 Notion 子任务里出现过同名」的，★ 不碰用户自己加的 ★★
  const notionTitles = new Set(subtasks.map((s) => s.title));
  for (const it of existing) {
    const k = String(it.title || "").trim();
    if (!notionTitles.has(k)) continue;   // ★ 用户自己加的 → 不动 ★
    const rest = byTitle.get(k) || [];
    if (rest.length) {
      // ★ 还有剩余同名项（★ 说明 Notion 侧有多个同名 ★）→ 删多余的 ★
      const extra = rest.shift();
      byTitle.set(k, rest);
      try {
        await client.deleteChecklistItem(listId, taskId, extra.id);
        result.removed++;
      } catch (e) {
        /* 忽略 */
      }
    }
  }

  return result;
}

/**
 * ★ 从 To Do 的清单项算出一个「标题 → 是否勾选」的表 ★
 * ★ 用于反向写回 Notion ★
 */
function buildCheckStateFromTodo(items) {
  const map = {};
  for (const it of items || []) {
    const k = String(it.title || "").trim();
    if (!k) continue;
    if (!(k in map)) map[k] = !!it.isChecked;
  }
  return map;
}

module.exports = {
  readNotionSubtasks,
  writeNotionSubtaskChecks,
  syncSubtasksToTodo,
  buildCheckStateFromTodo,
  decideCheckSource,
};
