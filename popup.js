const LAST_RESULT_KEY = "courseScraper:lastResult";
const FILTER_PREFS_KEY = "courseScraper:categoryFilters";
const POPUP_SOURCE = `course-scraper-popup:${chrome.runtime.getManifest().version}`;

// Keep in sync with manifest.json and content-script.js.
const COURSE_ORIGINS = new Set([
  "http://bkxk.szu.edu.cn",
  "https://bkxk.szu.edu.cn",
  "https://bkxk.webvpn.szu.edu.cn"
]);

function isSupportedCourseUrl(url) {
  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) && COURSE_ORIGINS.has(parsed.origin);
  } catch {
    return false;
  }
}

const state = {
  activeTabId: null,
  currentUrl: "",
  currentHost: "",
  result: null,
  planResult: null,
  activePlanIndex: -1,
  timeRules: {},
  aiRules: null,
  aiPrevious: {},
  exportMode: "detailed",
  excludedCategories: new Set(),
  deletedCourseKeys: new Set(),
  rules: new Map(),
  manualCourses: [],
  openRule: "",
  courseGroups: [],
  selectedGroupKeys: new Set(),
  pendingAsyncScrape: false,
  gapBase: null,
  busy: false,
  ready: false
};

const fields = [
  "courseName",
  "courseNumber",
  "courseTotalNumber",
  "classNumber",
  "sections",
  "credits",
  "teacher",
  "weeks",
  "time"
];

const labels = {
  courseName: "课程名称",
  courseNumber: "课程号",
  courseTotalNumber: "课程总号",
  classNumber: "教学班号",
  sections: "节数",
  credits: "学分",
  teacher: "老师",
  weeks: "周数",
  time: "时间",
  courseCategory: "课程类别",
  courseNature: "课程性质",
  source: "来源",
  rawText: "原文"
};

const els = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
const tabs = [...document.querySelectorAll("nav [data-panel]")];

function openPanel(id) {
  for (const tab of tabs) {
    const active = tab.dataset.panel === id;
    tab.setAttribute("aria-pressed", String(active));
    els[tab.dataset.panel].hidden = !active;
  }
  document.querySelector("main").scrollTop = 0;
  if (id === "rules") renderRules();
}

bindRules();
bindAi();
for (const tab of tabs) tab.addEventListener("click", () => openPanel(tab.dataset.panel));
for (const button of [els.optionsButton, els.filterButton]) {
  const panel = els[button.getAttribute("aria-controls")];
  button.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    button.setAttribute("aria-expanded", String(!panel.hidden));
  });
}
els.groupSearch.addEventListener("input", renderCourseGroups);

const categoryFilters = [
  { key: "public-elective", element: els.filterPublicElective },
  { key: "public-required", element: els.filterPublicRequired },
  { key: "professional-elective", element: els.filterProfessionalElective },
  { key: "professional-required", element: els.filterProfessionalRequired },
  { key: "sports", element: els.filterSports },
  { key: "mooc", element: els.filterMooc }
];

document.addEventListener("DOMContentLoaded", () => {
  init().catch(() => setStatus("读取本地数据失败，请重新打开扩展。", "warn"));
});

function readSelectedGroups(acrossPages) {
  if (!state.ready || state.busy) return;
  const selectedGroupKeys = selectedGroups().map((group) => group.key);
  if (!selectedGroupKeys.length) {
    setStatus("请先读取并勾选至少一个课程大类", "warn");
    return;
  }
  return runScrape(acrossPages ? "EXPAND_SELECTED_COURSES_ALL_PAGES" : "EXPAND_SELECTED_COURSES", {
    selectedGroupKeys,
    ...(acrossPages ? getCrawlOptions() : {})
  });
}

els.expandAndScrape.addEventListener("click", () => readSelectedGroups(false));
els.expandAllPages.addEventListener("click", () => readSelectedGroups(true));
els.scanCourseGroups.addEventListener("click", scanCourseGroups);
els.scanAllPages.addEventListener("click", () => scanPages(true, true));
els.scanDirectory.addEventListener("click", () => scanPages(true, false));
els.pauseScan.addEventListener("click", async () => {
  els.pauseScan.disabled = true;
  try {
    const response = await postMessageToActiveTab({ source: POPUP_SOURCE, type: "PAUSE_SCAN" });
    if (response?.paused) setStatus("正在暂停，保留已读完整页…", "");
    else els.pauseScan.disabled = false;
  } catch {
    setScanProgress(false);
    setBusy(false);
    setStatus("选课页连接已中断。回到原栏目，重新点击同一读取按钮继续。", "warn");
  }
});

// A checked course can belong to a different SZU category or be newly
// selected after the last scan. Show the gap before the user makes a plan.
const pendingButtons = [...document.querySelectorAll("button.pending")];
function missingGroups() {
  const result = state.result;
  if (!result?.courses?.length || result.directPublic || result.scope?.startsWith("校公选课")) return [];
  const numbers = new Set(result.courses.map(course => normalized(course.courseNumber)).filter(Boolean));
  const names = new Set(result.courses.map(course => normalized(course.courseName)));
  const unnumbered = new Set(result.courses.filter(course => !course.courseNumber).map(course => normalized(course.courseName)));
  return selectedGroups().filter(group => group.courseNumber
    ? !numbers.has(normalized(group.courseNumber)) && !unnumbered.has(normalized(group.courseName))
    : !names.has(normalized(group.courseName)));
}

for (const button of pendingButtons) button.addEventListener("click", () => {
  const groups = missingGroups();
  if (!groups.length || !state.ready || state.busy) return;
  const dialog = els.pendingDialog;
  els.pendingNames.replaceChildren(...groups.map(group =>
    ruleElement("li", "", [group.courseName, group.courseNumber].filter(Boolean).join(" · "))));
  dialog.returnValue = "cancel";
  dialog.onclose = () => {
    if (dialog.returnValue !== "read" || !state.ready || state.busy) return;
    const selectedGroupKeys = missingGroups().map(group => group.key);
    if (selectedGroupKeys.length) runScrape("EXPAND_MISSING_COURSES_ALL_PAGES", {
      ...getCrawlOptions(), selectedGroupKeys, appendMissing: true,
      baseHost: state.currentHost, baseCourses: state.result.courses,
      baseProcessedGroupKeys: state.result.processedGroupKeys || []
    });
  };
  dialog.showModal();
});

function changeVisibleSelection(checked) {
  for (const group of searchedGroups()) {
    if (checked) state.selectedGroupKeys.add(group.key);
    else state.selectedGroupKeys.delete(group.key);
  }
  renderCourseGroups();
  persistGroupCache();
  refreshAfterGroupSelection();
}

els.selectAllGroups.addEventListener("click", () => changeVisibleSelection(true));
els.clearAllGroups.addEventListener("click", () => changeVisibleSelection(false));

function confirmClear(title, text, action, confirmLabel = "确认清空") {
  els.confirmClear.querySelector('[value="yes"]').textContent = confirmLabel;
  els.confirmTitle.textContent = title;
  els.confirmText.textContent = text;
  els.confirmClear.returnValue = "no";
  els.confirmClear.onclose = () => {
    if (els.confirmClear.returnValue === "yes") action();
  };
  els.confirmClear.showModal();
}

els.clearGroupCache.addEventListener("click", () => confirmClear("清空课程列表", "将移除大类和勾选，保留已读取的教学班。原排课方案会失效。", async () => {
  state.courseGroups = [];
  state.selectedGroupKeys.clear();
  els.groupSearch.value = "";
  await storageRemove([groupCacheKeyForHost(state.currentHost), scannedKey()]);
  renderCourseGroups();
  refreshAfterGroupSelection();
  setStatus("已清空课程大类，已读取的教学班仍可用于排课。", "ok");
}));

els.clearAllCache.addEventListener("click", () => confirmClear("清空本站缓存", "将清空本站课程、手动添加的课、勾选、排课要求及方案。教务系统中的志愿保持不变。", clearAllCourseCache));

els.showEnrollment.addEventListener("click", async () => {
  const plan = state.planResult?.plans[state.activePlanIndex];
  if (!state.ready || state.busy || !plan?.courses.length) return;
  if (!chrome.runtime.getManifest().content_scripts?.[0]?.js?.includes("enrollment-flow.js")) {
    setStatus("请在扩展管理页重新加载深大排课助手，再刷新选课页。", "warn");
    return;
  }
  // The page gets just the currently selected combination. No raw webpage,
  // rule set, alternate classes, storage token or URL is sent with it.
  const courses = plan.courses.map(course => ({
    courseNumber: course.courseNumber, courseTotalNumber: course.courseTotalNumber,
    courseName: course.courseName, classNumber: course.classNumber, teacher: course.teacher,
    time: course.time, weeks: course.weeks, sections: course.sections, credits: course.credits,
    manual: Boolean(course.manualSlots || course.source === "手动添加")
  }));
  try {
    setBusy(true);
    const reply = await sendToActiveTab("SHOW_ENROLLMENT", {
      label: els.viewTitle.textContent, host: state.currentHost, courses
    });
    if (!reply?.ok || !reply.opened) throw new Error(reply?.error || "请重新加载新版扩展并打开选课列表。");
    setStatus("网页已打开按表选课。请在左侧核对班级，再确认选课或开启余位监测。", "ok");
  } catch (error) {
    setStatus(error.message || "打开按表选课失败，请重新加载插件。", "warn");
  } finally {
    setBusy(false);
  }
});

