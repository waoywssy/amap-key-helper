/**
 * 高德开放平台 Key 用量助手
 */
(function () {
  "use strict";

  const DASHBOARD_ID = "amap-helper-dashboard";
  const STATUS_BAR_ID = "amap-helper-status-bar";
  const KEY_SCAN_DELAY_MS = 500;
  const INJECT_RETRY_MS = 500;
  const MAX_INJECT_RETRIES = 60;

  const API = {
    keyList: "https://console.amap.com/api/dev/key/list",
  };

  const DEFAULT_PID = 10100;

  /**
   * 与控制台「流量详情」页面对齐：
   * - 近一天按小时：x_type=1, time_type=1（各小时 value 求和）
   * - 近一周按天：x_type=2, time_type=2（各天 value 求和）
   */
  const FLOW_PERIOD = {
    day: { timeType: 1, xType: 1 },
    week: { timeType: 2, xType: 2 },
  };

  /**
   * pid = 控制台「平台」维度（流量详情-选择平台）
   * 安卓 10301 | iOS 10302 | Web服务 10100 | JS 10200 | 小程序 10500
   */
  const PID = {
    ANDROID: 10301,
    IOS: 10302,
    WEB_SERVICE: 10100,
    JS: 10200,
    MINI_PROGRAM: 10500,
  };

  /** Key 列表里的 type 字段 → pid */
  const PID_BY_TYPE = {
    "1": PID.WEB_SERVICE,
    "2": PID.JS,
    "9": PID.JS,
    "31": PID.ANDROID,
    "32": PID.IOS,
    "51": PID.MINI_PROGRAM,
  };

  /** 行状态（用于筛选与展示，勿与 Key 锁定状态混淆） */
  const ROW_STATUS = {
    all: "全部状态",
    pending: "待扫描",
    active: "使用中",
    idle: "闲置",
    error: "拉取失败",
    partial: "部分失败",
  };

  /** 访问限制错误，检测到后立即暂停扫描 */
  class RateLimitError extends Error {
    constructor(message) {
      super(message);
      this.name = "RateLimitError";
    }
  }

  const RATE_LIMIT_PATTERN = /HTTP 429|限制访问|频率限制|访问过于频繁|请求过快|rate.?limit|too many request|访问受限|操作过于频繁/i;

  /**
   * 高德/阿里 mtop 反爬「拒绝服务 / 人机验证」响应特征。
   * 示例：{ ret: ["FAIL_SYS_USER_VALIDATE", "RGV587_ERROR::SM::哎哟喂,被挤爆啦,请稍后重试"], data: { url: "...punish?x5secdata=..." } }
   * 检测到后必须立即中断扫描，提示用户稍后再试 / 完成验证。
   */
  const ANTIBOT_PATTERN = /FAIL_SYS_USER_VALIDATE|RGV587|_____tmd_____|哎哟喂|被挤爆|punish|x5secdata|x5step|滑块|人机验证|captcha/i;

  let state = {
    rows: [],
    loading: false,
    phase: "waiting",
    message: "正在初始化…",
    sortKey: "usageDay",
    sortAsc: false,
    filterText: "",
    statusFilter: "all",
    lastScanAt: null,
    progressDone: 0,
    progressTotal: 0,
    debugInfo: "",
    minimized: false,
    /** 扫描模式："batch" 全部扫完再显示 | "stream" 逐条刷新显示 */
    scanMode: "batch",
    /** 正在单独刷新中的 key 集合 */
    refreshingKeys: new Set(),
  };

  function isConsolePage() {
    return location.hostname === "console.amap.com";
  }

  function setPhase(phase, message, extra = {}) {
    state.phase = phase;
    state.message = message;
    Object.assign(state, extra);
    persistStatus();
    updateBadge();
    renderDashboard();
    renderStatusBar();
  }

  function persistStatus() {
    const payload = {
      phase: state.phase,
      message: state.message,
      progressDone: state.progressDone,
      progressTotal: state.progressTotal,
      rowCount: state.rows.length,
      idleCount: state.rows.filter((r) => r.isIdle).length,
      lastScanAt: state.lastScanAt,
      pageUrl: location.href,
      loading: state.loading,
    };
    chrome.storage.local.set({ amapHelperStatus: payload });
  }

  function updateBadge() {
    let text = "";
    let color = "#1677ff";
    let title = "高德 Key 用量助手";

    if (state.phase === "scanning" || state.phase === "fetching_list") {
      text = state.progressTotal
        ? String(Math.min(99, Math.round((state.progressDone / state.progressTotal) * 100)))
        : "…";
      color = "#faad14";
      title = `扫描中 ${state.progressDone}/${state.progressTotal || "?"}`;
    } else if (state.phase === "success") {
      text = String(state.rows.length);
      color = "#52c41a";
      title = `扫描完成，共 ${state.rows.length} 个 Key`;
    } else if (state.phase === "error") {
      text = "!";
      color = "#ff4d4f";
      title = `扫描失败：${state.message}`;
    } else if (state.loading) {
      text = "…";
    }

    chrome.runtime.sendMessage({ type: "SET_BADGE", text, color, title }).catch(() => {});
  }

  function unwrapPayload(json) {
    if (!json || typeof json !== "object") return null;
    if (Array.isArray(json)) return json;
    const d = json.data ?? json.result ?? json.content ?? json.body;
    if (Array.isArray(d)) return d;
    if (d && typeof d === "object") {
      if (Array.isArray(d.list)) return d.list;
      if (Array.isArray(d.records)) return d.records;
      if (Array.isArray(d.items)) return d.items;
      if (Array.isArray(d.apps)) return d.apps;
    }
    if (Array.isArray(json.list)) return json.list;
    return d;
  }

  function isApiSuccess(json) {
    if (!json || typeof json !== "object") return true;
    // 阿里 mtop 格式：ret 为数组，成功项以 "SUCCESS" 开头
    if (Array.isArray(json.ret) && json.ret.length) {
      return json.ret.some((r) => /^SUCCESS/i.test(String(r)));
    }
    if (json.success === false) return false;
    const code = json.code ?? json.errcode ?? json.status ?? json.errCode;
    if (code === undefined || code === null || code === "") return true;
    const s = String(code);
    if (["0", "1", "200", "10000", "OK", "ok", "success"].includes(s)) return true;
    if (json.success === true) return true;
    return false;
  }

  function apiErrorMessage(json) {
    // 优先解析 mtop ret 中形如 "RGV587_ERROR::SM::哎哟喂..." 的可读信息
    if (json && Array.isArray(json.ret) && json.ret.length) {
      const item = json.ret.find((r) => /::/.test(String(r))) || json.ret[0];
      const parts = String(item).split("::");
      return parts[parts.length - 1] || String(item);
    }
    return (
      json?.message ??
      json?.msg ??
      json?.errmsg ??
      json?.error ??
      `接口返回错误码：${json?.code ?? "未知"}`
    );
  }

  /**
   * 检测反爬「拒绝服务 / 人机验证」响应。
   * 命中返回可读提示文本，否则返回空字符串。
   */
  function detectAntiBot(json, rawText) {
    const parts = [];
    if (json && typeof json === "object") {
      if (Array.isArray(json.ret)) parts.push(json.ret.join(" "));
      const url = json?.data?.url;
      if (typeof url === "string") parts.push(url);
    }
    if (typeof rawText === "string") parts.push(rawText.slice(0, 800));
    const haystack = parts.join(" ");
    if (!ANTIBOT_PATTERN.test(haystack)) return "";

    let msg = "";
    if (json && Array.isArray(json.ret)) {
      const item = json.ret.find((r) => /::/.test(String(r)));
      if (item) {
        const segs = String(item).split("::");
        msg = segs[segs.length - 1];
      }
    }
    return msg || "高德接口触发人机验证 / 访问限制";
  }

  function pickAppFields(app) {
    const industryId = app.industryId ?? app.industry_id ?? "";
    return {
      appId: app.appId ?? app.id ?? app.appid ?? "",
      appName: app.appName ?? app.name ?? app.title ?? "未命名应用",
      appType: industryId !== "" && industryId != null ? `行业编号 ${industryId}` : "",
      appStatus: app.appStatus ?? app.status ?? "",
      createTime: app.createTime ?? app.gmtCreate ?? "",
      remark: app.remark ?? app.description ?? app.desc ?? "",
      industryId,
    };
  }

  function pickKeyFields(k, appMeta) {
    const keyVal = k.key ?? k.keyValue ?? k.keyId ?? "";
    const locked = k.locked === 1 || k.locked === "1" || k.locked === true;
    const typeCode = k.type ?? k.keyTypeCode ?? "";
    const platform = k.bind ?? k.platform ?? "";
    return {
      key: typeof keyVal === "string" ? keyVal : String(keyVal),
      name: k.name ?? k.keyName ?? k.title ?? "未命名 Key",
      /** 绑定平台，如 Android平台 / Web端 */
      keyType: platform || (typeCode ? `类型码 ${typeCode}` : ""),
      typeCode,
      platform,
      status: locked ? "已锁定" : k.status ?? k.keyStatus ?? "正常",
      locked,
      securityCode: k.scode ?? k.securityCode ?? "",
      createTime: k.createTime ?? k.gmtCreate ?? appMeta.createTime ?? "",
      ...appMeta,
    };
  }

  /** 高德控制台实际结构：data[].children[] 为 Key 列表 */
  function getAppKeyList(app) {
    const lists = [
      app.children,
      app.keyList,
      app.keys,
      app.key_list,
      app.keyInfoList,
    ];
    for (const list of lists) {
      if (Array.isArray(list) && list.length) return list;
    }
    return Array.isArray(app.children)
      ? app.children
      : Array.isArray(app.keyList)
        ? app.keyList
        : [];
  }

  function parseKeyListFromApps(apps) {
    const items = [];
    if (!Array.isArray(apps)) return items;
    for (const app of apps) {
      const appMeta = pickAppFields(app);
      const keyList = getAppKeyList(app);
      for (const k of keyList) {
        if (!k || typeof k !== "object") continue;
        const fields = pickKeyFields(k, appMeta);
        if (fields.key) items.push(fields);
      }
    }
    return items;
  }

  function deepExtractKeys(node, depth = 0, seen = new Set()) {
    if (!node || depth > 10) return [];
    if (typeof node !== "object") return [];
    if (seen.has(node)) return [];
    seen.add(node);

    let found = parseKeyListFromApps(Array.isArray(node) ? node : null);
    if (found.length) return found;

    if (Array.isArray(node)) {
      let all = [];
      for (const item of node) {
        all = all.concat(deepExtractKeys(item, depth + 1, seen));
      }
      return all;
    }

    for (const key of ["data", "result", "list", "apps", "applications", "records"]) {
      if (node[key]) {
        const sub = deepExtractKeys(node[key], depth + 1, seen);
        if (sub.length) return sub;
      }
    }

    for (const v of Object.values(node)) {
      if (v && typeof v === "object") {
        const sub = deepExtractKeys(v, depth + 1, seen);
        if (sub.length) return sub;
      }
    }
    return [];
  }

  function parseKeyList(json) {
    if (!isApiSuccess(json)) {
      throw new Error(apiErrorMessage(json));
    }

    let items = parseKeyListFromApps(unwrapPayload(json));
    if (!items.length) {
      items = deepExtractKeys(json);
    }

    const uniq = new Map();
    for (const it of items) {
      if (it.key && !uniq.has(it.key)) uniq.set(it.key, it);
    }
    items = [...uniq.values()];

    if (!items.length) {
      state.debugInfo = `列表接口已响应，但未解析到 Key。响应摘要：${JSON.stringify(json).slice(0, 280)}…`;
      throw new Error(
        "未能从接口解析到 Key 列表。请确认已登录控制台；若仍失败，请按 F12 查看 Network 中 key/list 的返回结构并反馈开发者。"
      );
    }
    state.debugInfo = "";
    return items;
  }

  function resolvePid(meta) {
    const typeCode = String(meta?.typeCode ?? "");
    if (PID_BY_TYPE[typeCode]) return PID_BY_TYPE[typeCode];

    const bind = String(meta?.platform ?? meta?.keyType ?? "");
    if (/iOS/i.test(bind)) return PID.IOS;
    if (/Android|安卓/i.test(bind)) return PID.ANDROID;
    if (/微信|小程序/i.test(bind)) return PID.MINI_PROGRAM;
    if (/Web服务/i.test(bind)) return PID.WEB_SERVICE;
    if (/JS|JSAPI|Web端/i.test(bind)) return PID.JS;

    return DEFAULT_PID;
  }

  function flowQueryPlan(meta, period) {
    const preset = FLOW_PERIOD[period] || FLOW_PERIOD.day;
    const pid = resolvePid(meta);
    return { pid, timeType: preset.timeType, xType: preset.xType };
  }

  function buildFlowDetailUrl({ key, pid, timeType, xType, appId, uri = "" }) {
    const params = new URLSearchParams({
      uri: uri || "",
      x_type: String(xType),
      time_type: String(timeType),
      pid: String(pid),
    });
    if (key) params.set("key", key);
    if (appId) params.set("appId", String(appId));
    return `https://console.amap.com/api/dev/flow/flow-detail?${params.toString()}`;
  }

  function pidFallbacks(meta) {
    const primary = resolvePid(meta);
    return primary === DEFAULT_PID ? [primary] : [primary, DEFAULT_PID];
  }

  /** 解析 flow-detail：对时序点 value 求和 */
  function sumFlowDetail(json) {
    if (!isApiSuccess(json)) {
      throw new Error(apiErrorMessage(json));
    }
    const series = unwrapPayload(json);
    if (!Array.isArray(series)) {
      const n = Number(json?.data?.total ?? json?.total ?? 0);
      return { count: Number.isNaN(n) ? 0 : n, points: 0 };
    }
    let total = 0;
    for (const pt of series) {
      const n = Number(pt?.value ?? 0);
      if (!Number.isNaN(n) && n >= 0) total += n;
    }
    return { count: total, points: series.length };
  }

  function computeRowStatus(row) {
    const dayFail = !!row.dayError;
    const weekFail = !!row.weekError;
    const hasUsage = (row.usageDay || 0) > 0 || (row.usageWeek || 0) > 0;
    if (dayFail && weekFail && !hasUsage) return "error";
    if (dayFail || weekFail) return hasUsage ? "partial" : "error";
    if (!hasUsage) return "idle";
    return "active";
  }

  function countRowsByStatus(rows) {
    const c = { pending: 0, active: 0, idle: 0, error: 0, partial: 0 };
    for (const r of rows) {
      if (c[r.rowStatus] !== undefined) c[r.rowStatus]++;
    }
    return c;
  }

  async function fetchKeyUsage(key, period, meta = {}) {
    const plan = flowQueryPlan(meta, period);
    const pids = pidFallbacks(meta);
    let lastError = null;
    let best = null;

    for (const pid of pids) {
      for (let retry = 0; retry < 3; retry++) {
        try {
          const url = buildFlowDetailUrl({
            key,
            pid,
            timeType: plan.timeType,
            xType: plan.xType,
            appId: meta.appId,
          });
          const json = await apiFetch(url);
          const { count, points } = sumFlowDetail(json);
          const hit = {
            ok: true,
            count,
            points,
            pid,
            timeType: plan.timeType,
            xType: plan.xType,
          };
          if (points > 0 || count > 0) return hit;
          if (!best) best = hit;
        } catch (e) {
          if (e instanceof RateLimitError) throw e;
          lastError = e;
          if (retry < 2) await sleep(500 * (retry + 1));
        }
      }
    }

    if (best) return best;
    return {
      ok: false,
      count: 0,
      error: lastError?.message || "flow-detail 请求失败",
    };
  }

  async function apiFetch(url) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, {
          method: "GET",
          credentials: "include",
          headers: {
            Accept: "application/json, text/plain, */*",
            "X-Requested-With": "XMLHttpRequest",
            Referer: "https://console.amap.com/dev/flow/detail",
          },
        });
        const text = await res.text();
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          throw new Error(
            `接口返回非 JSON（HTTP ${res.status}），可能未登录或会话失效`
          );
        }
        // 反爬「拒绝服务 / 人机验证」：立即中断，不再重试
        const antibot = detectAntiBot(json, text);
        if (antibot) {
          throw new RateLimitError(antibot);
        }
        if (!res.ok) {
          const errMsg = `HTTP ${res.status}：${apiErrorMessage(json) || res.statusText}`;
          if (res.status === 429 || RATE_LIMIT_PATTERN.test(errMsg)) {
            throw new RateLimitError(errMsg);
          }
          throw new Error(errMsg);
        }
        if (!isApiSuccess(json)) {
          const errMsg = apiErrorMessage(json);
          if (RATE_LIMIT_PATTERN.test(errMsg)) {
            throw new RateLimitError(errMsg);
          }
          throw new Error(errMsg);
        }
        return json;
      } catch (e) {
        if (e instanceof RateLimitError) throw e;
        lastError = e;
        const msg = e.message || "";
        const retriable =
          /HTTP 5\d\d|非 JSON|会话失效/i.test(msg) || attempt < 2;
        if (retriable && attempt < 2) {
          await sleep(500 * (attempt + 1));
          continue;
        }
        throw e;
      }
    }
    throw lastError;
  }

  async function fetchKeyList() {
    const json = await apiFetch(API.keyList);
    return parseKeyList(json);
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  async function runSequential(items, worker, onProgress) {
    const results = new Array(items.length);
    for (let i = 0; i < items.length; i++) {
      results[i] = await worker(items[i], i);
      onProgress(i + 1, items.length);
      if (i + 1 < items.length) await sleep(KEY_SCAN_DELAY_MS);
    }
    return results;
  }

  function formatNumber(n) {
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + " 百万";
    if (n >= 10_000) return (n / 10_000).toFixed(2) + " 万";
    return String(n);
  }

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function ensurePanel() {
    document.documentElement.classList.add("amap-helper-active");

    let bar = document.getElementById(STATUS_BAR_ID);
    if (!bar) {
      bar = document.createElement("div");
      bar.id = STATUS_BAR_ID;
      document.documentElement.appendChild(bar);
    }

    let root = document.getElementById(DASHBOARD_ID);
    if (!root) {
      root = document.createElement("div");
      root.id = DASHBOARD_ID;
      document.documentElement.appendChild(root);
    }
    return root;
  }

  function phaseBannerHtml() {
    const map = {
      waiting: { icon: "⏳", cls: "" },
      injecting: { icon: "🔧", cls: "" },
      fetching_list: { icon: "📋", cls: "ahd-banner-loading" },
      scanning: { icon: "🔄", cls: "ahd-banner-loading" },
      success: { icon: "✅", cls: "ahd-banner-ok" },
      error: { icon: "❌", cls: "ahd-banner-err" },
      empty: { icon: "⚠️", cls: "ahd-banner-warn" },
      idle: { icon: "ℹ️", cls: "" },
    };
    const p = map[state.phase] || map.idle;
    let extra = "";
    if (state.loading && state.progressTotal) {
      const pct = Math.round((state.progressDone / state.progressTotal) * 100);
      extra = `<div class="ahd-progress-bar"><div class="ahd-progress-fill" style="width:${pct}%"></div></div>
        <div class="ahd-progress-text">进度：${state.progressDone} / ${state.progressTotal}（${pct}%）</div>`;
    }
    return `<div class="ahd-banner ${p.cls}">
      <span class="ahd-banner-icon">${p.icon}</span>
      <div class="ahd-banner-body">
        <strong>${escapeHtml(state.message)}</strong>
        ${extra}
        ${state.debugInfo ? `<div class="ahd-debug">${escapeHtml(state.debugInfo)}</div>` : ""}
      </div>
      <button type="button" class="ahd-mini-btn" id="ahd-toggle-min" title="收起/展开">${state.minimized ? "展开" : "收起"}</button>
    </div>`;
  }

  function renderStatusBar() {
    if (!isConsolePage()) return;
    const bar = document.getElementById(STATUS_BAR_ID);
    if (!bar) return;
    const labels = {
      waiting: "等待",
      fetching_list: "拉取列表",
      scanning: "扫描中",
      success: "完成",
      error: "失败",
      idle: "就绪",
    };
    bar.innerHTML = `<span class="ahd-bar-brand">Key 助手</span>
      <span class="ahd-bar-msg">${escapeHtml(labels[state.phase] || state.phase)}：${escapeHtml(state.message)}</span>
      ${state.loading && state.progressTotal ? `<span class="ahd-bar-pct">${state.progressDone}/${state.progressTotal}</span>` : ""}`;
    bar.style.display = state.minimized ? "flex" : "none";
  }

  function getFilteredRows() {
    let rows = [...state.rows];
    const q = state.filterText.trim().toLowerCase();
    if (q) {
      rows = rows.filter((r) =>
        [r.name, r.key, r.appName, r.appId, r.remark, r.appType]
          .join(" ")
          .toLowerCase()
          .includes(q)
      );
    }
    if (state.statusFilter && state.statusFilter !== "all") {
      rows = rows.filter((r) => r.rowStatus === state.statusFilter);
    }
    const key = state.sortKey;
    const dir = state.sortAsc ? 1 : -1;
    rows.sort((a, b) => {
      const va = a[key] ?? "";
      const vb = b[key] ?? "";
      if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir;
      return String(va).localeCompare(String(vb), "zh-CN") * dir;
    });
    return rows;
  }

  function renderStatusTag(r) {
    const tip = [r.fetchError, r.fetchNote].filter(Boolean).join("；");
    const cfg = {
      pending: ["待扫描", "ahd-tag-pending"],
      active: ["使用中", "ahd-tag-active"],
      idle: ["闲置", "ahd-tag-idle"],
      error: ["拉取失败", "ahd-tag-error"],
      partial: ["部分失败", "ahd-tag-warn"],
    };
    const [label, cls] = cfg[r.rowStatus] || ["未知", ""];
    return `<span class="ahd-tag ${cls}" title="${escapeHtml(tip || label)}">${label}</span>`;
  }

  function renderTableBody(rows) {
    if (!rows.length) {
      return `<tr><td colspan="9" class="ahd-empty-cell">没有符合筛选条件的数据</td></tr>`;
    }
    return rows
      .map((r) => {
        const statusTag = renderStatusTag(r);
        const note = r.fetchError
          ? `<div class="ahd-row-note">${escapeHtml(r.fetchError)}</div>`
          : "";
        const projectDetail = [
          r.appName,
          r.appId ? `应用编号：${r.appId}` : "",
          r.appType || "",
          r.platform ? `绑定：${r.platform}` : "",
          r.locked ? "Key 已锁定" : "",
          r.remark ? `备注：${r.remark}` : "",
        ]
          .filter(Boolean)
          .join(" · ");

        const rowCls =
          r.rowStatus === "idle"
            ? "ahd-row-idle"
            : r.rowStatus === "error"
              ? "ahd-row-error"
              : r.rowStatus === "partial"
                ? "ahd-row-partial"
                : "";
        const isRefreshing = state.refreshingKeys.has(r.key);
        const refreshBtn = `<button type="button" class="ahd-row-refresh" data-key="${escapeHtml(r.key)}" title="刷新此 Key 的用量" ${isRefreshing ? "disabled" : ""}>${isRefreshing ? "⏳" : "🔄"}</button>`;
        return `<tr class="${rowCls}">
          <td><div class="ahd-name">${escapeHtml(r.name)}</div><div class="ahd-key-row"><span class="ahd-key" title="${escapeHtml(r.key)}">${escapeHtml(r.key)}</span><button type="button" class="ahd-copy-btn" data-copy="${escapeHtml(r.key)}" title="复制 Key">📋</button></div></td>
          <td class="ahd-project" title="${escapeHtml(projectDetail)}">${escapeHtml(projectDetail)}</td>
          <td class="ahd-usage ${r.rowStatus === "pending" ? "pending" : r.usageDay > 0 ? "high" : "zero"}">${r.rowStatus === "pending" ? "—" : formatNumber(r.usageDay)}${r.dayError ? '<span class="ahd-err-mark" title="'+escapeHtml(r.dayError)+'">!</span>' : ""}</td>
          <td class="ahd-usage ${r.rowStatus === "pending" ? "pending" : r.usageWeek > 0 ? "high" : "zero"}">${r.rowStatus === "pending" ? "—" : formatNumber(r.usageWeek)}${r.weekError ? '<span class="ahd-err-mark" title="'+escapeHtml(r.weekError)+'">!</span>' : ""}</td>
          <td>${statusTag}${note}</td>
          <td>${escapeHtml(r.platform || r.keyType || "—")}</td>
          <td>${escapeHtml(r.status || "—")}</td>
          <td>${escapeHtml(r.createTime || "—")}</td>
          <td class="ahd-cell-action">${refreshBtn}</td>
        </tr>`;
      })
      .join("");
  }

  async function refreshSingleKey(keyHash) {
    const idx = state.rows.findIndex((r) => r.key === keyHash);
    if (idx === -1) return;
    if (state.refreshingKeys.has(keyHash)) return;

    state.refreshingKeys.add(keyHash);
    renderDashboard();

    try {
      const item = state.rows[idx];
      const day = await fetchKeyUsage(item.key, "day", item);
      await sleep(200);
      const week = await fetchKeyUsage(item.key, "week", item);
      const dayError = day.error || "";
      const weekError = week.error || "";

      const updated = {
        ...item,
        usageDay: day.ok ? day.count : 0,
        usageWeek: week.ok ? week.count : 0,
        dayError,
        weekError,
        fetchError: [dayError, weekError].filter(Boolean).join("；"),
        fetchNote: "",
      };
      updated.isIdle = updated.usageDay === 0 && updated.usageWeek === 0 && !dayError && !weekError;
      updated.rowStatus = computeRowStatus(updated);
      state.rows[idx] = updated;
    } catch (e) {
      if (e instanceof RateLimitError) {
        setPhase("error", `⚠️ 高德触发访问限制 / 人机验证，已中断本次刷新。请在控制台页面手动刷新并完成验证，稍后再试。\n${e.message}`);
      } else {
        console.error("[高德Key助手] 单条刷新失败", keyHash, e);
      }
    } finally {
      state.refreshingKeys.delete(keyHash);
      renderDashboard();
    }
  }

  function renderDashboard() {
    if (!isConsolePage()) return;
    const root = ensurePanel();
    // 保存表格滚动位置和搜索框焦点状态
    const tableWrap = root.querySelector(".ahd-table-wrap");
    const savedScrollTop = tableWrap ? tableWrap.scrollTop : 0;
    const searchEl = root.querySelector("#ahd-search");
    const searchHadFocus = searchEl && document.activeElement === searchEl;
    const searchCursor = searchHadFocus ? searchEl.selectionStart : null;
    root.style.display = state.minimized ? "none" : "block";
    renderStatusBar();

    const total = state.rows.length;
    const statusCounts = countRowsByStatus(state.rows);
    const filtered = getFilteredRows();

    const statusOptions = Object.entries(ROW_STATUS)
      .map(
        ([val, label]) =>
          `<option value="${val}" ${state.statusFilter === val ? "selected" : ""}>${label}${
            val !== "all" && statusCounts[val] != null
              ? ` (${statusCounts[val]})`
              : val === "all"
                ? ` (${total})`
                : ""
          }</option>`
      )
      .join("");
    const timeStr = state.lastScanAt
      ? new Date(state.lastScanAt).toLocaleString("zh-CN")
      : "尚未扫描";

    const sortedClass = (col) => {
      if (state.sortKey !== col) return "";
      return state.sortAsc ? " ahd-sorted asc" : " ahd-sorted";
    };

    let tableBlock = "";
    if (total > 0) {
      tableBlock = `
        <div class="ahd-stats">
          <div class="ahd-stat"><div class="ahd-stat-label">Key 总数</div><div class="ahd-stat-value">${total}</div></div>
          ${statusCounts.pending ? `<div class="ahd-stat"><div class="ahd-stat-label">待扫描</div><div class="ahd-stat-value">${statusCounts.pending}</div></div>` : ""}
          <div class="ahd-stat"><div class="ahd-stat-label">使用中</div><div class="ahd-stat-value ok">${statusCounts.active}</div></div>
          <div class="ahd-stat"><div class="ahd-stat-label">闲置</div><div class="ahd-stat-value ${statusCounts.idle ? "warn" : "ok"}">${statusCounts.idle}</div></div>
          <div class="ahd-stat"><div class="ahd-stat-label">拉取失败</div><div class="ahd-stat-value ${statusCounts.error ? "danger" : "ok"}">${statusCounts.error}</div></div>
          <div class="ahd-stat"><div class="ahd-stat-label">部分失败</div><div class="ahd-stat-value ${statusCounts.partial ? "warn" : "ok"}">${statusCounts.partial}</div></div>
        </div>
        <div class="ahd-filter-row">
          <input type="search" class="ahd-input" id="ahd-search" placeholder="搜索 Key 名称、Hash、应用名…" value="${escapeHtml(state.filterText)}" />
          <select class="ahd-select" id="ahd-status-filter" title="按扫描结果状态筛选">${statusOptions}</select>
        </div>
        <div class="ahd-table-wrap">
          <table>
            <thead>
              <tr>
                <th data-sort="name" class="${sortedClass("name")}">Key 名称 / Hash</th>
                <th data-sort="appName" class="${sortedClass("appName")}">所属项目</th>
                <th data-sort="usageDay" class="${sortedClass("usageDay")}">近一天</th>
                <th data-sort="usageWeek" class="${sortedClass("usageWeek")}">近一周</th>
                <th data-sort="isIdle" class="${sortedClass("isIdle")}">状态</th>
                <th data-sort="platform" class="${sortedClass("platform")}">绑定平台</th>
                <th data-sort="status" class="${sortedClass("status")}">Key 状态</th>
                <th data-sort="createTime" class="${sortedClass("createTime")}">创建时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>${renderTableBody(filtered)}</tbody>
          </table>
        </div>
        <div class="ahd-footer">当前显示 <span id="ahd-shown-count">${filtered.length}</span> / ${total} 条 · 上次扫描：${escapeHtml(timeStr)} · 近一天 x1/t1 · 近一周 x2/t2 · pid：安卓10301 iOS10302 Web服务10100 JS10200 小程序10500</div>`;
    } else if (!state.loading && state.phase !== "waiting" && state.phase !== "injecting") {
      tableBlock = `<div class="ahd-empty-hint">扫描结束后，所有 Key 与流量数据会显示在上方的表格中。</div>`;
    }

    const modeLabel = state.scanMode === "stream" ? "逐条显示" : "整批显示";
    const modeTitle = state.scanMode === "stream"
      ? "逐条模式：每查完一个 Key 立即显示该行结果"
      : "整批模式：全部 Key 扫描完毕后统一显示";

    root.innerHTML = `
      ${phaseBannerHtml()}
      <div class="ahd-header">
        <div>
          <h3 class="ahd-title">高德 Key 用量看板</h3>
          <p class="ahd-subtitle">本面板固定在页面顶部，汇总账号下全部 Key 的项目信息与调用量</p>
        </div>
        <div class="ahd-actions">
          <button type="button" class="ahd-btn ahd-mode-toggle" id="ahd-mode" title="${modeTitle}" ${state.loading ? "disabled" : ""}>${modeLabel}</button>
          <button type="button" class="ahd-btn ahd-btn-primary" id="ahd-refresh" ${state.loading ? "disabled" : ""}>${state.loading ? "扫描进行中…" : "开始 / 重新扫描"}</button>
          <button type="button" class="ahd-btn ahd-btn-rescan-idle" id="ahd-rescan-idle" title="重新扫描状态为闲置或拉取失败的 Key" ${!total || state.loading || !(statusCounts.idle + statusCounts.error + statusCounts.partial) ? "disabled" : ""}>重新扫描闲置/失败 (${statusCounts.idle + statusCounts.error + statusCounts.partial})</button>
          <button type="button" class="ahd-btn" id="ahd-export" ${!total || state.loading ? "disabled" : ""}>导出表格（CSV）</button>
        </div>
      </div>
      ${tableBlock}`;

    bindEvents(root);

    // 恢复表格滚动位置
    const newTableWrap = root.querySelector(".ahd-table-wrap");
    if (newTableWrap && savedScrollTop) {
      newTableWrap.scrollTop = savedScrollTop;
    }
    // 恢复搜索框焦点和光标位置
    if (searchHadFocus) {
      const newSearch = root.querySelector("#ahd-search");
      if (newSearch) {
        newSearch.focus();
        if (searchCursor !== null) {
          newSearch.setSelectionRange(searchCursor, searchCursor);
        }
      }
    }
  }

  /**
   * 仅更新表格内容（行 + 显示计数），不重建整个面板。
   * 用于搜索/筛选，避免重建 DOM 导致搜索框失焦。
   */
  function updateTableView() {
    const root = document.getElementById(DASHBOARD_ID);
    if (!root) return;
    const tbody = root.querySelector("tbody");
    if (!tbody) return;
    const filtered = getFilteredRows();
    tbody.innerHTML = renderTableBody(filtered);
    const cnt = root.querySelector("#ahd-shown-count");
    if (cnt) cnt.textContent = String(filtered.length);
  }

  function bindEvents(root) {
    root.querySelector("#ahd-refresh")?.addEventListener("click", () => startScan());
    root.querySelector("#ahd-rescan-idle")?.addEventListener("click", () => rescanIdleKeys());
    root.querySelector("#ahd-export")?.addEventListener("click", exportCsv);
    root.querySelector("#ahd-mode")?.addEventListener("click", () => {
      state.scanMode = state.scanMode === "stream" ? "batch" : "stream";
      renderDashboard();
    });
    root.querySelector("#ahd-toggle-min")?.addEventListener("click", () => {
      state.minimized = !state.minimized;
      renderDashboard();
    });
    root.querySelector("#ahd-search")?.addEventListener("input", (e) => {
      state.filterText = e.target.value;
      updateTableView();
    });
    root.querySelector("#ahd-status-filter")?.addEventListener("change", (e) => {
      state.statusFilter = e.target.value;
      updateTableView();
    });
    root.querySelectorAll("th[data-sort]").forEach((th) => {
      th.addEventListener("click", () => {
        const col = th.getAttribute("data-sort");
        if (state.sortKey === col) state.sortAsc = !state.sortAsc;
        else {
          state.sortKey = col;
          state.sortAsc = col === "name" || col === "appName";
        }
        renderDashboard();
      });
    });
    // 单条刷新 + 复制：通过事件委托绑定在 tbody 上
    root.querySelector("tbody")?.addEventListener("click", (e) => {
      const refreshBtn = e.target.closest(".ahd-row-refresh");
      if (refreshBtn) {
        const keyHash = refreshBtn.getAttribute("data-key");
        if (keyHash) refreshSingleKey(keyHash);
        return;
      }
      const copyBtn = e.target.closest(".ahd-copy-btn");
      if (copyBtn) {
        const text = copyBtn.getAttribute("data-copy");
        if (text) {
          navigator.clipboard.writeText(text).then(() => {
            const orig = copyBtn.textContent;
            copyBtn.textContent = "✅";
            setTimeout(() => { copyBtn.textContent = orig; }, 1200);
          }).catch(() => {});
        }
      }
    });
  }

  function exportCsv() {
    const headers = [
      "Key名称", "Key", "应用名称", "应用编号", "应用类型", "备注",
      "扫描状态", "近一天调用", "近一周调用", "是否闲置", "绑定平台", "类型码", "Key状态", "创建时间",
      "日流量错误", "周流量错误", "补充说明",
    ];
    const lines = [headers.join(",")];
    for (const r of state.rows) {
      lines.push(
        [r.name, r.key, r.appName, r.appId, r.appType, r.remark, ROW_STATUS[r.rowStatus] || r.rowStatus,
          r.usageDay, r.usageWeek, r.isIdle ? "是" : "否", r.platform || r.keyType, r.typeCode, r.status,
          r.createTime, r.dayError, r.weekError, r.fetchNote]
          .map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`)
          .join(",")
      );
    }
    const blob = new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `高德Key用量-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /** 加载 Key 列表基本信息（不获取用量） */
  async function loadKeyListOnly() {
    if (!isConsolePage() || state.loading) return;

    state.loading = true;
    setPhase("fetching_list", "正在加载 Key 列表…");

    try {
      const keys = await fetchKeyList();
      if (!keys.length) {
        setPhase("empty", "账号下未找到任何 Key，请确认登录的是正确账号");
        return;
      }
      state.rows = keys.map((item) => ({
        ...item,
        usageDay: 0,
        usageWeek: 0,
        dayError: "",
        weekError: "",
        fetchError: "",
        fetchNote: "",
        isIdle: false,
        rowStatus: "pending",
      }));
      setPhase("idle", `已加载 ${keys.length} 个 Key 的基本信息。点击「开始 / 重新扫描」获取用量数据。`);
    } catch (e) {
      console.error("[高德Key助手] 加载列表失败", e);
      setPhase("error", e.message || String(e));
    } finally {
      state.loading = false;
      persistStatus();
      updateBadge();
      renderDashboard();
    }
  }

  async function startScan() {
    if (!isConsolePage()) {
      setPhase("error", "当前页面不是高德控制台，请先打开 console.amap.com");
      return;
    }
    if (state.loading) return;

    state.loading = true;
    state.error = null;

    // 如果已经加载过 Key 列表，复用已有数据；否则重新拉取
    let keys;
    if (state.rows.length > 0) {
      keys = state.rows.map((r) => ({
        key: r.key,
        name: r.name,
        keyType: r.keyType,
        typeCode: r.typeCode,
        platform: r.platform,
        status: r.status,
        locked: r.locked,
        securityCode: r.securityCode,
        createTime: r.createTime,
        appId: r.appId,
        appName: r.appName,
        appType: r.appType,
        appStatus: r.appStatus,
        remark: r.remark,
        industryId: r.industryId,
      }));
    } else {
      setPhase("fetching_list", "正在请求 Key 列表，请稍候…");
      try {
        keys = await fetchKeyList();
      } catch (e) {
        state.loading = false;
        setPhase("error", e.message || String(e));
        return;
      }
      if (!keys.length) {
        state.loading = false;
        setPhase("empty", "账号下未找到任何 Key，请确认登录的是正确账号");
        return;
      }
    }

    state.progressTotal = keys.length;
    state.progressDone = 0;
    setPhase("scanning", `已获取 ${keys.length} 个 Key，正在逐个查询流量…`, {
      progressDone: 0,
      progressTotal: keys.length,
    });

    try {
      const isStream = state.scanMode === "stream";

      if (isStream) {
        // 逐条模式：每查完一个 Key 立即追加到 rows 并渲染
        state.rows = [];
        for (let i = 0; i < keys.length; i++) {
          const item = keys[i];
          let day, week;
          try {
            day = await fetchKeyUsage(item.key, "day", item);
            await sleep(200);
            week = await fetchKeyUsage(item.key, "week", item);
          } catch (e) {
            if (e instanceof RateLimitError) {
              setPhase("error", `⚠️ 高德触发访问限制 / 人机验证，扫描已中断（已完成 ${i}/${keys.length}）。请在控制台页面手动刷新并完成验证，稍后再重新扫描。\n${e.message}`);
              return;
            }
            throw e;
          }
          const dayError = day.error || "";
          const weekError = week.error || "";
          const row = {
            ...item,
            usageDay: day.ok ? day.count : 0,
            usageWeek: week.ok ? week.count : 0,
            dayError,
            weekError,
            fetchError: [dayError, weekError].filter(Boolean).join("；"),
            fetchNote: "",
            isIdle: false,
            rowStatus: "idle",
          };
          row.isIdle = row.usageDay === 0 && row.usageWeek === 0 && !dayError && !weekError;
          row.rowStatus = computeRowStatus(row);
          state.rows.push(row);
          state.progressDone = i + 1;
          state.progressTotal = keys.length;
          setPhase("scanning", `正在扫描：第 ${i + 1} / ${keys.length} 个 Key…`, {
            progressDone: i + 1,
            progressTotal: keys.length,
          });
          if (i + 1 < keys.length) await sleep(KEY_SCAN_DELAY_MS);
        }
      } else {
        // 整批模式：全部扫完再统一显示
        const batchResults = [];
        for (let i = 0; i < keys.length; i++) {
          const item = keys[i];
          let day, week;
          try {
            day = await fetchKeyUsage(item.key, "day", item);
            await sleep(200);
            week = await fetchKeyUsage(item.key, "week", item);
          } catch (e) {
            if (e instanceof RateLimitError) {
              // 把已经扫完的结果保留
              state.rows = batchResults;
              setPhase("error", `⚠️ 高德触发访问限制 / 人机验证，扫描已中断（已完成 ${i}/${keys.length}）。请在控制台页面手动刷新并完成验证，稍后再重新扫描。\n${e.message}`);
              return;
            }
            throw e;
          }
          const dayError = day.error || "";
          const weekError = week.error || "";
          const row = {
            ...item,
            usageDay: day.ok ? day.count : 0,
            usageWeek: week.ok ? week.count : 0,
            dayError,
            weekError,
            fetchError: [dayError, weekError].filter(Boolean).join("；"),
            fetchNote: "",
            isIdle: false,
            rowStatus: "idle",
          };
          row.isIdle = row.usageDay === 0 && row.usageWeek === 0 && !dayError && !weekError;
          row.rowStatus = computeRowStatus(row);
          batchResults.push(row);
          state.progressDone = i + 1;
          state.progressTotal = keys.length;
          setPhase("scanning", `正在扫描：第 ${i + 1} / ${keys.length} 个 Key…`, {
            progressDone: i + 1,
            progressTotal: keys.length,
          });
          if (i + 1 < keys.length) await sleep(KEY_SCAN_DELAY_MS);
        }
        state.rows = batchResults;
      }

      state.lastScanAt = Date.now();
      const sc = countRowsByStatus(state.rows);
      setPhase(
        "success",
        `扫描完成：共 ${state.rows.length} 个 Key · 使用中 ${sc.active} · 闲置 ${sc.idle} · 拉取失败 ${sc.error} · 部分失败 ${sc.partial}`
      );
    } catch(e) {
      console.error("[高德Key助手]", e);
      setPhase("error", e.message || String(e));
    } finally {
      state.loading = false;
      persistStatus();
      updateBadge();
      renderDashboard();
    }
  }

  /** 重新扫描闲置/失败的 Key（原地更新） */
  async function rescanIdleKeys() {
    if (!isConsolePage() || state.loading || !state.rows.length) return;

    const targetStatuses = new Set(["idle", "error", "partial"]);
    const indices = [];
    for (let i = 0; i < state.rows.length; i++) {
      if (targetStatuses.has(state.rows[i].rowStatus)) indices.push(i);
    }
    if (!indices.length) return;

    state.loading = true;
    state.progressDone = 0;
    state.progressTotal = indices.length;
    setPhase("scanning", `正在重新扫描 ${indices.length} 个闲置/失败 Key…`, {
      progressDone: 0,
      progressTotal: indices.length,
    });

    try {
      for (let n = 0; n < indices.length; n++) {
        const idx = indices[n];
        const item = state.rows[idx];
        let day, week;
        try {
          day = await fetchKeyUsage(item.key, "day", item);
          await sleep(200);
          week = await fetchKeyUsage(item.key, "week", item);
        } catch (e) {
          if (e instanceof RateLimitError) {
            setPhase("error", `⚠️ 高德触发访问限制 / 人机验证，重新扫描已中断（已完成 ${n}/${indices.length}）。请在控制台页面手动刷新并完成验证，稍后再重新扫描。\n${e.message}`);
            return;
          }
          throw e;
        }
        const dayError = day.error || "";
        const weekError = week.error || "";
        const updated = {
          ...item,
          usageDay: day.ok ? day.count : 0,
          usageWeek: week.ok ? week.count : 0,
          dayError,
          weekError,
          fetchError: [dayError, weekError].filter(Boolean).join("；"),
          fetchNote: "",
        };
        updated.isIdle = updated.usageDay === 0 && updated.usageWeek === 0 && !dayError && !weekError;
        updated.rowStatus = computeRowStatus(updated);
        state.rows[idx] = updated;

        state.progressDone = n + 1;
        setPhase("scanning", `重新扫描闲置/失败：第 ${n + 1} / ${indices.length} 个…`, {
          progressDone: n + 1,
          progressTotal: indices.length,
        });
        if (n + 1 < indices.length) await sleep(KEY_SCAN_DELAY_MS);
      }

      state.lastScanAt = Date.now();
      const sc = countRowsByStatus(state.rows);
      setPhase(
        "success",
        `重新扫描完成：共 ${state.rows.length} 个 Key · 使用中 ${sc.active} · 闲置 ${sc.idle} · 拉取失败 ${sc.error} · 部分失败 ${sc.partial}`
      );
    } catch (e) {
      console.error("[高德Key助手] 重新扫描失败", e);
      setPhase("error", e.message || String(e));
    } finally {
      state.loading = false;
      persistStatus();
      updateBadge();
      renderDashboard();
    }
  }

  function scrollToPanel() {
    state.minimized = false;
    renderDashboard();
    document.getElementById(DASHBOARD_ID)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function tryInject(retries = 0) {
    if (!isConsolePage()) return;

    setPhase(retries === 0 ? "injecting" : state.phase, retries === 0 ? "正在注入数据面板到页面顶部…" : state.message);

    ensurePanel();

    if (retries === 0) {
      setPhase("idle", "面板已就绪，正在加载 Key 列表…");
      loadKeyListOnly();
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "START_SCAN") {
      startScan().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg?.type === "SCROLL_TO_PANEL") {
      scrollToPanel();
      sendResponse({ ok: true });
      return true;
    }
    if (msg?.type === "GET_STATUS") {
      sendResponse({
        phase: state.phase,
        message: state.message,
        rowCount: state.rows.length,
        loading: state.loading,
      });
      return true;
    }
    return false;
  });

  function boot() {
    if (!isConsolePage()) return;
    setPhase("waiting", "页面加载中，即将显示 Key 用量看板…");
    tryInject(0);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  let lastUrl = location.href;
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      if (isConsolePage() && !document.getElementById(DASHBOARD_ID)) {
        tryInject(0);
      }
    }
  }, 1000);
})();
