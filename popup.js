const CONSOLE_HOME = "https://console.amap.com/dev/index";

const PHASE_TEXT = {
  idle: "尚未开始",
  waiting: "等待页面加载",
  injecting: "正在注入面板",
  fetching_list: "正在获取 Key 列表",
  scanning: "正在扫描调用量",
  success: "扫描成功",
  empty: "未找到 Key",
  error: "扫描失败",
  wrong_page: "当前不是高德控制台",
};

function renderStatus(st) {
  const box = document.getElementById("status");
  const title = box.querySelector(".status-title");
  const detail = box.querySelector(".status-detail");

  if (!st) {
    box.className = "status-box warn";
    title.textContent = "暂无状态";
    detail.textContent = "请先打开高德控制台页面，然后点击「在本页开始扫描」。";
    return;
  }

  const phaseLabel = PHASE_TEXT[st.phase] || st.phase || "未知";
  let cls = "status-box";
  if (st.phase === "success") cls += " ok";
  else if (st.phase === "error" || st.phase === "empty") cls += " err";
  else if (st.phase === "scanning" || st.phase === "fetching_list") cls += " warn";
  box.className = cls;

  title.textContent = phaseLabel;
  const lines = [];
  if (st.message) lines.push(st.message);
  if (st.phase === "scanning" && st.progressTotal) {
    lines.push(`进度：${st.progressDone || 0} / ${st.progressTotal}`);
  }
  if (st.rowCount != null && st.phase === "success") {
    lines.push(`共 ${st.rowCount} 个 Key，闲置 ${st.idleCount ?? 0} 个`);
  }
  if (st.lastScanAt) {
    lines.push(`上次扫描：${new Date(st.lastScanAt).toLocaleString("zh-CN")}`);
  }
  if (st.pageUrl) lines.push(`页面：${st.pageUrl}`);
  detail.textContent = lines.join("\n") || "—";
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function loadStatus() {
  const data = await chrome.storage.local.get("amapHelperStatus");
  renderStatus(data.amapHelperStatus);
}

async function sendToTab(message) {
  const tab = await getActiveTab();
  if (!tab?.id) throw new Error("找不到当前标签页");
  if (!tab.url?.includes("console.amap.com")) {
    throw new Error("请先打开高德控制台（console.amap.com）");
  }
  return chrome.tabs.sendMessage(tab.id, message);
}

document.getElementById("btn-open").addEventListener("click", async () => {
  const tab = await getActiveTab();
  if (tab?.id) {
    await chrome.tabs.update(tab.id, { url: CONSOLE_HOME });
  } else {
    await chrome.tabs.create({ url: CONSOLE_HOME });
  }
  window.close();
});

document.getElementById("btn-scan").addEventListener("click", async () => {
  const btn = document.getElementById("btn-scan");
  btn.disabled = true;
  btn.textContent = "正在发送指令…";
  try {
    await sendToTab({ type: "START_SCAN" });
    btn.textContent = "已触发扫描，请看网页顶部面板";
    setTimeout(loadStatus, 500);
  } catch (e) {
    alert(e.message || String(e));
    btn.textContent = "在本页开始 / 重新扫描";
  } finally {
    setTimeout(() => {
      btn.disabled = false;
      if (btn.textContent.startsWith("已触发")) {
        btn.textContent = "在本页开始 / 重新扫描";
      }
    }, 2000);
  }
});

document.getElementById("btn-scroll").addEventListener("click", async () => {
  try {
    await sendToTab({ type: "SCROLL_TO_PANEL" });
    window.close();
  } catch (e) {
    alert(e.message || String(e));
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.amapHelperStatus) {
    renderStatus(changes.amapHelperStatus.newValue);
  }
});

loadStatus();