els.showCalendar.addEventListener("click", async () => {
  if (state.activePlanIndex < 0) {
    setStatus("请先生成并选择一个排课方案", "warn");
    return;
  }
  const courses = getVisibleCourses();
  if (!courses.length) {
    setStatus("当前排课方案没有可预览的课程", "warn");
    return;
  }
  try {
    const response = await sendToActiveTab("SHOW_CALENDAR", calendarPayload(courses));
    if (!response?.ok) {
      throw new Error(response?.error || "无法生成网页课程表");
    }
    const courseNames = [...new Set(courses.map((course) => String(course.courseName || "").trim()).filter(Boolean))];
    setStatus(`已在网页中生成 ${courseNames.length} 门课的课表，可切换教学周`, "ok");
  } catch (error) {
    setStatus(error.message || "无法生成网页课程表", "warn");
  }
});


els.copyCsv.addEventListener("click", async () => {
  await copyText(toCsv(getVisibleCourses(), state.exportMode), `${exportModeLabel()} CSV 已复制`);
});

els.copyJson.addEventListener("click", async () => {
  await copyText(JSON.stringify(toExportCourses(getVisibleCourses(), state.exportMode), null, 2), `${exportModeLabel()} JSON 已复制`);
});

els.downloadCsv.addEventListener("click", () => {
  downloadText(`${fileStem()}.csv`, "\ufeff" + toCsv(getVisibleCourses(), state.exportMode), "text/csv;charset=utf-8");
});

els.downloadJson.addEventListener("click", () => {
  downloadText(
    `${fileStem()}.json`,
    JSON.stringify(toExportCourses(getVisibleCourses(), state.exportMode), null, 2),
    "application/json;charset=utf-8"
  );
});

els.downloadAllPlans.addEventListener("click", () => {
  if (!state.planResult?.plans?.length) {
    return;
  }
  const payload = {
    strategy: state.planResult.strategy,
    constraints: state.planResult.constraints,
    generatedAt: state.planResult.generatedAt,
    plans: state.planResult.plans.map((plan) => ({
      id: plan.id,
      layout: plan.layoutIndex + 1,
      variant: plan.variantIndex + 1,
      truncated: plan.truncated,
      label: plan.label,
      metrics: plan.metrics,
      courses: toExportCourses(plan.courses, state.exportMode)
    }))
  };
  downloadText(
    `${fileStem("all-plans")}.json`,
    JSON.stringify(payload, null, 2),
    "application/json;charset=utf-8"
  );
});

els.generatePlans.addEventListener("click", () => generateSchedulePlans());
els.expandAdvanced.addEventListener("click", () => {
  els.advancedOptions.hidden = !els.advancedOptions.hidden;
  els.expandAdvanced.setAttribute("aria-expanded", String(!els.advancedOptions.hidden));
});

for (const input of [els.planningMode, els.strategySelect, els.dayMode, els.maxDaysSelect, els.extraWeeks, els.earlyPolicySelect, els.eveningPolicySelect]) {
  input.addEventListener("change", () => {
    const key = input === els.strategySelect ? "strategy" : input === els.dayMode ? "dayMode" : "";
    if (key && state.aiRules?.[key]) {
      delete state.aiPrevious[key];
      const rules = { ...state.aiRules };
      delete rules[key];
      changeAiRules(Object.keys(rules).length ? rules : null);
    }
    togglePlanningMode();
    if (state.planResult) {
      invalidatePlans();
      renderCurrentView();
      setStatus("排课条件已修改，请重新生成方案。", "");
    }
    persistPlanSession();
  });
}

function syncTimeGrid() {
  const count = Object.values(state.timeRules).reduce((sum, list) => sum + list.length, 0);
  els.editTimeGrid.classList.toggle("active", Boolean(count));
  els.editTimeGrid.textContent = count ? "指定时间 " + count : "指定时间";
  els.editTimeGrid.title = count ? "已设置 " + count + " 项时间要求，点击修改" : "指定哪天、哪一节必须有课或无课";
}

els.editTimeGrid.addEventListener("click", () => {
  if (state.busy || !state.ready) return;
  openTimeGrid(state.timeRules, rules => {
    const next = Object.fromEntries(Object.entries(rules).filter(([, list]) => list.length));
    if (sameConstraints(state.timeRules, next)) return;
    state.timeRules = next;
    syncTimeGrid();
    invalidatePlans();
    renderCurrentView();
    setStatus((Object.keys(next).length ? "时间要求已保存" : "已清除时间要求") + "，请重新生成方案。", "ok");
  });
});

els.planSelect.addEventListener("change", () => {
  if (els.planSelect.value === "") return;
  const layout = Number(els.planSelect.value);
  showPlan(state.planResult.plans.findIndex(plan => plan.layoutIndex === layout));
});
els.variantSelect.addEventListener("change", () => showPlan(Number(els.variantSelect.value)));

els.showCandidates.addEventListener("click", () => {
  state.activePlanIndex = -1;
  els.planSelect.value = "";
  els.variantRow.hidden = true;
  els.planMeta.textContent = "";
  closeCalendar();
  renderCurrentView();
  persistPlanSession();
  setStatus(`已显示 ${getCandidateCourses().length} 个候选教学班`, "ok");
});

for (const filter of categoryFilters) {
  filter.element.addEventListener("change", async () => {
    if (filter.element.checked) {
      state.excludedCategories.add(filter.key);
    } else {
      state.excludedCategories.delete(filter.key);
    }
    await persistCategoryFilters();
    renderCourseGroups();
    refreshAfterCourseEdit("课程类别筛选已更新");
  });
}

els.resetCourseEdits.addEventListener("click", async () => {
  state.excludedCategories.clear();
  state.deletedCourseKeys.clear();
  for (const [key, rule] of state.rules) {
    if (rule.mode === "blocked") state.rules.delete(key);
  }
  for (const filter of categoryFilters) {
    filter.element.checked = false;
  }
  await Promise.all([
    persistRules(),
    storageSet({ [filterKey()]: [] }),
    storageSet({ [deletedCoursesKeyForHost(state.currentHost)]: [] })
  ]);
  renderCourseGroups();
  refreshAfterCourseEdit("已恢复屏蔽项，保留必排和学分要求");
});

for (const input of document.querySelectorAll("input[name='exportMode']")) {
  input.addEventListener("change", () => {
    if (input.checked) {
      state.exportMode = input.value;
      persistPlanSession();
      setStatus(`已切换为${exportModeLabel()}导出`, "ok");
    }
  });
}

chrome.runtime.onMessage.addListener((message, sender) => {
  if (!state.ready || sender?.tab?.id !== state.activeTabId || message?.source !== "course-scraper-content") {
    return;
  }

  if (message.type === "SCRAPE_RESULT" && resultBelongsHere(message.result)) {
    state.pendingAsyncScrape = false;
    setBusy(false);
    finishScrape(message.result);
  }

  if (message.type === "SCRAPE_PROGRESS") {
    setStatus(message.text || "正在展开课程详情...", message.tone || "");
  }

  if (message.type === "PREVIEW_DONE") {
    state.pendingAsyncScrape = false;
    setBusy(false);
    setStatus(`网页预览已生成，共 ${message.count || 0} 个教学班`, "ok");
  }

  if (message.type === "SCRAPE_ERROR") {
    state.pendingAsyncScrape = false;
    state.gapBase = null;
    setBusy(false);
    setStatus(message.error || "展开读取失败，请刷新页面后重试。", "warn");
  }
});

function filterKey() {
  return `${FILTER_PREFS_KEY}:${state.currentHost}`;
}

function scannedKey() {
  return `courseScraper:scanned:${state.currentHost}`;
}

function mergeGroups(groups) {
  const byKey = new Map(state.courseGroups.map((group) => [group.key, group]));
  for (const group of groups) byKey.set(group.key, group);
  const added = byKey.size - state.courseGroups.length;
  state.courseGroups = [...byKey.values()];
  return added;
}

