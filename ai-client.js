// Popup only. No access to course pages or storage.local.
(() => {
  const keyPrefix = "courseScraper:aiKey:";
  const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
  const maxBytes = 512 * 1024;
  const timeoutMs = 60000;

  function endpoint(baseUrl) {
    const raw = typeof baseUrl === "string" ? baseUrl.trim() : "";
    const invalid = new Error("请填写完整的 API 地址，不要包含账号、参数或锚点。");
    const authority = /^https?:\/\/([^/]+)/i.exec(raw)?.[1];
    if (!authority || raw.length > 2048 || /[\s\\?#\x00-\x1f\x7f]/.test(raw) || /[@*%]/.test(authority)) throw invalid;
    let url;
    try { url = new URL(raw); } catch { throw invalid; }
    // IDNA normalization can turn a full-width asterisk into a permission wildcard.
    if (!url.hostname.startsWith("[") && !url.hostname.split(".").every(label => /^[a-z0-9_-]{1,63}$/i.test(label))) throw invalid;
    // Reject alternate integer/octal host spellings that URL normalizes to loopback.
    if (localHosts.has(url.hostname) && authority.toLowerCase().replace(/:\d+$/, "") !== url.hostname) throw invalid;
    if (url.protocol !== "https:" && !localHosts.has(url.hostname)) {
      throw new Error("远程 API 需要 HTTPS。HTTP 仅支持 localhost、127.0.0.1 或 [::1]。");
    }
    const path = url.pathname.replace(/\/+$/, "");
    return url.origin + path + (path.endsWith("/chat/completions") ? "" : "/chat/completions");
  }

  // Invoke immediately, before any await, to keep the browser's user gesture.
  function browserCall(area, method, argument, message) {
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error(message));
      try {
        const pending = area[method](argument, result => {
          if (chrome.runtime?.lastError) fail();
          else resolve(result);
        });
        pending?.then(resolve, fail);
      } catch { fail(); }
    });
  }

  async function authorize(baseUrl) {
    const url = new URL(endpoint(baseUrl));
    // Chromium's host permission covers the hostname, not an individual port.
    const origins = [url.protocol + "//" + url.hostname + "/*"];
    const granted = await browserCall(globalThis.chrome?.permissions, "request", { origins },
      "无法申请 API 站点权限，请检查地址并重新加载扩展。");
    if (granted !== true) throw new Error("未授权该 API 站点，未发送排课要求。");
  }

  function session(method, argument) {
    return browserCall(globalThis.chrome?.storage?.session, method, argument,
      "无法访问本次浏览器会话中的 API 密钥，请重新加载扩展。");
  }

  function keyValue(value = "") {
    if (typeof value !== "string" || value.length > 4096 || /[^\x21-\x7e]/.test(value.trim())) {
      throw new Error("请检查 API 密钥，去掉多余空格或换行。");
    }
    return value.trim();
  }

  async function saveKey(baseUrl, key) {
    const name = keyPrefix + endpoint(baseUrl);
    const value = keyValue(key);
    if (value) await session("set", { [name]: value });
    else await session("remove", name);
  }

  async function loadKey(baseUrl) {
    const name = keyPrefix + endpoint(baseUrl);
    const data = await session("get", name);
    return keyValue(data?.[name]);
  }

  async function clearKey() {
    const keys = Object.keys(await session("get", null)).filter(name => name.startsWith(keyPrefix));
    if (keys.length) await session("remove", keys);
  }

  class ApiError extends Error {}

  async function readReply(response) {
    if (response.redirected) throw new ApiError("API 地址发生跳转，请改填最终地址。");
    if (!response.ok) {
      const hint = {
        400: "请检查模型名称和接口格式。",
        401: "请检查 API 密钥。", 403: "请检查密钥和模型权限。",
        404: "请检查 API 地址和模型名称。", 429: "请求过多或额度不足，请稍后再试。"
      }[response.status] || "请检查服务状态后重试。";
      throw new ApiError("AI 服务返回 HTTP " + response.status + "。" + hint);
    }
    const tooLarge = new ApiError("AI 回复过长，请简化排课要求。");
    if (Number(response.headers.get("content-length")) > maxBytes) throw tooLarge;
    const invalid = new ApiError("AI 回复格式不符，请选择兼容 Chat Completions 的模型。");
    if (!response.body) throw invalid;
    // Bound decoded bytes even when there is no Content-Length, or the body is compressed.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw tooLarge;
      text += decoder.decode(value, { stream: true });
    }
    let choice;
    try { choice = JSON.parse(text + decoder.decode())?.choices?.[0]; } catch { throw invalid; }
    if (choice?.finish_reason === "length") throw new ApiError("AI 回复被截断，请缩短要求或换用其他模型。");
    const content = choice?.message?.content;
    if (typeof content !== "string" || !content.trim()) throw invalid;
    return content.trim();
  }

  async function complete({ baseUrl, model, key, system, user, signal }) {
    const url = endpoint(baseUrl);
    const token = keyValue(key);
    if (!token && !localHosts.has(new URL(url).hostname)) throw new Error("请填写该站点的 API 密钥。");
    if (typeof model !== "string" || !model.trim()) throw new Error("请填写模型名称。");
    if (![system, user].every(text => typeof text === "string" && text.trim())) throw new Error("请填写排课要求。");
    const cancelled = new Error("已取消 AI 请求。");
    if (signal?.aborted) throw cancelled;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, timeoutMs);
    try {
      const response = await fetch(url, {
        method: "POST", signal: controller.signal, redirect: "error", credentials: "omit",
        referrerPolicy: "no-referrer", cache: "no-store",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
        body: JSON.stringify({
          model: model.trim(), stream: false,
          messages: [{ role: "system", content: system }, { role: "user", content: user }]
        })
      });
      const reply = await readReply(response);
      if (controller.signal.aborted) throw cancelled;
      return reply;
    } catch (error) {
      // Never display provider bodies, credentials or arbitrary network exceptions.
      if (signal?.aborted) throw cancelled;
      if (controller.signal.aborted) throw new Error("AI 请求超时，请稍后重试。");
      if (error instanceof ApiError) throw error;
      throw new Error("无法连接 AI 服务，请检查 API 地址、网络和站点权限。");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      controller.abort();
    }
  }

  const api = { endpoint, authorize, complete, saveKey, loadKey, clearKey };
  globalThis.AiClient = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
