/** 扩展图标角标与状态同步 */
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "SET_BADGE") {
    const { text, color, title } = msg;
    chrome.action.setBadgeText({ text: text ?? "" });
    if (color) chrome.action.setBadgeBackgroundColor({ color });
    if (title) chrome.action.setTitle({ title });
    sendResponse({ ok: true });
    return true;
  }
  return false;
});