async function init() {
  const [tab] = await queryTabs({ active: true, currentWindow: true });
  if (!tab?.id || !isSupportedCourseUrl(tab.url)) {
    els.hostLabel.textContent = "未连接选课页";
    els.welcomeTitle.textContent = "请切换到深大本科选课页";
    els.welcomeText.textContent = "在选课网站打开课程列表后，再点击工具栏中的排课助手。";
    setStatus("仅支持深大本科选课网站及其 WebVPN 页面。", "warn");
    setBusy(false);
    return;
  }
  state.activeTabId = tab.id;
  state.currentUrl = new URL(tab.url).origin;
  state.currentHost = getHost(state.currentUrl);
  els.hostLabel.textContent = state.currentHost;
  const hostKey = resultKeyForHost(state.currentHost);
  const deletedKey = deletedCoursesKeyForHost(state.currentHost);
  const groupKey = groupCacheKeyForHost(state.currentHost);
  const planKey = planCacheKeyForHost(state.currentHost);
  const data = await storageGet([FILTER_PREFS_KEY, filterKey(), LAST_RESULT_KEY, hostKey, deletedKey, groupKey, planKey, scannedKey(), rulesKey(), scanStateKey(), crawlKey()]);
  const scan = data[scanStateKey()];
  const options = data[crawlKey()];
  if (options) {
    els.crawlPageLimit.value = options.maxPages || "";
    els.crawlDelaySeconds.value = String(options.pageDelayMs / 1000);
    els.crawlCourseRegex.value = options.courseRegex || "";
    if (options.maxPages || options.courseRegex) els.optionsButton.click();
  }
  loadRules(data[rulesKey()]);
  // Remove session parameters stored by earlier releases.
  const cleaned = {};
  for (const key of [hostKey, LAST_RESULT_KEY]) {
    const cached = data[key];
    if (isSupportedCourseUrl(cached?.url) && /[?#]/.test(cached.url)) {
      const url = new URL(cached.url);
      cleaned[key] = { ...cached, url: url.origin + url.pathname };
    }
  }
  const result = [hostKey, LAST_RESULT_KEY].map((key) => cleaned[key] || data[key]).find(resultBelongsHere);
  state.excludedCategories = new Set(data[filterKey()] || data[FILTER_PREFS_KEY] || []);
  state.deletedCourseKeys = new Set(data[deletedKey] || []);
  // v0.7 stored exclusions without course/section identifiers. Only migrate
  // matches against the original cached rows, never an unrelated future class.
  if (state.deletedCourseKeys.size && result?.courses?.length) {
    const oldKeys = new Set();
    for (const course of result.courses) {
      const oldKey = courseKey(course, true);
      if (state.deletedCourseKeys.has(oldKey)) {
        oldKeys.add(oldKey);
        state.deletedCourseKeys.add(courseKey(course));
      }
    }
    if (oldKeys.size) {
      for (const key of oldKeys) state.deletedCourseKeys.delete(key);
      cleaned[deletedKey] = [...state.deletedCourseKeys];
    }
  }
  if (Object.keys(cleaned).length) await storageSet(cleaned);
  state.courseGroups = Array.isArray(data[groupKey]?.groups) ? data[groupKey].groups : [];
  state.selectedGroupKeys = new Set(data[groupKey]?.selectedGroupKeys || []);
  if (Array.isArray(data[scannedKey()])) {
    await acceptGroups(data[scannedKey()], scan?.mode === "all", true, result);
  }
  for (const filter of categoryFilters) filter.element.checked = state.excludedCategories.has(filter.key);
  state.ready = true;
  updateResult(result || null, false, true);
  setBusy(false);
  setStatus(state.courseGroups.length ? "勾选课程后，获取相应的教学班。" : "已连接选课页，可读取当前课程列表。", "ok");
  if (result?.courses?.length || state.manualCourses.length) {
    setStatus(`已恢复 ${getCandidateCourses().length} 个候选教学班`, "ok");
    openPanel("planner");
  }
  restorePlanSession(data[planKey]);
  const problem = ruleProblem(getCandidateCourses());
  if (problem) setStatus(problem, "warn");
  if (scan?.status === "running") {
    openPanel("library");
    setBusy(true);
    setScanProgress(true);
    await followScan();
  } else if (scan?.status === "incomplete" || scan?.partial) {
    setStatus(scan.message || "上次没有读完，回到原栏目点击同一按钮继续。", "warn");
  } else if (data[scannedKey()] && scan?.message) setStatus(scan.message, "ok");
}

// If an incompatible script wrote only the new rows, also repair the saved
// copy. Re-read it first so a newer, complete result is left untouched.
async function repairPartialGap(base) {
  const key = resultKeyForHost(state.currentHost);
  const data = await storageGet([key, LAST_RESULT_KEY]);
  const repaired = {};
  for (const target of [key, LAST_RESULT_KEY]) {
    const latest = data[target];
    if (!resultBelongsHere(latest)) continue;
    const seen = new Set(latest.courses.map(course => courseKey(course)));
    const missing = base.courses.filter(course => !seen.has(courseKey(course)));
    if (!missing.length) continue;
    const courses = [...missing, ...latest.courses];
    repaired[target] = {
      ...latest, url: state.currentUrl, courses, count: courses.length,
      processedGroupKeys: [...new Set([...(base.processedGroupKeys || []), ...(latest.processedGroupKeys || [])])]
    };
  }
  if (Object.keys(repaired).length) {
    await new Promise((resolve, reject) => chrome.storage.local.set(repaired, () => {
      if (chrome.runtime.lastError) reject(new Error("缓存写入失败"));
      else resolve();
    }));
  }
}

function finishScrape(result) {
  const base = state.gapBase;
  state.gapBase = null;
  if (base) {
    const returned = new Set((result?.courses || []).map(course => courseKey(course)));
    if (!resultBelongsHere(result) || base.courses.some(course => !returned.has(courseKey(course)))) {
      setStatus("补读结果不完整，已保留原有列表。请重新打开插件检查。", "warn");
      repairPartialGap(base).catch(() => setStatus("缓存写入失败，请先导出当前列表，再重新打开插件。", "warn"));
      return;
    }
  }
  const before = base ? getCandidateCourses().length : 0;
  updateResult(result);
  const candidates = getCandidateCourses();
  if (candidates.length) openPanel("planner");
  if (result.scanMessage && (!base || result.partial)) {
    setStatus(result.scanMessage, result.partial ? "warn" : "ok");
    return;
  }
  if (base) {
    const left = missingGroups().length;
    const hint = left ? `还有 ${left} 门待补读，请切换到对应栏目。` : "";
    setStatus(`已保留 ${before} 个候选班，新增 ${candidates.length - before} 个。${hint}`, left ? "warn" : "ok");
  }
}

async function runScrape(type, payload = {}) {
  setBusy(true);
  state.pendingAsyncScrape = false;
  state.gapBase = type === "EXPAND_MISSING_COURSES_ALL_PAGES" ? state.result : null;
  if (type.endsWith("_ALL_PAGES")) setScanProgress(true);
  const statusText = {
    EXPAND_MISSING_COURSES_ALL_PAGES: "正在跨页补读，已有教学班将保留。",
    EXPAND_SELECTED_COURSES: "正在展开已勾选大类并读取教学班...",
    EXPAND_SELECTED_COURSES_ALL_PAGES: "正在自动翻页展开并读取已勾选大类...",
    PREVIEW_SELECTED_COURSES: "正在展开已勾选大类并生成网页预览..."
  }[type] || "正在处理...";
  setStatus(statusText, "");
  try {
    const response = await sendToActiveTab(type, payload);
    if (!response?.ok) {
      throw new Error(response?.error || "读取失败");
    }
    if (response.accepted) {
      state.pendingAsyncScrape = true;
      setStatus(response.message || statusText, "");
      return;
    }
    finishScrape(response.result);
  } catch (error) {
    state.gapBase = null;
    const message = error.message || "无法访问当前网页，请刷新后重试。";
    if (type === "EXPAND_MISSING_COURSES_ALL_PAGES" && isStaleContentScriptError(message)) {
      setStatus("旧版页面脚本不支持补读，原有课程未变。请在扩展管理页重新加载插件。", "warn");
    } else if (type === "PREVIEW_SELECTED_COURSES" && isClosedMessagePortError(message)) {
      setStatus("网页预览正在生成，请查看选课页面上方的“我的课表”窗口。", "ok");
    } else if (type === "EXPAND_SELECTED_COURSES" && isClosedMessagePortError(message)) {
      setStatus("展开任务仍可能在页面中继续运行，请稍等结果更新；如无变化再点一次。", "warn");
    } else if (type === "EXPAND_SELECTED_COURSES_ALL_PAGES" && isClosedMessagePortError(message)) {
      setStatus("自动翻页任务可能仍在页面中继续运行，请等待课程表更新。", "warn");
    } else {
      setStatus(message, "warn");
    }
  } finally {
    if (!state.pendingAsyncScrape) {
      setBusy(false);
    }
  }
}

function scanCourseGroups() {
  return scanPages(false);
}

function scanStateKey() {
  return "courseScraper:scanState:" + state.currentHost;
}

function crawlKey() {
  return "courseScraper:crawlOptions:" + state.currentHost;
}

function setScanProgress(visible) {
  els.scanProgress.hidden = !visible;
  els.pauseScan.disabled = !visible;
}

async function acceptGroups(groups, includeNew, acrossPages, result) {
  const known = new Set(state.courseGroups.map(group => group.key));
  const added = mergeGroups(groups);
  if (includeNew) {
    // Don't undo a deliberate uncheck or block when a catalogue is reread.
    for (const { key } of groups) if (!known.has(key)) state.selectedGroupKeys.add(key);
    // A legacy library may contain visible classes but no directory. Turning
    // on directory filtering must not quietly hide those previous classes.
    if (!known.size && groups.length) {
      const numbers = new Set(groups.map(g => normalized(g.courseNumber)).filter(Boolean));
      const names = new Set(groups.map(g => normalized(g.courseName)));
      const previous = new Map();
      for (const c of result?.courses || []) {
        if (c.directPublic || c.source === "深大校公选课" || !c.courseName) continue;
        if (c.courseNumber ? numbers.has(normalized(c.courseNumber)) : names.has(normalized(c.courseName))) continue;
        const key = [c.courseNumber, c.courseName].filter(Boolean).join("|").toLocaleLowerCase("zh-CN");
        previous.set(key, { key, courseName: c.courseName, courseNumber: c.courseNumber || "",
          credits: c.credits || "", courseCategory: c.courseCategory || "", courseNature: c.courseNature || "" });
        state.selectedGroupKeys.add(key);
      }
      mergeGroups([...previous.values()]);
    }
  }
  await persistGroupCache();
  if (acrossPages) await storageRemove([scannedKey()]);
  return added;
}

// Reattach only to an explicitly started job. A status check must never
// inject a script, move the page, or close an enrollment panel.
async function followScan() {
  let info;
  try {
    info = await postMessageToActiveTab({ source: POPUP_SOURCE, type: "GET_SCAN_STATE" });
  } catch { /* navigating or reloading the site interrupts page jobs */ }
  if (els.scanProgress.hidden) return;
  if (info?.active) {
    setStatus(info.message || "正在跨页读取…", "");
    setTimeout(followScan, 1200);
    return;
  }
  const key = resultKeyForHost(state.currentHost);
  const latest = await storageGet([scanStateKey(), scannedKey(), key]);
  const scan = latest[scanStateKey()];
  if (els.scanProgress.hidden) return;
  setScanProgress(false);
  setBusy(false);
  if (scan?.status !== "done") {
    setStatus(scan?.status === "incomplete" ? scan.message : "上次读取中断或在其他标签页运行。请回到原选课页查看或继续。", "warn");
    return;
  }
  if (Array.isArray(latest[scannedKey()])) await acceptGroups(latest[scannedKey()], scan.mode === "all", true, latest[key]);
  if (resultBelongsHere(latest[key]) && (scan.hasResult ?? (scan.mode !== "groups"))) finishScrape(latest[key]);
  else renderCourseGroups();
  setStatus(scan.message || "跨页读取完成。", scan.partial ? "warn" : "ok");
}

async function scanPages(acrossPages, readAllDetails = false) {
  if (!state.ready || state.busy) return;
  setBusy(true);
  setScanProgress(acrossPages);
  setStatus(acrossPages ? "正在逐页读取" + (readAllDetails ? "教学班…" : "目录…") : "正在读取本页课程…", "");
  try {
    const response = acrossPages
      ? await sendToActiveTab("SCAN_COURSE_GROUPS_ALL_PAGES", { ...getCrawlOptions(), readAllDetails })
      : await sendToActiveTab("SCAN_COURSE_GROUPS");
    if (!response?.ok) throw new Error(response?.error || "课程读取失败");
    const back = response.returnedToFirstPage === false ? "，未能返回首页" : "";
    const added = response.groups?.length ? await acceptGroups(response.groups, readAllDetails, acrossPages, response.result) : 0;
    els.groupSearch.value = "";
    const report = response.message || (response.partial ? "已按页数上限停止，未读至末页。" : "");
    if (response.result?.courses?.length) {
      updateResult(response.result, false);
      const candidates = getCandidateCourses().length;
      if (candidates) openPanel("planner");
      const note = candidates ? "" : "请勾选课程或检查屏蔽项。";
      const message = report || `已读 ${response.pages || 1} 页，库中共 ${response.result.courses.length} 个教学班${back}。`;
      setStatus(message + note, response.partial || !candidates ? "warn" : "ok");
      return;
    }
    renderCourseGroups();
    if (!response.groups?.length || readAllDetails) {
      setStatus(report || (readAllDetails ? "未读到教学班。若刚升级，请重新加载插件并刷新选课页。" : "未找到课程，请检查列表或筛选条件。"), "warn");
      return;
    }
    setStatus(report || `已读取 ${response.pages || 1} 页，新增 ${added} 门，累计 ${state.courseGroups.length} 门${back}`, response.partial ? "warn" : "ok");
  } catch (error) {
    setStatus(error.message || "读取失败，请检查选课页。", "warn");
  } finally {
    setScanProgress(false);
    setBusy(false);
  }
}

function getCrawlOptions() {
  const pageLimit = Number.parseInt(els.crawlPageLimit.value, 10);
  const delaySeconds = Math.max(0.5, Math.min(15, Number.parseFloat(els.crawlDelaySeconds.value) || 0.5));
  els.crawlPageLimit.value = pageLimit > 0 ? String(pageLimit) : "";
  els.crawlDelaySeconds.value = String(delaySeconds);
  const options = {
    ...(pageLimit > 0 ? { maxPages: pageLimit } : {}),
    pageDelayMs: Math.round(delaySeconds * 1000),
    detailDelayMs: Math.max(500, Math.min(2000, Math.round(delaySeconds * 280))),
    courseRegex: String(els.crawlCourseRegex.value || "").trim()
  };
  storageSet({ [crawlKey()]: options });
  return options;
}

async function clearAllCourseCache() {
  const host = state.currentHost;
  const removeKeys = [resultKeyForHost(host), deletedCoursesKeyForHost(host), groupCacheKeyForHost(host),
    planCacheKeyForHost(host), scannedKey(), rulesKey(), scanStateKey(), crawlKey(), "courseScraper:scanCheckpoint:" + host];
  const data = await storageGet([LAST_RESULT_KEY]);
  if (resultBelongsHere(data[LAST_RESULT_KEY])) removeKeys.push(LAST_RESULT_KEY);
  await storageRemove(removeKeys);
  await storageSet({ [filterKey()]: [] });
  state.courseGroups = [];
  state.selectedGroupKeys.clear();
  state.excludedCategories.clear();
  state.deletedCourseKeys.clear();
  loadRules();
  changeAiRules(null);
  els.crawlPageLimit.value = els.crawlCourseRegex.value = "";
  els.crawlDelaySeconds.value = "0.5";
  els.planningMode.value = "simple";
  els.strategySelect.value = "compact";
  els.dayMode.value = "weekly";
  els.maxDaysSelect.value = "0";
  els.extraWeeks.value = "0";
  state.timeRules = {};
  syncTimeGrid();
  els.earlyPolicySelect.value = els.eveningPolicySelect.value = "allow";
  togglePlanningMode();
  for (const filter of categoryFilters) filter.element.checked = false;
  els.groupSearch.value = "";
  updateResult(null, false);
  openPanel("library");
  setStatus("已清空本站课程和排课缓存。", "ok");
}

function searchedGroups() {
  const query = els.groupSearch.value.trim().toLowerCase();
  return getVisibleCourseGroups().filter((group) =>
    [group.courseName, group.courseNumber, group.courseCategory, group.courseNature, group.courseTotalNumber]
      .join(" ").toLowerCase().includes(query)
  );
}

function renderCourseGroups() {
  els.groupPicker.hidden = !state.courseGroups.length;
  els.welcome.hidden = !els.groupPicker.hidden;
  const groups = searchedGroups();
  const processedKeys = new Set(state.result?.processedGroupKeys || []);
  els.groupList.textContent = "";
  if (!groups.length) {
    const hint = document.createElement("div");
    hint.className = "empty";
    hint.textContent = els.groupSearch.value ? "没有匹配的课程" : "课程已被排除，可在智能排课中恢复。";
    els.groupList.append(hint);
  }
  for (const group of groups) {
    const label = document.createElement("label");
    label.className = "group-option";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.disabled = state.busy;
    checkbox.checked = state.selectedGroupKeys.has(group.key);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        state.selectedGroupKeys.add(group.key);
      } else {
        state.selectedGroupKeys.delete(group.key);
      }
      syncSelectedGroupUi();
      persistGroupCache();
      refreshAfterGroupSelection();
    });

    const name = document.createElement("span");
    name.className = "group-name";
    name.textContent = group.courseName || "未命名课程";
    const detail = document.createElement("span");
    detail.className = "group-detail";
    detail.textContent = [group.courseNumber, group.courseCategory, group.courseNature, group.credits ? `${group.credits}学分` : ""]
      .filter(Boolean)
      .join(" · ");
    name.append(detail);

    const count = document.createElement("span");
    count.className = "group-class-count";
    const processed = processedKeys.has(group.key);
    const mode = state.rules.get(ruleKey(group.courseName))?.mode;
    count.textContent = mode === "blocked" ? "已屏蔽" : mode === "required" ? "必排" :
      processed ? "已读取" : group.classCount ? `${group.classCount}班` : "";
    if (processed) {
      label.classList.add("processed");
    }
    label.append(checkbox, name, count);
    els.groupList.append(label);
  }
  els.groupCount.textContent = String(groups.length);
  syncSelectedGroupUi();
}

