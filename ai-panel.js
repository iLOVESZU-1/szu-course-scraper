// Lives only in the extension popup, never in the university page.
function bindAi() {
  const settingsKey = "courseScraper:aiProvider";
  const presets = [
    ["周五连休", "周五、周六、周日都不上课，优先连休。", { freeDays: [5, 6, 7], strategy: "long-break" }],
    ["控制早晚课", "每周早课最多一天，晚课最多两天，每天最多连上四节。", { maxEarlyDays: 1, maxEveningDays: 2, maxConsecutive: 4 }],
    ["常规三天", "只算常规日，最多三天上课，尽量连休。", { dayMode: "regular", maxDays: 3, strategy: "long-break" }]
  ];
  const dialog = els.aiDialog;
  const offline = location.protocol === "file:";
  let preview = null;
  let request = null;
  let requestId = 0;
  let configLoaded = false;
  let keyEpoch = 0;
  let working = false;

  function feedback(message = "") {
    els.aiStatus.textContent = message;
    els.aiStatus.hidden = !message;
  }
  function busy(value) {
    working = value;
    for (const input of dialog.querySelectorAll("input,textarea,button")) {
      if (input !== els.closeAi && input !== els.interpretAi) input.disabled = value;
    }
    els.interpretAi.disabled = offline || (value && !request);
    els.interpretAi.textContent = request ? "取消请求" : "解析要求";
    els.applyAi.disabled = value || !els.aiItems.querySelector("input:checked") || !getCandidateCourses().length;
    els.closeAi.disabled = value && !request;
  }
  function showPreview(rules, unsupported = [], active = false) {
    preview = rules;
    els.aiItems.replaceChildren();
    els.aiReview.hidden = !rules;
    els.aiReviewTitle.textContent = active ? "正在使用的要求" : "核对要求";
    els.aiUnmet.textContent = unsupported.length ? "未纳入排课 · " + unsupported.join("、") : "";
    els.aiUnmet.hidden = !unsupported.length;
    if (rules) for (const item of AiPlanner.describe(rules)) {
      const row = document.createElement("label");
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = true;
      check.value = item.key;
      check.onchange = () => { busy(false); feedback(); };
      row.className = "line";
      row.append(check, document.createTextNode(item.text));
      els.aiItems.append(row);
    }
    feedback(getCandidateCourses().length ? "" : "还没有候选班。先在课程库读完本栏目，或手动加课。");
    busy(false);
    if (rules) dialog.querySelector(".ai-scroll").scrollTop = dialog.querySelector(".ai-scroll").scrollHeight;
  }

  for (const [label, text, rules] of presets) {
    const button = document.createElement("button");
    button.textContent = label;
    button.title = text;
    button.onclick = () => {
      els.aiText.value = text;
      els.aiSettings.open = false;
      showPreview(rules);
    };
    els.aiPresets.append(button);
  }

  function providerName() {
    try { els.aiProvider.textContent = new URL(AiClient.endpoint(els.aiBase.value)).host; }
    catch { els.aiProvider.textContent = "兼容 OpenAI 格式"; }
  }
  async function refreshKey() {
    const current = ++keyEpoch;
    const url = els.aiBase.value;
    els.aiKey.value = "";
    providerName();
    if (offline || !url) return;
    try {
      const value = await AiClient.loadKey(url);
      if (keyEpoch === current && dialog.open && els.aiBase.value === url) els.aiKey.value = value;
    } catch { /* Validate an unfinished URL only on submit. */ }
  }
  els.aiBase.oninput = refreshKey;
  els.aiKey.oninput = () => { keyEpoch++; };
  els.forgetAi.onclick = async () => {
    keyEpoch++;
    els.aiKey.value = "";
    try { await AiClient.clearKey(); feedback("已清除本次会话的所有 API 密钥。"); }
    catch (error) { feedback(error.message); }
  };
  els.aiText.oninput = () => showPreview(null);
  els.openAi.onclick = async () => {
    if (state.busy || !state.ready) return;
    els.aiCount.textContent = getCandidateCourses().length + " 个候选班";
    els.removeAi.hidden = !state.aiRules;
    els.aiShare.checked = false;
    if (offline) {
      els.aiShare.parentElement.hidden = els.aiSettings.hidden = true;
      els.aiDisclosure.textContent = "离线预览仅支持上方的免 API 试排。安装插件后可配置自己的 AI 服务。";
    }
    dialog.showModal();
    showPreview(state.aiRules, [], Boolean(state.aiRules));
    if (!configLoaded && !offline) {
      configLoaded = true;
      const config = (await storageGet([settingsKey]))[settingsKey];
      if (config && !els.aiBase.value && !els.aiModel.value) {
        els.aiBase.value = config.baseUrl;
        els.aiModel.value = config.model;
      }
      els.aiSettings.open = !state.aiRules && !els.aiBase.value;
    }
    if (dialog.open) refreshKey();
  };

  function stop() {
    requestId++;
    request?.abort();
    request = null;
    busy(false);
  }
  dialog.oncancel = event => { if (working && !request) event.preventDefault(); };
  dialog.onclose = () => {
    stop();
    keyEpoch++;
    els.aiKey.value = "";
    els.aiText.value = "";
    els.aiShare.checked = false;
    preview = null;
  };
  els.closeAi.onclick = () => dialog.close();
  els.interpretAi.onclick = async () => {
    if (request) { stop(); feedback("请求已取消。"); return; }
    if (offline || working || !dialog.open) return;
    const id = ++requestId;
    const baseUrl = els.aiBase.value.trim(), model = els.aiModel.value.trim();
    const key = els.aiKey.value.trim();
    const text = els.aiText.value.trim();
    let parsed;
    try {
      if (!text) throw new Error("请先写下排课要求，或点一条免 API 示例。");
      if (!baseUrl || !model || !key) els.aiSettings.open = true;
      const url = new URL(AiClient.endpoint(baseUrl));
      if (!model) throw new Error("请填写模型名称。");
      if (!key && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("请填写此服务的 API Key。");
      const prompt = AiPlanner.request(text, getCandidateCourses(), els.aiShare.checked);
      const signal = (request = new AbortController()).signal;
      busy(true);
      feedback("正在连接 " + url.host + "，请保持弹窗打开…");
      await AiClient.authorize(baseUrl);
      if (signal.aborted || !dialog.open) return;
      await Promise.all([AiClient.saveKey(baseUrl, key), storageSet({ [settingsKey]: { baseUrl, model } })]);
      const reply = await AiClient.complete({ baseUrl, model, key, signal, ...prompt });
      if (signal.aborted || !dialog.open) return;
      parsed = AiPlanner.parse(reply);
    } catch (error) {
      if (id === requestId) {
        if (!parsed) els.aiSettings.open = true;
        feedback(error.message || "无法解析要求，请重试。");
      }
    } finally {
      if (id === requestId) {
        request = null;
        busy(false);
      }
    }
    if (parsed && id === requestId) {
      els.aiSettings.open = false;
      showPreview(parsed.rules, parsed.unsupported);
    }
  };

  els.applyAi.onclick = () => {
    if (!preview || working || state.busy || !dialog.open) return;
    const selected = [...els.aiItems.querySelectorAll("input:checked")];
    if (!selected.length) return;
    const rules = Object.fromEntries(selected.map(({ value }) => [value, preview[value]]));
    busy(true);
    feedback("本地排课中…");
    generateSchedulePlans(rules, error => {
      busy(false);
      if (error) feedback(error + " 原方案已保留。");
      else dialog.close();
    });
  };
  els.removeAi.onclick = () => {
    if (!state.aiRules || working) return;
    changeAiRules(null);
    invalidatePlans();
    renderCurrentView();
    dialog.close();
    setStatus("已停用 AI 要求，保留原有手动限制。", "ok");
  };
}

function changeAiRules(rules) {
  for (const [key, control] of [["strategy", els.strategySelect], ["dayMode", els.dayMode]]) {
    if (rules?.[key]) {
      state.aiPrevious[key] ??= control.value;
      control.value = rules[key];
    } else if (state.aiPrevious[key]) {
      control.value = state.aiPrevious[key];
      delete state.aiPrevious[key];
    }
  }
  state.aiRules = rules;
  els.openAi.classList.toggle("applied", Boolean(rules));
  els.aiLabel.textContent = rules ? "AI 要求 · " + Object.keys(rules).length : "AI 排课";
  els.openAi.title = rules ? AiPlanner.describe(rules).map(item => item.text).join("\n") : "用自己的话安排课程";
  togglePlanningMode();
}
