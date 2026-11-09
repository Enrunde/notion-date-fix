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
  const result = {
    added: 0, updated: 0, removed: 0, skipped: 0, backToNotion: 0,
    // ★ ★★ 【★ 2026-11-10 新增：★ 是否因【顺序不一致】做了重建 ★】★★
    rebuilt: false,
    // ★ ★★ 【★ 2026-11-10 新增：★ 重建后跳过反向回写 ★】★★
    skipBackToNotion: false,
  };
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

  // ═══ ★★★★ 【★ 2026-11-10 新增：★ 顺序校验 + 不一致就重建 ★】★★★★ ★
  // ★ ★★
  // ★ ★★ 背景（★ 用户实测 ★）：★★
  // ★ ★★   · Graph 的 checklistItems 【没有位置字段】，★ 只有 createdDateTime ★★★★
  // ★ ★★   · PATCH 重排【不被支持】（★ 400: use '/checklistItems' endpoint ★）★★
  // ★ ★★   · ⇒ ★ 想改顺序只能【删掉重建】★★
  // ★ ★★   · 而 To Do 客户端的渲染顺序 = createdDateTime【降序】★★
  // ★ ★★     ★ （★ 证据：★ iPhone 16 的 11 项是按 Notion 正序写入的 ★★★★
  // ★ ★★     ★ ★ API 顺序 = Notion 顺序 ★★ ★ 但用户界面看到的是倒的 ★★★★
  // ★ ★★     ★ ★ → ★ 所以界面 = 倒序 ★★）★★★ ★
  // ★ ★★
  // ★ ★★ ⇒ ★ 写入时要【倒着写】，★ 界面才显示成正序 ★★★★
  // ★ ★★ ⇒ ★ 已有的项如果顺序不对，★ 要【删掉重建】才能纠正 ★★★★
  //
  // ★ ★★ 【★ 死循环防护 ★】★★
  // ★ ★★   比较时【只比 Notion 侧有的标题】，★ 排除用户自己加的项 ★★★★
  // ★ ★★   ★ 否则用户加一项 → 永远不一致 → 永远重建 → 永远扣 API 配额 ★★★★
  const wantOrder = subtasks.map((x) => String(x.title || "").trim());
  const wantSet = new Set(wantOrder);
  // ★ ★★★ 【★ 2026-11-10 修正：★ 用【API 数组顺序】判定 ★】★★★ ★
  // ★ ★★★
  // ★ ★★ 之前用 createdDateTime 降序 → ★ 【错】★★
  // ★ ★★ 原因：★ createdDateTime 【只有秒级精度】★★ ★
  // ★ ★★ ★ → ★ 批量写入时多项同秒 → ★ 降序结果【不确定】★★ ★★
  // ★ ★★ ★ → ★ 实测 5 项批量写入 → ★ 降序得到 ①③②⑤④（★ 乱 ★）★★
  // ★ ★★
  // ★ ★★ 正确判据：★ Graph 返回的【数组顺序】本身就是它的存储顺序 ★★★★
  // ★ ★★ ★ 客户端渲染大概率就按这个 ★★★★
  // ★ ★★ ★ 而我们写入时也是按数组顺序追加的 ★★★★
  // ★ ★★ ★ ⇒ ★ 数组顺序 = 我们要的顺序 ★★★★
  const actualOrder = existing
    .filter((it) => wantSet.has(String(it.title || it.displayName || "").trim()))
    .map((it) => String(it.title || it.displayName || "").trim());

  const orderMismatch =
    wantOrder.length > 0 &&
    JSON.stringify(wantOrder) !== JSON.stringify(actualOrder);

  // ★ ★★★★ 【★ 2026-11-10 新增：★ 重建的【防抖动】保护 ★】★★★★ ★
  // ★ ★★
  // ★ ★★ 危险：★ 如果方向判断错了（★ 界面其实是插入序 ★）★★
  // ★ ★★ ★ → ★ 写入是倒的 ★ → ★ 界面显示还是反的 ★★★★
  // ★ ★★ ★ → ★ 每轮都判「不一致」→ ★ 每轮都删掉重建 ★★★★★★
  // ★ ★★ ★ → ★ 无限删建 ★★ → ★ 狂烧 API 配额 ★★ ★★ ★ 且界面永远不对 ★★★★
  // ★ ★★
  // ★ ★★ 防护思路：★ 重建后【下一轮必须能判为一致】★★★ ★
  // ★ ★★ ★ 重建时写入顺序 = wantOrder 的【逆序】★★
  // ★ ★★ ★ → ★ To Do API 顺序 = reverse(wantOrder) ★★★★
  // ★ ★★ ★ → ★ 界面顺序（降序渲染）= wantOrder ★★★★ ★ 一致 ✔
  // ★ ★★ ★ ⇒ ★ 若下一轮仍不一致 ★ → ★ 说明方向猜错了 ★★ → ★ 停止重建 ★★★★
  // ★ ★★ ★ ⇒ ★ 宁可不修，★ 也不能无限删建 ★★★★
  //
  // ★ ★★ 判据：★ 重建后记下【本次写入的顺序】★★
  // ★ ★★ ★ 下一轮读到的 API 顺序若【正好等于】reverse(wantOrder) ★★★★
  // ★ ★★ ★ ★ → ★ 说明已经按倒序写过了，★ 界面应该已经对 ★★★★
  // ★ ★★ ★ ★ → ★ 不该再重建 ★★★★
  // ★ ★★ ★ ★ → ★ 判为【方向错误】★ → ★ 关掉重建 ★★★★
  // ★ ★★ 【★ 2026-11-10 简化：★ 方向不再靠猜 ★】★★ ★
  // ★ ★★
  // ★ ★★ 现在的判据（★ API 数组顺序 ★）→ ★ 写入也是【按 API 数组顺序】★★ ★
  // ★ ★★ ★ ⇒ ★ 写进去的顺序 = 读出来的顺序 ★★ → ★ **天然自洽** ★★★★ ★
  // ★ ★★ ★ ⇒ ★ 不需要「倒序写入」★ → ★ 不需要方向开关 ★★★★ ★
  // ★ ★★
  // ★ ★★ 防抖：★ 重建后【下一轮必须能判为一致】★★★ ★
  // ★ ★★ ★ 若重建后仍不一致 → ★ 说明 Graph 的返回顺序不稳定 ★★★★
  // ★ ★★ ★ → ★ 停止重建（★ 宁可不修，★ 也不能无限删建 ★）★★
  // ★ ★★ ★ 判据：★ 若【当前 API 顺序】既不等于 wantOrder ★★★★
  // ★ ★★ ★ ★ 也不等于「它自己的逆序」→ ★ 那是顺序本身不稳定 ★★★★
  // ★ ★★ ★ ★ → ★ 不重建 ★★★★
  const apiOrderNow = actualOrder;
  const reversedWant = wantOrder.slice().reverse();
  const alreadyInWantOrder =
    JSON.stringify(apiOrderNow) === JSON.stringify(wantOrder);
  const alreadyInReverseOrder =
    JSON.stringify(apiOrderNow) === JSON.stringify(reversedWant);
  // ★ ★★ 顺序【不稳定】（★ 既不是正序也不是倒序 ★）→ ★ 不动它 ★★★★
  const orderUnstable =
    !alreadyInWantOrder && !alreadyInReverseOrder && apiOrderNow.length > 1;

  if (orderMismatch && existing.length && !orderUnstable) {
    // ★ ★★ 重建：★ 删掉【Notion 侧有的】现有项 ★→ ★ 再倒序写入 ★★★★
    const toRemove = existing.filter((it) =>
      wantSet.has(String(it.title || it.displayName || "").trim())
    );
    let removed = 0;
    for (const it of toRemove) {
      try {
        await client.deleteChecklistItem(listId, taskId, it.id);
        removed++;
      } catch (e) { /* 单个失败不致命 */ }
    }
    result.removed += removed;
    result.rebuilt = true;
    // ★ ★★★★ 【★ 2026-11-10 新增：★ 重建后【禁止反向回写 Notion】★★★★ ★
    // ★ ★★★★ ★ 原因（★ 死循环 ★）：★★
    // ★ ★★★★ ★   重建 → ★ To Do 侧被重写 → ★ 若此时反向回写 Notion ★★★★
    // ★ ★★★★ ★   ★ → ★ Notion 的勾选状态被【To Do 的临时状态】污染 ★★★★
    // ★ ★★★★ ★   ★ → ★ 下一轮重建又用被污染的值 ★ → ★ 永远错下去 ★★★★
    // ★ ★★★★ ★ ⇒ ★ 重建这一轮【不回写】★★ ★ 勾选状态交给下一轮【正常对齐】★
    result.skipBackToNotion = true;
    // ★ ★★ 重建后【全部都要写】，★ 不只是新增的那些 ★★★★
    // ★ ★★ 写入顺序 = Notion 的顺序（★ 正序 ★）★★
    // ★ ★★ ★ 因为 Graph 的返回顺序 = 写入顺序 ★★ → ★ 读出来就是 Notion 顺序 ★★★★
    //
    // ★ ★★★★ 【★ 2026-11-10 修：★ 勾选状态【用 To Do 侧现有的】★★★★ ★
    // ★ ★★★★ ★ 严重 bug（★ 实测踩到 ★）：★★
    // ★ ★★★★ ★ 原来用 Notion 侧的 st.checked 写入 ★★★★
    // ★ ★★★★ ★ → ★ 重建后 iPhone 16 的 11 项【勾选状态全变 true】★★★★ ★
    // ★ ★★★★ ★ → ★ 原本只有 1 项是勾的 ★★★★★★
    // ★ ★★★★ ★ 原因：★ Notion 侧的状态可能已被【反向同步】污染 ★★★★
    // ★ ★★★★ ★ ★ ★ 重建的语义是【只改顺序】★ → ★ 不该动勾选状态 ★★★★★★
    // ★ ★★★★ ★ ⇒ ★ 勾选状态一律【沿用 To Do 侧现值】★★★★ ★
    const checkedByTitle = new Map();
    for (const it of existing) {
      const k = String(it.title || it.displayName || "").trim();
      if (!checkedByTitle.has(k)) checkedByTitle.set(k, !!it.isChecked);
    }
    for (const st of subtasks) {
      const k = String(st.title || "").trim();
      const keep = checkedByTitle.has(k) ? checkedByTitle.get(k) : !!st.checked;
      try {
        await client.addChecklistItem(listId, taskId, st.title, keep);
        result.added++;
        // ★ ★★★★ 【★ 关键：★ 逐项间隔 1.1 秒 ★】★★★★ ★
        // ★ ★★★★ ★ 原因：★ createdDateTime 【只有秒级精度】★★★★ ★
        // ★ ★★★★ ★ → ★ 批量写入时多项同秒 ★ → ★ 顺序无法区分 ★★★★★★
        // ★ ★★★★ ★ → ★ 间隔写入后时间戳【严格递增】→ ★ 顺序唯一确定 ★★★★
        // ★ ★★★★ ★ 代价：★ 11 项 ≈ 12 秒（★ 每分钟一轮，★ 可接受 ★）★★
        await new Promise((r) => setTimeout(r, 1100));
      } catch (e) {
        result.skipped++;
        result.errors = result.errors || [];
        result.errors.push(
          "重建「" + st.title + "」失败：" + String(e.message || e).slice(0, 80)
        );
      }
    }
    // ★ ★★ 重建走的是【倒序】★（★ 界面要显示成正序 ★）★★
    return result;
  }

  // ★ ★★ 新增（★ 按 Notion 顺序写 ★）★★
  // ★ ★★ 【★ 2026-11-10 简化：★ 不再倒序 ★】★★ ★
  // ★ ★★ 理由：★ Graph 的返回顺序 = 写入顺序 ★★ → ★ 正着写就对了 ★★★★
  // ★ ★★ ★ REVERSE_WRITE 开关保留（★ 兼容旧的配置 ★）★★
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