function allowedCategory(course) {
  for (const category of state.excludedCategories) {
    if (CourseScheduler.matchesCategory(course, category)) return false;
  }
  return true;
}

// Searching only narrows the list. Excluding a category also suspends its
// selections for fetching and planning until the user restores the category.
function selectedGroups() {
  return state.courseGroups.filter((group) => state.selectedGroupKeys.has(group.key) && allowedCategory(group)
    && state.rules.get(ruleKey(group.courseName))?.mode !== "blocked");
}

function getVisibleCourseGroups() {
  return state.courseGroups.filter(allowedCategory).sort((a, b) => {
    const categoryA = `${a.courseCategory || ""}${a.courseNature || ""}`;
    const categoryB = `${b.courseCategory || ""}${b.courseNature || ""}`;
    const creditsA = Number.parseFloat(String(a.credits || "").replace(/[^\d.]/g, "")) || 0;
    const creditsB = Number.parseFloat(String(b.credits || "").replace(/[^\d.]/g, "")) || 0;
    return categoryA.localeCompare(categoryB, "zh-CN") || creditsB - creditsA || String(a.courseName || "").localeCompare(String(b.courseName || ""), "zh-CN");
  });
}

function syncSelectedGroupUi() {
  const count = selectedGroups().length;
  const missing = missingGroups().length;
  for (const button of pendingButtons) {
    button.hidden = !missing;
    button.disabled = !state.ready || state.busy;
    button.textContent = missing + " 门待补读";
  }
  els.selectedGroupCount.textContent = `已选 ${count} 门`;
  els.expandAndScrape.disabled = els.expandAllPages.disabled = !count || state.busy || !state.ready;
  els.selectAllGroups.textContent = els.groupSearch.value ? "全选匹配项" : "全选";
  els.clearAllGroups.textContent = els.groupSearch.value ? "取消匹配项" : "取消全选";
}

function updateResult(result, showStatus = true, preservePlanCache = false) {
  state.result = result;
  invalidatePlans(preservePlanCache);
  renderCurrentView();
  renderCourseGroups();
  els.timeLabel.textContent = result?.scrapedAt ? `更新于 ${formatTime(result.scrapedAt)} · 排课不会自动选课` : "排课不会自动选课";
  if (showStatus) {
    const candidates = getCandidateCourses();
    const problem = ruleProblem(candidates);
    const n = candidates.length;
    setStatus(problem || (n ? `当前有 ${n} 个候选教学班，可生成排课方案。` : "没有可用的教学班，请检查勾选和排除条件。"),
      n && !problem ? "ok" : "warn");
  }
}

function planningInput(rules = state.aiRules) {
  const base = getScheduleConstraints();
  // A new AI suggestion replaces the previous suggestion, leaving all
  // user-entered course, time and credit limits in force.
  const dayMode = state.aiPrevious.dayMode || els.dayMode.value;
  if (dayMode === "weekly") delete base.dayMode;
  else base.dayMode = dayMode;
  if (base.maxDays) base.extraWeeks = dayMode === "weekly" ? Number(els.extraWeeks.value) : 0;
  return AiPlanner.compile(getCandidateCourses(), base, rules);
}

function generateSchedulePlans(rules = state.aiRules, onReviewed) {
  if (!state.ready || state.busy) return;
  const problem = ruleProblem(getCandidateCourses());
  if (problem) {
    if (onReviewed) return onReviewed(problem);
    setStatus(problem, "warn");
    openPanel("rules");
    return;
  }
  setBusy(true);
  setStatus("正在排除时间冲突并比较教学班…", "");
  setTimeout(() => {
    let failure = "";
    try {
      const { courses, constraints } = planningInput(rules);
      const strategy = rules?.strategy || state.aiPrevious.strategy || els.strategySelect.value;
      const outcome = CourseScheduler.generateLayouts(courses, strategy, 8, constraints);
      if (!outcome.plans.length) {
        if (!onReviewed) {
          invalidatePlans();
          renderCurrentView();
        }
        throw new Error(outcome.reason || "没有符合条件的方案，请检查必排课、学分和时间要求。");
      }
      if (onReviewed) {
        changeAiRules(rules);
        openPanel("planner");
      }
      state.planResult = { ...outcome, strategy, generatedAt: new Date().toISOString() };
      populatePlanSelect(outcome.plans);
      showPlan(0);
      const unknown = (constraints.minCredits !== null || constraints.maxCredits !== null)
        ? courses.filter(course => CourseScheduler.creditValue(course.credits) === null).length : 0;
      const skipped = (outcome.skipped.length ? `，${outcome.skipped.length} 门缺少有效时间` : "") +
        (unknown ? `，已跳过 ${unknown} 个学分未知的班` : "");
      setStatus(planStatus("已生成", outcome.plans) + skipped, "ok");
    } catch (error) {
      failure = error.message || "排课失败";
      setStatus(failure, "warn");
    } finally {
      setBusy(false);
      onReviewed?.(failure);
    }
  }, 20);
}

function getScheduleConstraints() {
  const { minCredits, maxCredits } = readCreditBounds();
  const basic = { minCredits, maxCredits, requiredCourseNames: requirements().map(rule => rule.name), ...state.timeRules };
  if (els.dayMode.value !== "weekly") basic.dayMode = els.dayMode.value;
  if (els.planningMode.value !== "advanced") return basic;
  return {
    ...basic,
    maxDays: Number(els.maxDaysSelect.value || 0),
    extraWeeks: els.dayMode.value === "weekly" && Number(els.maxDaysSelect.value) ? Number(els.extraWeeks.value) : 0,
    earlyPolicy: els.earlyPolicySelect.value,
    eveningPolicy: els.eveningPolicySelect.value
  };
}

function showDayHint(termWeeks = 17) {
  const half = Math.ceil(termWeeks / 2);
  els.dayModeHint.textContent = {
    weekly: "每周单独计算，短课按实际到课日计入",
    weighted: `只上 ${half} 周算 ${half}/${termWeeks} 天，同一天多门课只计一次`,
    regular: `同一星期几有课至少 ${half + 1}/${termWeeks} 周，才计为常规日`
  }[els.dayMode.value];
}

function togglePlanningMode(collapse = false) {
  const advanced = els.planningMode.value === "advanced";
  const mode = els.dayMode.value;
  const weekly = mode === "weekly";
  const label = { weekly: "每周", weighted: "周均", regular: "常规日" }[mode];
  els.dayLimitLabel.textContent = label + "上课天数";
  els.extraWeeksField.hidden = !weekly;
  showDayHint(state.planResult?.plans[state.activePlanIndex]?.metrics.termWeeks ?? state.termWeeks);
  els.advancedOptions.hidden = !advanced || collapse;
  els.expandAdvanced.hidden = !advanced || !collapse;
  els.expandAdvanced.setAttribute("aria-expanded", String(advanced && !collapse));
  if (advanced && collapse) {
    const limits = [
      Number(els.maxDaysSelect.value) ? label + "最多 " + els.maxDaysSelect.value + " 天" : "天数不限",
      weekly && Number(els.maxDaysSelect.value) && Number(els.extraWeeks.value) ? "允许超限 " + els.extraWeeks.value + " 周" : "",
      els.earlyPolicySelect.value === "allow" ? "早课不限" : els.earlyPolicySelect.selectedOptions[0].textContent,
      els.eveningPolicySelect.value === "allow" ? "晚课不限" : els.eveningPolicySelect.selectedOptions[0].textContent
    ];
    els.expandAdvanced.textContent = limits.filter(Boolean).join(" · ");
  }
  els.extraWeeks.disabled = state.busy || !weekly || !Number(els.maxDaysSelect.value);
}

function planStatus(verb, plans) {
  const count = new Set(plans.map(p => p.layoutIndex)).size;
  return `${verb} ${count} 种布局，${plans.length} 个组合` +
    (plans.some(p => p.truncated) ? "，同布局最多展示 24 组" : "");
}

// Only compare time cells when the headline alone cannot distinguish two
// layouts. Prefer a single distinctive occupied period over a long timetable.
function layoutCells(plan) {
  const cells = new Map();
  for (const course of plan.courses) {
    for (const { day, start, end, weekMask } of sessionsFor(course)) {
      for (let period = start; period <= end; period++) {
        const key = "周" + " 一二三四五六日"[day] + period + "节";
        cells.set(key, (cells.get(key) || 0) | weekMask);
      }
    }
  }
  return cells;
}

function layoutDifference(layout, others) {
  const pieces = [];
  let peers = others.filter(other => other !== layout && other.headline === layout.headline);
  while (peers.length && pieces.length < 2) {
    let best = null;
    for (const key of new Set([layout, ...peers].flatMap(other => [...other.cells.keys()]))) {
      const mask = layout.cells.get(key);
      const same = peers.filter(other => other.cells.get(key) === mask);
      if (!best || same.length < best.same.length || (same.length === best.same.length && mask && !best.mask)) {
        best = { key, mask, same };
      }
    }
    if (!best || best.same.length === peers.length) break;
    const weekDiff = best.mask && peers.some(other => other.cells.has(best.key) && other.cells.get(best.key) !== best.mask);
    pieces.push(best.key + (!best.mask ? "空" : weekDiff ? " " + CourseScheduler.weekMaskLabel(best.mask) : ""));
    peers = best.same;
  }
  return pieces.join("、").replace(/(周[一二三四五六日])(\d+)节、\1(\d+)节$/, "$1$2、$3节");
}

function populatePlanSelect(plans) {
  togglePlanningMode(true);
  els.planBox.hidden = false;
  els.planSelect.replaceChildren(new Option("选择时间布局，返回课表", "", false, false));
  els.planSelect.firstChild.disabled = true;
  const layouts = plans.filter(p => p.variantIndex === 0).map(plan => {
    const { daysLabel, breakLabel, breakDays } = plan.metrics;
    const rest = breakDays > 1 ? breakLabel + "连休" : breakDays ? breakLabel + "休" : "每天有课";
    return { plan, cells: layoutCells(plan), headline: daysLabel + " 天 · " + rest };
  });
  for (const layout of layouts) {
    const { plan, headline } = layout;
    const count = plans.filter(p => p.layoutIndex === plan.layoutIndex).length;
    const label = ["布局 " + (plan.layoutIndex + 1), headline, layoutDifference(layout, layouts),
      count + (plan.truncated ? "+" : "") + " 组"].filter(Boolean).join(" · ");
    const option = new Option(label, String(plan.layoutIndex));
    option.title = (els.dayMode.value === "weekly" ? "常规周 / 最忙周上课天数 · " : "") + label;
    els.planSelect.append(option);
  }
  els.planSelect.disabled = false;
  els.downloadAllPlans.disabled = false;
}

function populateVariants(plan, index) {
  const variants = state.planResult.plans.filter(p => p.layoutIndex === plan.layoutIndex);
  els.variantRow.hidden = variants.length < 2;
  els.variantSelect.replaceChildren();
  if (variants.length < 2) return;
  const frequency = new Map();
  for (const variant of variants) {
    for (const course of variant.courses) {
      const key = courseKey(course);
      frequency.set(key, (frequency.get(key) || 0) + 1);
    }
  }
  for (const variant of variants) {
    const changed = variant.courses.filter(course => frequency.get(courseKey(course)) !== variants.length)
      .sort((a, b) => frequency.get(courseKey(a)) - frequency.get(courseKey(b)));
    const names = changed.map(course => [course.courseName, teacherLabel(course) || course.courseNumber].filter(Boolean).join(" "));
    const label = [`组合 ${variant.variantIndex + 1}`, ...names, variant.metrics.selectedCredits + " 学分"].join(" · ");
    const option = new Option(label, String(variant.id - 1));
    option.title = label;
    els.variantSelect.append(option);
  }
  els.variantSelect.value = String(index);
  els.variantSelect.title = els.variantSelect.selectedOptions[0]?.textContent || "";
}

function showPlan(index, restoring = false) {
  const plan = state.planResult?.plans?.[index];
  if (!plan) return;
  state.activePlanIndex = index;
  els.planSelect.value = String(plan.layoutIndex);
  populateVariants(plan, index);
  renderCurrentView();
  persistPlanSession();
  if (!restoring) refreshCalendarPreview();
  const m = plan.metrics;
  const days = els.dayMode.value !== "weekly" ? `${m.daysLabel} 天，最忙 ${m.peakDays} 天`
    : m.peakDays > m.classDays ? `常规周 ${m.classDays} 天，最忙 ${m.peakDays} 天` : `常规每周 ${m.classDays} 天`;
  const missed = plan.skippedCourses?.length ? ` · 未排入 ${plan.skippedCourses.length} 门` : "";
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = `${days} · 连休 ${m.breakDays} 天 · 综合 ${m.score.total} 分${missed}`;
  const score = m.score;
  const weeks = document.createElement("div");
  weeks.textContent = m.dayCounts.map(entry => entry.days + " 天（" + entry.weeks + "）").join(" · ");
  const coverage = CourseScheduler.attendanceSummary(plan.courses.flatMap(sessionsFor), m.termWeeks);
  const partialDays = coverage.days.filter(d => d.count && d.count < coverage.termWeeks);
  details.append(summary);
  if (partialDays.length) {
    const partial = document.createElement("div");
    partial.textContent = ["常规日 " + coverage.regularDays + " 天", "周均 " + Number(coverage.averageDays.toFixed(2)) + " 天",
      ...partialDays.map(d => "周" + " 一二三四五六日"[d.day] + " " + d.count + "/" + coverage.termWeeks + " 周")].join(" · ");
    details.append(partial);
  }
  details.append(weeks);
  details.append(`天数 ${score.classDays} · 课程 ${score.courseCount} · 学分 ${score.credits} · 早课 ${score.earlyComfort} · 晚课 ${score.evening} · 密度 ${score.density}`);
  if (missed) {
    const skipped = document.createElement("div");
    skipped.textContent = `未排入的课程有 ${plan.skippedCourses.join("、")}`;
    details.append(skipped);
  }
  els.planMeta.replaceChildren(details);
}

function resetPlanControls() {
  togglePlanningMode();
  els.planBox.hidden = true;
  els.variantRow.hidden = true;
  els.variantSelect.replaceChildren();
  els.variantSelect.disabled = true;
  els.planMeta.textContent = "";
  els.planSelect.replaceChildren(new Option("尚未生成方案", ""));
  els.planSelect.disabled = true;
  els.downloadAllPlans.disabled = true;
  els.showCandidates.disabled = true;
  els.showCalendar.disabled = true;
}

function renderCurrentView() {
  const courses = getVisibleCourses();
  const planned = state.activePlanIndex >= 0;
  renderRules();
  renderRows(courses);
  const plan = state.planResult?.plans[state.activePlanIndex];
  els.viewTitle.textContent = planned ? `布局 ${plan.layoutIndex + 1} · 组合 ${plan.variantIndex + 1}` : "候选教学班";
  els.countLabel.textContent = String(courses.length);
  els.countUnit.textContent = planned ? "门课" : "个班";
  els.creditLabel.textContent = formatCredits(totalCredits(courses));
  els.exportScope.textContent = courses.length
    ? `${els.viewTitle.textContent} · ${courses.length} 条记录 · ${els.creditLabel.textContent} 学分`
    : "暂无课程，请先获取教学班。";
  els.filterButton.textContent = state.excludedCategories.size ? `已排除 ${state.excludedCategories.size} 类 ▾` : "排除类别 ▾";
  setBusy(state.busy);
}

function totalCredits(courses) {
  const byCourse = new Map();
  for (const course of courses) {
    const value = CourseScheduler.creditValue(course.credits);
    if (!Number.isFinite(value)) {
      continue;
    }
    const key = ruleKey(course.courseName);
    byCourse.set(key, Math.max(byCourse.get(key) || 0, value));
  }
  return [...byCourse.values()].reduce((sum, value) => sum + value, 0);
}

function formatCredits(value) {
  return String(Number(value.toPrecision(15)));
}

function sessionsFor(course) {
  return CourseScheduler.parseSchedule(course.time, course.weeks, course.sections);
}

function buildCalendarCourses(courses) {
  return courses.flatMap((course) => sessionsFor(course).map((session) => ({
    ...session,
    courseName: course.courseName || "未命名课程",
    teacher: teacherLabel(course),
    credits: course.credits || "",
    time: course.time || "",
    weeks: CourseScheduler.weekMaskLabel(session.weekMask)
  })));
}

function calendarPayload(courses) {
  return { courses: buildCalendarCourses(courses), dayMode: els.dayMode.value,
    termWeeks: state.planResult?.plans[state.activePlanIndex]?.metrics.termWeeks };
}

// The preview may outlive the popup. Only update an existing panel, never reopen a closed one.
function refreshCalendarPreview() {
  if (state.activePlanIndex >= 0) {
    postMessageToActiveTab({ source: POPUP_SOURCE, type: "UPDATE_CALENDAR",
      payload: calendarPayload(getVisibleCourses()) }).catch(() => {});
  }
}

function closeCalendar() {
  if (state.ready) postMessageToActiveTab({ source: POPUP_SOURCE, type: "CLOSE_CALENDAR" }).catch(() => {});
}

function getVisibleCourses() {
  if (state.activePlanIndex >= 0) {
    return state.planResult?.plans?.[state.activePlanIndex]?.courses || [];
  }
  return getCandidateCourses();
}

function normalized(value) {
  return String(value || "").replace(/\s+/g, "").toLowerCase();
}

function getCandidateCourses() {
  return getInScopeCourses(true).filter(courseAllowed);
}

// Keep hidden and pinned-out classes in the editor so every choice is reversible.
function getInScopeCourses(forPlanning = false) {
  const result = state.result;
  const fromPublic = result?.directPublic || result?.scope?.startsWith("校公选课");
  const filterGroups = state.courseGroups.length > 0 && !fromPublic;
  const selected = forPlanning ? selectedGroups() : state.courseGroups.filter(group => state.selectedGroupKeys.has(group.key));
  const numbers = new Set(selected.map((group) => normalized(group.courseNumber)).filter(Boolean));
  const names = new Set(selected.map((group) => normalized(group.courseName)).filter(Boolean));
  const namesWithoutNumber = new Set(selected.filter((group) => !group.courseNumber).map((group) => normalized(group.courseName)));
  const scraped = (result?.courses || []).filter((course) => {
    if (filterGroups && !course.directPublic && course.source !== "深大校公选课") {
      const name = normalized(course.courseName);
      const number = normalized(course.courseNumber);
      if (number ? !numbers.has(number) && !namesWithoutNumber.has(name) : !names.has(name)) return false;
    }
    return true;
  });
  return [...state.manualCourses, ...scraped];
}

function refreshAfterGroupSelection() {
  if (state.result?.directPublic) return;
  invalidatePlans();
  renderCurrentView();
  const problem = ruleProblem(getCandidateCourses());
  if (problem) setStatus(problem, "warn");
  else if (state.ready) setStatus("已更新勾选，新增课程请先获取教学班。", "ok");
}

function teacherLabel(course) {
  const teacher = course.teacher || "";
  return course.classNumber && !teacher.startsWith("[") ? `[${course.classNumber}] ${teacher}` : teacher;
}

function timeLabel(course, sessions = sessionsFor(course)) {
  if (!sessions.length) return course.time || "时间待定";
  return sessions.map((session) => {
    const range = session.start === session.end ? session.start : `${session.start}–${session.end}`;
    return `周${" 一二三四五六日"[session.day]} ${range}节  ${CourseScheduler.weekMaskLabel(session.weekMask)}`;
  }).join("\n");
}

function renderRows(courses) {
  els.courseRows.textContent = "";
  const schedules = new Map(courses.map(course => [course, sessionsFor(course)]));
  const termWeeks = state.planResult?.plans[state.activePlanIndex]?.metrics.termWeeks
    || CourseScheduler.attendanceSummary([...schedules.values()].flat()).termWeeks;
  state.termWeeks = termWeeks;
  showDayHint(termWeeks);
  if (!courses.length) {
    const cell = els.courseRows.insertRow().insertCell();
    cell.colSpan = 4;
    cell.className = "empty";
    cell.textContent = ruleProblem(courses) || (hasCourseEdits() ? "没有匹配的教学班，可尝试恢复屏蔽项。" : "请从课程库获取教学班，或到「排课要求」手动加课。");
    return;
  }
  for (const course of courses) {
    const row = els.courseRows.insertRow();
    const name = row.insertCell();
    name.textContent = course.courseName || "未命名课程";
    const sessions = schedules.get(course);
    const mask = sessions.reduce((combined, session) => combined | session.weekMask, 0);
    const tag = CourseScheduler.attendanceLabel(mask, termWeeks);
    if (tag) name.append(ruleElement("span", "term-tag", tag));
    const rule = state.rules.get(ruleKey(course.courseName));
    if (rule?.mode === "required") name.prepend(ruleElement("span", "rule-marker", rule.pin ? "指定" : "必排"));
    const teacher = document.createElement("span");
    teacher.className = "group-detail";
    teacher.textContent = teacherLabel(course) || "教师待定";
    name.append(teacher);
    name.title = [course.courseNumber, course.courseCategory, course.courseNature].filter(Boolean).join(" · ");
    const time = row.insertCell();
    time.textContent = timeLabel(course, sessions);
    time.title = course.time || "";
    row.insertCell().textContent = course.credits === 0 ? "0" : course.credits || "—";
    const button = document.createElement("button");
    button.className = "delete-course danger";
    button.textContent = rule?.pin ? "›" : "×";
    button.title = rule?.pin ? `管理已指定的 ${course.courseName}` : `从候选中排除 ${course.courseName} ${teacher.textContent}`;
    button.setAttribute("aria-label", button.title);
    button.addEventListener("click", () => {
      if (!rule?.pin) return deleteCourse(course);
      state.openRule = ruleKey(course.courseName);
      els.ruleSearch.value = course.courseName;
      els.ruleFilter.value = "all";
      openPanel("rules");
    });
    row.insertCell().append(button);
  }
}

function toCsv(courses, mode) {
  const exportFields = mode === "minimal"
    ? ["courseName", "time"]
    : [...fields, "courseCategory", "courseNature", "source", "rawText"];
  const exportCourses = toExportCourses(courses, mode);
  const rows = [
    exportFields.map((key) => labels[key]),
    ...exportCourses.map((course) => exportFields.map((key) => course[key] || ""))
  ];
  return rows.map((row) => row.map(csvEscape).join(",")).join("\n");
}

function toExportCourses(courses, mode) {
  if (mode === "minimal") {
    return courses.map((course) => ({
      courseName: course.courseName || "",
      time: CourseScheduler.compactTime(course)
    }));
  }
  return courses.map((course) => {
    const output = {};
    for (const key of [...fields, "courseCategory", "courseNature", "source", "rawText"]) {
      output[key] = course[key] || "";
    }
    return output;
  });
}

function exportModeLabel() {
  return state.exportMode === "minimal" ? "精简" : "详细";
}

function csvEscape(value) {
  const raw = String(value ?? "");
  const text = /^\s*[=+@-]/.test(raw) ? "'" + raw : raw;
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

async function copyText(text, successMessage) {
  try {
    await navigator.clipboard.writeText(text || "");
    setStatus(successMessage, "ok");
  } catch {
    setStatus("复制失败：浏览器没有开放剪贴板权限", "warn");
  }
}

function downloadText(filename, text, mime) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function fileStem(suffix = "") {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
  const view = state.activePlanIndex >= 0 ? `plan-${state.activePlanIndex + 1}` : "candidates";
  const mode = state.exportMode === "minimal" ? "minimal" : "detailed";
  return `courses-${view}-${mode}${suffix ? `-${suffix}` : ""}-${stamp}`;
}

function setBusy(isBusy) {
  state.busy = isBusy;
  if (!isBusy) setScanProgress(false);
  const blocked = isBusy || !state.ready;
  const candidates = getCandidateCourses();
  const planned = state.activePlanIndex >= 0;
  const problem = updateRuleSummary(candidates);
  for (const element of [els.crawlPageLimit, els.crawlDelaySeconds, els.crawlCourseRegex, els.openAi, els.scanDirectory,
    els.scanCourseGroups, els.scanAllPages, els.clearAllCache, els.clearGroupCache, els.selectAllGroups,
    els.clearAllGroups, els.strategySelect, els.planningMode, els.dayMode, els.maxDaysSelect, els.earlyPolicySelect,
    els.eveningPolicySelect, ...categoryFilters.map((filter) => filter.element),
    els.minCredits, els.maxCredits, els.addCourse,
    ...document.querySelectorAll("#groupList input, .delete-course, #ruleList button")]) {
    element.disabled = blocked;
  }
  els.generatePlans.disabled = blocked || Boolean(problem) || !candidates.some((course) => sessionsFor(course).length);
  els.resetCourseEdits.disabled = blocked || !hasCourseEdits();
  els.showCalendar.disabled = els.showCandidates.disabled = blocked || !planned;
  els.showEnrollment.hidden = !planned;
  els.showEnrollment.disabled = blocked || !planned;
  els.planSelect.disabled = els.downloadAllPlans.disabled = blocked || !state.planResult?.plans?.length;
  els.variantSelect.disabled = blocked || !planned || els.variantRow.hidden;
  els.extraWeeks.disabled = blocked || els.dayMode.value !== "weekly" || !Number(els.maxDaysSelect.value);
  els.expandAdvanced.disabled = blocked;
  els.editTimeGrid.disabled = blocked;
  setExportEnabled(!blocked && candidates.length > 0);
  syncSelectedGroupUi();
}

function deleteCourse(course) {
  // A plan can combine duplicate, unnumbered rows. Numbered sections remain independent.
  const signature = CourseScheduler.courseScheduleSignature(course);
  const same = (candidate) => ["courseName", "courseNumber", "courseTotalNumber", "classNumber"].every(
    (field) => normalized(candidate[field]) === normalized(course[field])
  ) && CourseScheduler.courseScheduleSignature(candidate) === signature;
  const matching = state.activePlanIndex >= 0 ? getCandidateCourses().filter(same) : [course];
  for (const candidate of matching) state.deletedCourseKeys.add(courseKey(candidate));
  storageSet({ [deletedCoursesKeyForHost(state.currentHost)]: [...state.deletedCourseKeys] });
  refreshAfterCourseEdit(`已排除 ${course.courseName || "课程"} ${teacherLabel(course)}`);
}

function refreshAfterCourseEdit(message) {
  invalidatePlans();
  renderCurrentView();
  const candidates = getCandidateCourses();
  const problem = ruleProblem(candidates);
  setStatus(problem || `${message}，剩余 ${candidates.length} 个候选教学班`, problem ? "warn" : "ok");
}

function invalidatePlans(preservePlanCache = false) {
  const hadPlans = Boolean(state.planResult);
  state.planResult = null;
  state.activePlanIndex = -1;
  resetPlanControls();
  if (!preservePlanCache) {
    if (hadPlans) closeCalendar();
    persistPlanSession();
  }
}

function hasCourseEdits() {
  return state.excludedCategories.size > 0 || state.deletedCourseKeys.size > 0 ||
    [...state.rules.values()].some(rule => rule.mode === "blocked");
}

function courseKey(course, legacy = false) {
  return [
    course.courseName,
    ...(legacy ? [] : [course.courseNumber, course.courseTotalNumber, course.classNumber]),
    course.teacher,
    course.weeks,
    course.time,
    course.sections,
    course.credits,
    course.courseCategory,
    course.courseNature
  ].map((value) => String(value || "").replace(/\s+/g, "").toLocaleLowerCase("zh-CN")).join("|");
}

function persistCategoryFilters() {
  return storageSet({ [filterKey()]: [...state.excludedCategories] });
}

function persistGroupCache() {
  return storageSet({
    [groupCacheKeyForHost(state.currentHost)]: {
      groups: state.courseGroups,
      selectedGroupKeys: [...state.selectedGroupKeys]
    }
  });
}

function persistPlanSession() {
  const key = planCacheKeyForHost(state.currentHost);
  const plans = state.planResult?.plans || [];
  if (!key || !state.ready) {
    return Promise.resolve();
  }
  if (!plans.length) {
    return storageSet({ [key]: { preferences: getPlanPreferences(), exportMode: state.exportMode } });
  }

  return storageSet({
    [key]: {
      version: chrome.runtime.getManifest().version,
      resultScrapedAt: state.result?.scrapedAt || "",
      resultCourseCount: state.result?.courses?.length || 0,
      activePlanIndex: state.activePlanIndex,
      exportMode: state.exportMode,
      preferences: getPlanPreferences(),
      planResult: {
        strategy: state.planResult.strategy,
        generatedAt: state.planResult.generatedAt,
        constraints: state.planResult.constraints || {},
        skipped: state.planResult.skipped || [],
        groupCount: state.planResult.groupCount || 0,
        plans: plans.map((plan) => ({
          id: plan.id,
          layoutIndex: plan.layoutIndex,
          variantIndex: plan.variantIndex,
          truncated: plan.truncated,
          label: plan.label,
          metrics: plan.metrics,
          skippedCourses: plan.skippedCourses || [],
          courseKeys: plan.courses.map((course) => courseKey(course))
        }))
      }
    }
  });
}

function getPlanPreferences() {
  return {
    planningMode: els.planningMode.value,
    strategy: els.strategySelect.value,
    dayMode: els.dayMode.value,
    maxDays: els.maxDaysSelect.value,
    extraWeeks: els.extraWeeks.value,
    timeRules: state.timeRules,
    aiRules: state.aiRules,
    aiPrevious: state.aiPrevious,
    earlyPolicy: els.earlyPolicySelect.value,
    eveningPolicy: els.eveningPolicySelect.value
  };
}

function restorePlanSession(saved) {
  if (!saved) return;
  applyPlanPreferences(saved.preferences);
  state.exportMode = saved.exportMode === "minimal" ? "minimal" : "detailed";
  document.querySelector(`input[name="exportMode"][value="${state.exportMode}"]`).checked = true;
  let input;
  try { input = planningInput(); }
  catch (error) { setStatus(error.message, "warn"); return; }
  // The 0.10 layout schema is unchanged. Retain the user's chosen section
  // combination across this upgrade when every course key still matches.
  if (!Array.isArray(saved.planResult?.plans) || ![chrome.runtime.getManifest().version, "0.13.0", "0.12.0", "0.11.0", "0.10.0"].includes(saved.version)
    || !saved.planResult.plans.every(plan => Number.isInteger(plan?.layoutIndex) && Number.isInteger(plan.variantIndex)
      && Array.isArray(plan.metrics?.dayCounts) && Array.isArray(plan.courseKeys))
    || saved.resultScrapedAt !== (state.result?.scrapedAt || "")
    || saved.resultCourseCount !== (state.result?.courses?.length || 0)
    || ruleProblem(getCandidateCourses())
    || !sameConstraints(saved.planResult.constraints, input.constraints)) return;

  const prepared = CourseScheduler.prepareCourseGroups(input.courses);
  const coursesByKey = new Map(prepared.groups.flatMap((group) =>
    group.options.map(({ course }) => [courseKey(course), course])
  ));
  const plans = saved.planResult.plans.map((plan) => ({
    ...plan, courses: plan.courseKeys.map((key) => coursesByKey.get(key))
  })).filter((plan) => plan.courses.length && plan.courses.every(Boolean));
  if (!plans.length || plans.length !== saved.planResult.plans.length) return;
  state.planResult = { ...saved.planResult, plans };
  populatePlanSelect(plans);
  if (plans[saved.activePlanIndex]) showPlan(saved.activePlanIndex, true);
  else els.planSelect.value = "";
  setStatus(planStatus("已恢复", plans), "ok");
}

// Chromium storage can reorder object properties across popup sessions.
function sameConstraints(previous, current) {
  if (previous === current) return true;
  if (!previous || !current || typeof previous !== "object" || typeof current !== "object") return false;
  return Array.isArray(previous) === Array.isArray(current) && Object.keys(previous).length === Object.keys(current).length &&
    Object.keys(current).every(key => Object.hasOwn(previous, key) && sameConstraints(previous[key], current[key]));
}

function applyPlanPreferences(preferences = {}) {
  const setSelectValue = (element, value) => {
    if ([...element.options].some((option) => option.value === value)) {
      element.value = value;
    }
  };
  setSelectValue(els.planningMode, preferences.planningMode);
  setSelectValue(els.strategySelect, preferences.strategy);
  setSelectValue(els.dayMode, preferences.dayMode);
  setSelectValue(els.maxDaysSelect, preferences.maxDays);
  setSelectValue(els.extraWeeks, preferences.extraWeeks);
  state.timeRules = preferences.timeRules || {};
  syncTimeGrid();
  setSelectValue(els.earlyPolicySelect, preferences.earlyPolicy);
  setSelectValue(els.eveningPolicySelect, preferences.eveningPolicy);
  if (preferences.acceptEvening === false) els.eveningPolicySelect.value = "forbid";
  if (preferences.aiRules) {
    try {
      const saved = AiPlanner.parse(JSON.stringify(preferences.aiRules));
      if (saved.unsupported.length) throw new Error();
      state.aiPrevious = preferences.aiPrevious || {};
      changeAiRules(saved.rules);
    } catch { setStatus("旧的 AI 要求无法恢复，请重新解析。", "warn"); }
  }
  togglePlanningMode();
}

function setExportEnabled(enabled) {
  els.copyCsv.disabled = !enabled;
  els.copyJson.disabled = !enabled;
  els.downloadCsv.disabled = !enabled;
  els.downloadJson.disabled = !enabled;
  if (!enabled) {
    els.downloadAllPlans.disabled = true;
  }
}

function setStatus(text, tone) {
  els.status.textContent = text;
  els.status.className = `status ${tone || ""}`.trim();
}

async function sendToActiveTab(type, payload = {}) {
  if (!state.activeTabId) {
    return Promise.reject(new Error("没有找到当前标签页"));
  }
  if (!isSupportedCourseUrl(state.currentUrl)) {
    return Promise.reject(new Error("请在深圳大学本科选课页面使用抓取或课表预览。"));
  }

  const message = {
    source: POPUP_SOURCE,
    type,
    payload
  };

  try {
    const response = await postMessageToActiveTab(message);
    if (type === "EXPAND_MISSING_COURSES_ALL_PAGES" || response?.ok !== false || !isStaleContentScriptError(response.error)) return response;
  } catch (error) {
    // Never repeat a partly completed job when a message port closes during navigation.
    if (!canInjectContentScript() || !/receiving end does not exist/i.test(error.message)) throw error;
  }
  await injectContentScript();
  return postMessageToActiveTab(message);
}

function postMessageToActiveTab(message) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(state.activeTabId, message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message || "无法访问此页面，请在深圳大学本科选课页面中使用。"));
        return;
      }
      resolve(response);
    });
  });
}

function injectContentScript() {
  return new Promise((resolve, reject) => {
    if (!canInjectContentScript()) {
      reject(new Error("当前扩展缺少脚本注入权限，请在扩展管理页重新加载插件。"));
      return;
    }

    chrome.scripting.executeScript(
      {
        target: { tabId: state.activeTabId },
        files: chrome.runtime.getManifest().content_scripts[0].js
      },
      () => {
        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error(error.message || "无法注入页面脚本，请刷新页面后重试。"));
          return;
        }
        setTimeout(resolve, 80);
      }
    );
  });
}

function canInjectContentScript() {
  return Boolean(state.activeTabId && isSupportedCourseUrl(state.currentUrl) && chrome.scripting?.executeScript);
}

function isStaleContentScriptError(error) {
  return /未知操作|unknown operation/i.test(String(error || ""));
}

function isClosedMessagePortError(error) {
  return /message port closed|receiving end does not exist|extension context invalidated/i.test(String(error || ""));
}

function queryTabs(query) {
  return new Promise((resolve) => chrome.tabs.query(query, resolve));
}

function storageGet(keys) {
  return new Promise((resolve) => chrome.storage.local.get(keys, resolve));
}

function storageSet(items) {
  return new Promise((resolve) => chrome.storage.local.set(items, resolve));
}

function storageRemove(keys) {
  return new Promise((resolve) => chrome.storage.local.remove(keys, resolve));
}

function getHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function resultKeyForHost(host) {
  return host ? `courseScraper:last:${host}` : "";
}

function deletedCoursesKeyForHost(host) {
  return host ? `courseScraper:deleted:${host}` : "courseScraper:deleted:default";
}

function groupCacheKeyForHost(host) {
  return host ? `courseScraper:groups:${host}` : "courseScraper:groups:default";
}

function planCacheKeyForHost(host) {
  return host ? `courseScraper:plans:${host}` : "courseScraper:plans:default";
}

function resultBelongsHere(result) {
  if (!result) {
    return false;
  }
  return getHost(result.url || "") === state.currentHost;
}

function formatTime(value) {
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    }).format(new Date(value));
  } catch {
    return "刚刚";
  }
}
