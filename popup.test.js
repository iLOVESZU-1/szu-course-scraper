const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { setImmediate: settle, setTimeout: delay } = require("node:timers/promises");
const { JSDOM, VirtualConsole } = require("jsdom");

const site = "http://bkxk.szu.edu.cn";
const courseUrl = site + "/xsxkapp/sys/xsxkapp/*default/curriculavariable.do";
const group = {
  key: "cs101", courseName: "数据结构", courseNumber: "CS101", credits: "3",
  courseCategory: "专业课", courseNature: "必修", classCount: "2"
};
const classes = [
  { ...group, teacher: "甲老师", time: "1-17周 星期一 3-4节" },
  { ...group, teacher: "乙老师", time: "1-17周 星期二 5-6节" }
];

function resultFor(courses, extra = {}) {
  return { url: site, scrapedAt: "2026-01-02T03:04:05Z", courses, count: courses.length, ...extra };
}

// Like the content script, save the result before notifying the popup.
function saveResult(store, result) {
  store["courseScraper:last:bkxk.szu.edu.cn"] = structuredClone(result);
  store["courseScraper:lastResult"] = structuredClone(result);
}

async function openPopup(t, { url = courseUrl, store = {}, replies = {} } = {}) {
  const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error));
  const dom = new JSDOM(read("popup.html"), { runScripts: "outside-only", virtualConsole });
  const { window } = dom;
  const { document } = window;
  t.after(() => {
    window.close();
    assert.deepEqual(errors, []);
  });

  const tab = { id: 42, url };
  const messages = [];
  const injections = [];
  const listeners = [];
  window.chrome = {
    runtime: {
      getManifest: () => JSON.parse(read("manifest.json")),
      onMessage: { addListener: (listener) => listeners.push(listener) }
    },
    tabs: {
      query: (_, callback) => callback([tab]),
      sendMessage(id, message, callback) {
        assert.equal(id, tab.id);
        messages.push(structuredClone(message));
        callback(structuredClone(replies[message.type] ?? { ok: true }));
      }
    },
    scripting: {
      executeScript(options, callback) {
        injections.push(options);
        callback();
      }
    },
    storage: { local: {
      get(keys, callback) {
        const values = Object.fromEntries([keys].flat().filter((key) => key in store).map((key) => [key, store[key]]));
        callback(structuredClone(values));
      },
      set(items, callback) {
        Object.assign(store, structuredClone(items));
        callback();
      },
      remove(keys, callback) {
        for (const key of [keys].flat()) delete store[key];
        callback();
      }
    } }
  };

  // Execute the real scripts in the order declared in the popup, without any network access.
  for (const script of document.querySelectorAll("script[src]")) {
    const filename = script.getAttribute("src");
    vm.runInContext(read(filename), dom.getInternalVMContext(), { filename });
  }
  await new Promise((resolve) => document.addEventListener("DOMContentLoaded", resolve, { once: true }));
  await settle();
  return {
    window, messages, injections,
    el: (id) => document.getElementById(id),
    deliver(result) {
      saveResult(store, result);
      const message = { source: "course-scraper-content", type: "SCRAPE_RESULT", result };
      for (const listener of listeners) listener(structuredClone(message), { tab, url });
    }
  };
}

test("an unrelated site cannot trigger a scan, automatic reading or script injection", async (t) => {
  const { el, window, messages, injections } = await openPopup(t, { url: "https://bkxk.szu.edu.cn.example.org/" });
  for (const id of ["openAi", "scanDirectory", "scanCourseGroups", "scanAllPages", "expandAndScrape", "expandAllPages", "showCalendar", "showEnrollment"]) {
    assert.equal(el(id).disabled, true, id);
    el(id).click();
  }
  // Dispatch directly too, so a disabled button can't mask a missing guard in the handler.
  el("scanCourseGroups").dispatchEvent(new window.Event("click"));
  await settle();
  assert.deepEqual(messages, []);
  assert.deepEqual(injections, []);
});

test("group selection sends only the checked key and waits for SCRAPE_RESULT", async (t) => {
  const other = { ...group, key: "ma101", courseNumber: "MA101", courseName: "线性代数", credits: "2" };
  const { el, messages, deliver } = await openPopup(t, { replies: {
    SCAN_COURSE_GROUPS: { ok: true, groups: [group, other] },
    EXPAND_SELECTED_COURSES: { ok: true, accepted: true }
  } });
  el("scanCourseGroups").click();
  await settle();
  assert.equal(el("expandAndScrape").disabled, true);
  const options = [...el("groupList").querySelectorAll("label")];
  assert.equal(options.length, 2);
  options.find((option) => option.textContent.includes(group.courseName)).querySelector("input").click();
  assert.equal(el("expandAndScrape").disabled, false);
  el("expandAndScrape").click();
  await settle();
  const request = messages.find((message) => message.type === "EXPAND_SELECTED_COURSES");
  assert.deepEqual(request.payload.selectedGroupKeys, [group.key]);
  assert.equal(el("scanCourseGroups").disabled, true);
  deliver(resultFor(classes, { accumulatedSelection: true, processedGroupKeys: [group.key] }));
  await settle();
  assert.equal(el("scanCourseGroups").disabled, false);
  assert.match(el("courseRows").textContent, /甲老师/);
  assert.match(el("courseRows").textContent, /乙老师/);
  assert.equal(el("generatePlans").disabled, false);
});

test("a generated plan survives reopening and the first plan can be selected again from candidates", async (t) => {
  const store = {};
  saveResult(store, resultFor(classes));
  const first = await openPopup(t, { store });
  first.el("generatePlans").click();
  // The popup defers planning to allow its busy indicator to render.
  for (let i = 0; i < 100 && first.el("planSelect").disabled; i++) await delay(10);
  assert.equal(first.el("planSelect").value, "0");
  assert.equal(first.el("showCalendar").disabled, false);
  const planned = first.el("courseRows").textContent;
  assert.equal(planned.match(/[甲乙]老师/g)?.length, 1);
  first.window.close();

  const { el, window, messages } = await openPopup(t, { store });
  assert.equal(el("planSelect").value, "0");
  assert.equal(el("courseRows").textContent, planned);
  assert.equal(el("showCalendar").disabled, false);
  el("showCandidates").click();
  assert.equal(el("showCalendar").disabled, true);
  assert.match(el("courseRows").textContent, /甲老师/);
  assert.match(el("courseRows").textContent, /乙老师/);
  const select = el("planSelect");
  assert.equal(select.disabled, false);
  assert.notEqual(select.value, "0", "reselecting an unchanged value would not fire a change event");
  select.value = "0";
  select.dispatchEvent(new window.Event("change", { bubbles: true }));
  assert.equal(el("courseRows").textContent, planned);
  assert.equal(el("showCalendar").disabled, false);
  el("showCalendar").click();
  await settle();
  const preview = messages.find((message) => message.type === "SHOW_CALENDAR");
  assert.equal(preview.payload.courses.length, 1);
  assert.equal(preview.payload.courses[0].weekMask, (1 << 17) - 1);
});

test("direct public electives bypass old group selections during scanning and after reopening", async (t) => {
  const store = {
    "courseScraper:groups:bkxk.szu.edu.cn": { groups: [group], selectedGroupKeys: [group.key] }
  };
  const result = resultFor([
    { courseName: "音乐鉴赏", courseCategory: "校公选课", credits: "2", time: "1-17周 星期五 9-10节" }
  ], { directPublic: true, processedGroupKeys: [] });
  const popup = await openPopup(t, { store, replies: {
    SCAN_COURSE_GROUPS: { ok: true, groups: [], result }
  } });
  saveResult(store, result);
  popup.el("scanCourseGroups").click();
  await settle();
  assert.match(popup.el("courseRows").textContent, /音乐鉴赏/);
  assert.equal(popup.el("generatePlans").disabled, false);
  popup.window.close();
  const reopened = await openPopup(t, { store });
  assert.match(reopened.el("courseRows").textContent, /音乐鉴赏/);
  assert.equal(reopened.el("generatePlans").disabled, false);
});

test("category exclusions suspend fetching and planning but a search leaves other selections intact", async (t) => {
  const sports = { ...group, key: "pe", courseName: "游泳", courseNumber: "PE01", courseCategory: "体育类" };
  const store = {
    "courseScraper:groups:bkxk.szu.edu.cn": { groups: [group, sports], selectedGroupKeys: [group.key, sports.key] }
  };
  saveResult(store, resultFor([...classes, { ...sports, time: "星期三 7-8节" }]));
  const { el, window, messages } = await openPopup(t, { store, replies: {
    EXPAND_SELECTED_COURSES_ALL_PAGES: { ok: true, accepted: true }
  } });
  el("groupSearch").value = "游泳";
  el("groupSearch").dispatchEvent(new window.Event("input"));
  assert.equal(el("groupList").querySelectorAll("input").length, 1);
  assert.equal(el("selectedGroupCount").textContent, "已选 2 门");
  el("filterSports").click();
  await settle();
  assert.equal(el("selectedGroupCount").textContent, "已选 1 门");
  assert.doesNotMatch(el("courseRows").textContent, /游泳/);
  el("filterProfessionalRequired").click();
  await settle();
  assert.equal(el("expandAllPages").disabled, true);
  assert.equal(el("generatePlans").disabled, true);
  el("filterProfessionalRequired").click();
  await settle();
  el("expandAllPages").click();
  await settle();
  assert.deepEqual(messages.find((m) => m.type === "EXPAND_SELECTED_COURSES_ALL_PAGES").payload.selectedGroupKeys, [group.key]);
});

test("old cache removes URL parameters and keeps excluded classes after upgrade", async (t) => {
  const key = "courseScraper:deleted:bkxk.szu.edu.cn";
  const store = { [key]: ["数据结构|甲老师||1-17周星期一3-4节||3|专业课|必修"] };
  saveResult(store, resultFor(classes, { url: courseUrl + "?token=fixture#extra" }));
  const { el } = await openPopup(t, { store });
  assert.doesNotMatch(JSON.stringify(store), /token=|#extra/);
  assert.match(store[key][0], /^数据结构\|cs101\|/);
  assert.doesNotMatch(el("courseRows").textContent, /甲老师/);
  assert.match(el("courseRows").textContent, /乙老师/);
  el("resetCourseEdits").click();
  await settle();
  assert.match(el("courseRows").textContent, /甲老师/);
});

test("exclusion and CSV export distinguish teachers with the same timetable and different class numbers", async (t) => {
  const store = {};
  saveResult(store, resultFor([
    { ...classes[0], classNumber: "01" },
    { ...classes[0], classNumber: "02", teacher: "乙老师" }
  ]));
  const { el, window } = await openPopup(t, { store });
  el("courseRows").querySelector("button").click();
  assert.equal(el("countLabel").textContent, "1");
  let text;
  Object.defineProperty(window.navigator, "clipboard", { value: { writeText(value) { text = value; } } });
  el("copyCsv").click();
  await settle();
  assert.match(text, /教学班号/);
  assert.match(text, /,02,/);
  assert.doesNotMatch(text, /甲老师/);
  el("copyJson").click();
  await settle();
  assert.deepEqual(JSON.parse(text).map((course) => course.classNumber), ["02"]);
});

test("popup recovers completed background scans once, then clears only this site's data", async (t) => {
  const scanned = "courseScraper:scanned:bkxk.szu.edu.cn";
  const cached = "courseScraper:groups:bkxk.szu.edu.cn";
  const remote = "courseScraper:groups:bkxk.webvpn.szu.edu.cn";
  const store = { [scanned]: [group], [remote]: { groups: [group] } };
  const { el } = await openPopup(t, { store });
  assert.equal(store[scanned], undefined);
  assert.deepEqual(store[cached].groups, [group]);
  assert.equal(el("groupList").querySelectorAll("input").length, 1);
  const dialog = el("confirmClear");
  dialog.showModal = () => { dialog.open = true; };
  el("clearAllCache").click();
  await dialog.onclose();
  assert.ok(store[cached]);
  el("clearAllCache").click();
  dialog.returnValue = "yes";
  await dialog.onclose();
  await settle();
  assert.equal(store[cached], undefined);
  assert.deepEqual(store[remote].groups, [group]);
  assert.equal(el("groupPicker").hidden, true);
});

function openPanelInPopup(popup, panel) {
  popup.window.document.querySelector(`nav [data-panel="${panel}"]`).click();
  assert.equal(popup.el(panel).hidden, false);
}

function setRuleInput(popup, id, value) {
  const input = popup.el(id);
  input.value = value;
  input.dispatchEvent(new popup.window.Event("input", { bubbles: true }));
}

function courseRule(popup, name) {
  const rows = [...popup.el("ruleList").querySelectorAll(".rule-item")];
  const row = rows.find((item) => item.textContent.includes(name));
  assert.ok(row, `missing rule for ${name}`);
  return row;
}

function sectionRule(popup, name, teacher) {
  let row = courseRule(popup, name);
  if (!row.querySelector(".rule-class:not([hidden])")) {
    row.querySelector(".rule-expand").click();
    row = courseRule(popup, name);
  }
  const section = [...row.querySelectorAll(".rule-class")].find((item) => item.textContent.includes(teacher));
  assert.ok(section, `missing class for ${teacher}`);
  return section;
}

async function generateFromPopup(popup) {
  openPanelInPopup(popup, "planner");
  popup.el("generatePlans").click();
  await settle();
  // Scanning is disabled while the deferred solver runs, including unsuccessful attempts.
  for (let i = 0; i < 100 && popup.el("scanCourseGroups").disabled; i++) await delay(10);
  assert.equal(popup.el("scanCourseGroups").disabled, false);
}

test("rules combine a pinned class, required course, block and fractional credit bounds in every plan", async (t) => {
  const store = {};
  const minor = { courseName: "音乐欣赏", credits: "1.5", time: "星期三 7-8节" };
  const rows = [
    ...classes.map((c, i) => ({ ...c, classNumber: `0${i + 1}` })),
    minor, { ...minor, courseName: "游泳" }, { ...minor, courseName: "素描" },
    { courseName: "摄影", credits: "1", time: "星期四 9-10节" },
    { courseName: "写作", credits: "1", time: "星期五 7-8节" }
  ];
  saveResult(store, resultFor(rows));
  const popup = await openPopup(t, { store });
  openPanelInPopup(popup, "rules");
  sectionRule(popup, "数据结构", "乙老师").querySelector(".pin-class").click();
  courseRule(popup, "摄影").querySelector('[data-mode="required"]').click();
  courseRule(popup, "游泳").querySelector('[data-mode="blocked"]').click();
  setRuleInput(popup, "minCredits", "5.5");
  setRuleInput(popup, "maxCredits", "5.5");
  for (const query of ["CS101", "乙老师", "数据结构"]) {
    setRuleInput(popup, "ruleSearch", query);
    assert.equal(popup.el("ruleList").querySelectorAll(".rule-item").length, 1);
    courseRule(popup, "数据结构");
  }
  await generateFromPopup(popup);
  assert.equal(popup.el("planSelect").options.length, 2, "same layout is listed once after the placeholder");
  const select = popup.el("variantSelect");
  assert.equal(popup.el("variantRow").hidden, false);
  const plans = [...select.options].filter((option) => option.value !== "");
  assert.equal(plans.length, 2, popup.el("status").textContent);
  for (const option of plans) {
    select.value = option.value;
    select.dispatchEvent(new popup.window.Event("change"));
    const text = popup.el("courseRows").textContent;
    assert.match(text, /乙老师/);
    assert.match(text, /摄影/);
    assert.match(text, /音乐欣赏|素描/);
    assert.doesNotMatch(text, /甲老师|游泳|写作/);
    assert.equal(popup.el("creditLabel").textContent, "5.5");
  }
  popup.window.close();

  const reopened = await openPopup(t, { store });
  assert.equal(reopened.el("planSelect").value, "0");
  assert.equal(reopened.el("variantSelect").value, "1");
  assert.equal(reopened.el("minCredits").value, "5.5");
  assert.equal(reopened.el("maxCredits").value, "5.5");
  reopened.el("showCandidates").click();
  assert.doesNotMatch(reopened.el("courseRows").textContent, /甲老师|游泳/);
  openPanelInPopup(reopened, "rules");
  courseRule(reopened, "游泳").querySelector('[data-mode="optional"]').click();
  assert.match(reopened.el("courseRows").textContent, /游泳/);
  assert.equal(reopened.el("downloadAllPlans").disabled, true);
  assert.equal(reopened.el("planSelect").disabled, true);
  assert.ok([...popup.messages, ...reopened.messages].every((m) => ["UPDATE_CALENDAR", "CLOSE_CALENDAR"].includes(m.type)));
});

function changeSelect(popup, id, option) {
  const select = popup.el(id);
  select.value = option;
  assert.equal(select.value, option);
  select.dispatchEvent(new popup.window.Event("change", { bubbles: true }));
}

function editGrid(popup) {
  const dialog = popup.el("timeGridDialog");
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  popup.el("editTimeGrid").click();
  assert.ok(dialog.open);
  return selector => dialog.querySelector(selector).click();
}

test("time grid applies to every layout, cancellation and reopening keep saved targets", async t => {
  const store = {};
  const lab = { courseName: "短期实验", credits: 1, time: "第4、14周 周四 7-8节" };
  const base = ["一","二","三"].map(day => ({
    courseName: "课" + day, time: "1-17周 周" + day + " 3-4节", credits: 2
  }));
  saveResult(store, resultFor([...base, lab, { courseName: "不排", time: "周五 3节" }, { courseName: "午课", time: "周一 7节" }]));
  const popup = await openPopup(t, { store });
  changeSelect(popup, "strategySelect", "long-break");
  changeSelect(popup, "planningMode", "advanced");
  assert.equal(popup.el("extraWeeks").disabled, true);
  changeSelect(popup, "maxDaysSelect", "3");
  assert.equal(popup.el("extraWeeks").disabled, false);
  changeSelect(popup, "extraWeeks", "2");
  const click = editGrid(popup);
  click('[data-day="5"]');
  click('[data-slot="1:7"]');
  click('[data-mode="required"]');
  click('[data-day="2"]');
  click('[data-slot="4:8"]');
  click("#timeGridApply");
  await generateFromPopup(popup);
  const select = popup.el("planSelect");
  assert.match(select.selectedOptions[0].textContent, /3\/4 天/);
  assert.equal(popup.el("advancedOptions").hidden, true);
  assert.match(popup.el("expandAdvanced").textContent, /允许超限 2 周/);
  popup.el("expandAdvanced").click();
  assert.equal(popup.el("advancedOptions").hidden, false);
  assert.match(popup.el("planMeta").textContent, /最忙 4 天/);
  assert.match(popup.el("planMeta").textContent, /4周、14周/);
  for (const option of [...select.options].slice(1)) {
    changeSelect(popup, "planSelect", option.value);
    const text = popup.el("courseRows").textContent;
    assert.match(text, /课二/);
    assert.match(text, /短期实验/);
    assert.doesNotMatch(text, /不排|午课/);
  }
  {
    const cancel = editGrid(popup);
    cancel("#timeGridClear");
    cancel("#timeGridCancel");
  }
  const restored = await openPopup(t, { store });
  assert.equal(restored.el("planSelect").value, select.value);
  assert.equal(restored.el("extraWeeks").value, "2");
  assert.equal(restored.el("strategySelect").value, "long-break");
  assert.match(restored.el("editTimeGrid").textContent, /4/);
  const apply = editGrid(restored);
  const dialog = restored.el("timeGridDialog");
  assert.equal(dialog.querySelectorAll("[data-slot]").length, 105);
  assert.equal(dialog.querySelector('[data-day="5"]').dataset.state, "free");
  assert.equal(dialog.querySelector('[data-slot="4:8"]').dataset.state, "required");
  apply("#timeGridClear");
  apply('[data-mode="required"]');
  apply('[data-slot="7:14"]');
  apply("#timeGridApply");
  assert.equal(restored.el("planSelect").disabled, true);
  await generateFromPopup(restored);
  assert.match(restored.el("status").textContent, /周日.*14.*没有/);
  assert.equal(restored.el("showCalendar").disabled, true);
});

test("equivalent times get a second selector, different layouts and preview remain accessible", async t => {
  const store = {};
  const many = Array.from({ length: 12 }, (_, i) => ({ ...classes[0], classNumber: String(i + 1), teacher: "教师" + (i + 1) }));
  saveResult(store, resultFor([...many, { ...classes[1], time: "1-17周 星期一 5-6节" }]));
  const popup = await openPopup(t, { store });
  await generateFromPopup(popup);
  const layout = popup.el("planSelect");
  assert.equal(layout.options.length, 3);
  assert.match(layout.options[1].textContent, /周一[35]节/);
  const multiple = [...layout.options].find(option => option.textContent.includes("12 组"));
  changeSelect(popup, "planSelect", multiple.value);
  assert.equal(popup.el("variantSelect").options.length, 12);
  const target = popup.el("variantSelect").options[8];
  assert.match(target.textContent, /教师9/);
  changeSelect(popup, "variantSelect", target.value);
  assert.match(popup.el("courseRows").textContent, /教师9/);
  assert.match(popup.messages.at(-1).payload.courses[0].teacher, /教师9/);
  const reopened = await openPopup(t, { store });
  assert.equal(reopened.el("variantSelect").value, target.value);
  assert.match(reopened.el("courseRows").textContent, /教师9/);
  changeSelect(reopened, "planSelect", multiple.value === "0" ? "1" : "0");
  assert.equal(reopened.el("variantRow").hidden, true);
  assert.match(reopened.el("courseRows").textContent, /乙老师/);
});

test("day counting modes label partial terms, carry over into the calendar and preserve each weekly limit", async t => {
  const store = {};
  const regular = ["一","二","三"].map(day => ({
    courseName: "课程" + day, time: "1-17周 周" + day + " 1-2节"
  }));
  saveResult(store, resultFor([...regular, { courseName: "形势与政策", time: "9-17周 周四 11-12节" },
    { courseName: "心理健康", time: "8、13周 周日 11-12节" }]));
  const popup = await openPopup(t, { store });
  assert.equal(popup.el("dayMode").value, "weekly");
  changeSelect(popup, "planningMode", "advanced");
  changeSelect(popup, "maxDaysSelect", "4");
  changeSelect(popup, "extraWeeks", "2");
  changeSelect(popup, "dayMode", "weighted");
  assert.equal(popup.el("extraWeeks").disabled, true);
  assert.match(popup.el("dayModeHint").textContent, /9\/17/);
  await generateFromPopup(popup);
  assert.match(popup.el("planSelect").selectedOptions[0].textContent, /周均 3\.65 天/);
  assert.match(popup.el("courseRows").textContent, /形势与政策后半学期/);
  assert.match(popup.el("courseRows").textContent, /心理健康仅 2 周/);
  assert.match(popup.el("planMeta").textContent, /最忙 5 天/);
  assert.match(popup.el("planMeta").textContent, /周四 9\/17 周 · 周日 2\/17 周/);
  const saved = store["courseScraper:plans:bkxk.szu.edu.cn"];
  assert.equal(saved.planResult.constraints.extraWeeks, 0);
  const again = await openPopup(t, { store });
  assert.equal(again.el("dayMode").value, "weighted");
  again.el("showCalendar").click();
  await settle();
  const preview = again.messages.find(m => m.type === "SHOW_CALENDAR").payload;
  assert.equal(preview.dayMode, "weighted");
  assert.equal(preview.termWeeks, 17);
  assert.equal(preview.courses.length, 5);
  changeSelect(again, "dayMode", "regular");
  changeSelect(again, "maxDaysSelect", "3");
  await generateFromPopup(again);
  assert.match(again.el("planSelect").selectedOptions[0].textContent, /常规日 3 天/);
  assert.equal(again.el("countLabel").textContent, "5");
  changeSelect(again, "dayMode", "weekly");
  assert.equal(again.el("extraWeeks").disabled, false);
  assert.equal(again.el("extraWeeks").value, "2");
});

test("enrollment opens only the selected timetable, even after upgrading, and never starts automatically", async t => {
  const store = {};
  const courses = ["01", "02"].map((classNumber, i) => ({
    ...classes[0], classNumber, teacher: "教师" + i, rawText: "不要发送原文"
  }));
  saveResult(store, resultFor(courses));
  const prior = await openPopup(t, { store });
  assert.equal(prior.el("showEnrollment").disabled, true);
  await generateFromPopup(prior);
  changeSelect(prior, "variantSelect", "1");
  assert.ok(!prior.messages.some(m => m.type === "SHOW_ENROLLMENT"));
  store["courseScraper:plans:bkxk.szu.edu.cn"].version = "0.10.0";
  const popup = await openPopup(t, { store, replies: { SHOW_ENROLLMENT: { ok: true, opened: true } } });
  assert.equal(popup.el("variantSelect").value, "1");
  assert.deepEqual(popup.messages, []);
  popup.el("showEnrollment").click();
  await settle();
  assert.equal(popup.messages.length, 1);
  const { type, payload } = popup.messages[0];
  assert.equal(type, "SHOW_ENROLLMENT");
  assert.equal(payload.host, "bkxk.szu.edu.cn");
  assert.equal(payload.courses.length, 1);
  assert.equal(payload.courses[0].classNumber, "02");
  assert.equal(payload.courses[0].teacher, "教师1");
  assert.equal(payload.courses[0].rawText, undefined);
  assert.match(payload.label, /布局 1 · 组合 2/);
  popup.el("showCandidates").click();
  assert.equal(popup.el("showEnrollment").hidden, true);
  assert.equal(popup.messages.at(-1).type, "CLOSE_CALENDAR");
});

test("a popup updated on disk directs old extensions to reload before contacting the page", async t => {
  const store = {};
  saveResult(store, resultFor(classes));
  const popup = await openPopup(t, { store });
  popup.window.chrome.runtime.getManifest = () => ({version: "0.10.0", content_scripts: [{js:["scheduler.js", "content-script.js"]}]});
  await generateFromPopup(popup);
  popup.el("showEnrollment").click();
  await settle();
  assert.match(popup.el("status").textContent, /重新加载/);
  assert.ok(!popup.messages.some(m => m.type === "SHOW_ENROLLMENT"));
});

test("individual exclusions persist and can be restored without re-enabling another class", async (t) => {
  const store = {};
  saveResult(store, resultFor(classes));
  const first = await openPopup(t, { store });
  openPanelInPopup(first, "rules");
  for (const teacher of ["甲老师", "乙老师"]) {
    sectionRule(first, "数据结构", teacher).querySelector(".toggle-class").click();
  }
  assert.equal(first.el("generatePlans").disabled, true);
  first.window.close();
  const next = await openPopup(t, { store });
  openPanelInPopup(next, "rules");
  sectionRule(next, "数据结构", "甲老师").querySelector(".toggle-class").click();
  assert.match(next.el("courseRows").textContent, /甲老师/);
  assert.doesNotMatch(next.el("courseRows").textContent, /乙老师/);
  assert.equal(next.el("generatePlans").disabled, false);
});

test("a missing pinned class after refresh cannot silently switch teachers or drop a required course", async (t) => {
  const store = {};
  const elective = { courseName: "素描", credits: "2", time: "星期四 3-4节" };
  saveResult(store, resultFor([...classes, elective]));
  const popup = await openPopup(t, { store });
  openPanelInPopup(popup, "rules");
  sectionRule(popup, "数据结构", "乙老师").querySelector(".pin-class").click();
  await generateFromPopup(popup);
  assert.match(popup.el("courseRows").textContent, /乙老师/);
  popup.deliver(resultFor([classes[0], elective], { scrapedAt: "2026-02-01T00:00:00Z" }));
  await generateFromPopup(popup);
  assert.equal(popup.el("planSelect").disabled, true);
  assert.equal(popup.el("showCalendar").disabled, true);
  assert.equal(popup.el("downloadAllPlans").disabled, true);
});

test("zero and invalid credit limits reject plans, empty fields remove the bounds", async (t) => {
  const store = {};
  saveResult(store, resultFor(classes));
  const popup = await openPopup(t, { store });
  await generateFromPopup(popup);
  assert.equal(popup.el("planSelect").disabled, false);
  for (const [min, max] of [["", "0"], ["-1", "4"], ["4", "3"], ["3.5", ""]]) {
    openPanelInPopup(popup, "rules");
    setRuleInput(popup, "minCredits", min);
    setRuleInput(popup, "maxCredits", max);
    assert.equal(popup.el("showCalendar").disabled, true);
    await generateFromPopup(popup);
    assert.equal(popup.el("planSelect").disabled, true, `unexpected plan for ${min} to ${max}`);
  }
  openPanelInPopup(popup, "rules");
  setRuleInput(popup, "minCredits", "");
  await generateFromPopup(popup);
  assert.equal(popup.el("planSelect").disabled, false);
  assert.equal(popup.el("creditLabel").textContent, "3");
});

test("manual-only plans survive reopening and reserve their time against later website results", async (t) => {
  const store = {};
  const first = await openPopup(t, { store });
  openPanelInPopup(first, "rules");
  // jsdom does not provide the native modal methods. Exercise the real form and save handler.
  const { HTMLDialogElement, Event } = first.window;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
  first.el("addCourse").click();
  const fields = first.el("manualCourse").querySelector("form").elements;
  fields.courseName.value = "自习";
  fields.credits.value = "1.5";
  fields.day.value = "1";
  fields.start.value = "3";
  fields.end.value = "4";
  first.el("manualSave").click();
  await settle();
  assert.equal(first.el("manualCourse"), null);
  await generateFromPopup(first);
  assert.equal(first.el("planSelect").value, "0");
  assert.match(first.el("courseRows").textContent, /自习/);
  first.window.close();
  const reopened = await openPopup(t, { store });
  assert.equal(reopened.el("planSelect").value, "0");
  assert.equal(reopened.el("creditLabel").textContent, "1.5");
  reopened.deliver(resultFor(classes));
  await generateFromPopup(reopened);
  assert.equal(reopened.el("planSelect").value, "0");
  assert.match(reopened.el("courseRows").textContent, /自习/);
  assert.match(reopened.el("courseRows").textContent, /乙老师/);
  assert.doesNotMatch(reopened.el("courseRows").textContent, /甲老师/);
  assert.equal(reopened.el("creditLabel").textContent, "4.5");
  assert.ok([...first.messages, ...reopened.messages].every((m) => ["UPDATE_CALENDAR", "CLOSE_CALENDAR"].includes(m.type)));
});

test("a checked but unread course is named and can be fetched separately without resending other groups", async (t) => {
  const second = { ...group, key: "MA", courseNumber: "MA", courseName: "数学" };
  const store = {
    "courseScraper:groups:bkxk.szu.edu.cn": { groups: [group, second], selectedGroupKeys: [group.key, second.key] }
  };
  saveResult(store, resultFor(classes));
  const popup = await openPopup(t, { store, replies: {
    EXPAND_MISSING_COURSES_ALL_PAGES: { ok: true, accepted: true }
  } });
  const button = popup.el("planner").querySelector(".pending");
  assert.equal(button.hidden, false);
  assert.equal(button.textContent, "1 门待补读");
  const dialog = popup.el("pendingDialog");
  dialog.showModal = () => { dialog.open = true; };
  button.click();
  assert.match(popup.el("pendingNames").textContent, /数学/);
  assert.doesNotMatch(popup.el("pendingNames").textContent, /数据结构/);
  dialog.onclose();
  assert.deepEqual(popup.messages, []);
  button.click();
  dialog.returnValue = "read";
  dialog.onclose();
  await settle();
  assert.deepEqual(popup.messages.at(-1).payload.selectedGroupKeys, ["MA"]);
  assert.equal(popup.messages.at(-1).type, "EXPAND_MISSING_COURSES_ALL_PAGES");
  assert.deepEqual(popup.messages.at(-1).payload.baseCourses, classes);
  assert.equal(popup.messages.at(-1).payload.appendMissing, true);
  popup.deliver(resultFor([...classes, { ...second, time: "周五 1-2节" }]));
  assert.equal(button.hidden, true);
  assert.match(popup.el("status").textContent, /已保留 2 .*新增 1/);
});

for (const stale of [true, false]) {
  test("gap fill safeguards 37 classes and credit settings on " + (stale ? "unknown command" : "an incomplete notification"), async t => {
    const base = Array.from({ length: 37 }, (_, i) => ({ ...classes[0], classNumber: String(i + 1) }));
    const missing = Array.from({ length: 5 }, (_, i) => ({
      ...group, key: "MA" + i, courseNumber: "MA" + i, courseName: "数学" + i
    }));
    const groups = [group, ...missing];
    const store = {
      "courseScraper:groups:bkxk.szu.edu.cn": { groups, selectedGroupKeys: groups.map(g => g.key) },
      "courseScraper:rules:bkxk.szu.edu.cn": { minCredits: "25", maxCredits: "28" }
    };
    saveResult(store, resultFor(base));
    const popup = await openPopup(t, { store, replies: {
      EXPAND_MISSING_COURSES_ALL_PAGES: stale ? { ok: false, error: "未知操作" } : { ok: true, accepted: true }
    } });
    const button = popup.el("planner").querySelector(".pending");
    assert.equal(button.textContent, "5 门待补读");
    const dialog = popup.el("pendingDialog");
    dialog.showModal = () => {};
    button.click();
    dialog.returnValue = "read";
    dialog.onclose();
    await settle();
    assert.deepEqual(popup.messages.map(m => m.type), ["EXPAND_MISSING_COURSES_ALL_PAGES"]);
    if (stale) {
      assert.match(popup.el("status").textContent, /旧版.*重新加载/);
    } else {
      popup.deliver(resultFor([missing[0]]));
      await settle();
      assert.match(popup.el("status").textContent, /结果不完整/);
    }
    assert.equal(popup.el("countLabel").textContent, "37");
    const restored = await openPopup(t, { store });
    assert.equal(restored.el("countLabel").textContent, stale ? "37" : "38");
    assert.match(restored.el("editRules").textContent, /25–28 学分/);
    assert.deepEqual(store["courseScraper:lastResult"].courses.slice(0, 37), base);
  });
}

test("blocked courses stay out of scans and restoring blocks preserves pins and the credit target", async (t) => {
  const second = { ...group, key: "MA", courseNumber: "MA", courseName: "数学", time: "星期三 3-4节" };
  const store = {
    "courseScraper:groups:bkxk.szu.edu.cn": { groups: [group, second], selectedGroupKeys: [group.key, second.key] }
  };
  saveResult(store, resultFor([...classes, second]));
  const popup = await openPopup(t, { store, replies: { EXPAND_SELECTED_COURSES: { ok: false, error: "测试" } } });
  openPanelInPopup(popup, "rules");
  sectionRule(popup, "数据结构", "乙老师").querySelector(".pin-class").click();
  setRuleInput(popup, "maxCredits", "3");
  courseRule(popup, "数学").querySelector('[data-mode="blocked"]').click();
  openPanelInPopup(popup, "library");
  popup.el("expandAndScrape").click();
  await settle();
  assert.deepEqual(popup.messages.at(-1).payload.selectedGroupKeys, [group.key]);
  popup.el("resetCourseEdits").click();
  await settle();
  assert.match(popup.el("courseRows").textContent, /数学/);
  await generateFromPopup(popup);
  assert.match(popup.el("courseRows").textContent, /乙老师/);
  assert.doesNotMatch(popup.el("courseRows").textContent, /甲老师|数学/);
  const saved = store["courseScraper:plans:bkxk.szu.edu.cn"].planResult;
  saved.constraints = Object.fromEntries(Object.entries(saved.constraints).reverse());
  const reopened = await openPopup(t, { store });
  assert.equal(reopened.el("planSelect").value, "0");
  assert.equal(reopened.el("maxCredits").value, "3");
});

test("manual course edit and removal keep the old plan invalid and clear only the local rule", async (t) => {
  const store = {};
  saveResult(store, resultFor(classes));
  const popup = await openPopup(t, { store });
  const { el, window } = popup;
  const dialog = el("confirmClear");
  dialog.showModal = () => { dialog.open = true; };
  window.ManualCourse.open = ({ course, onSave }) => onSave({
    courseName: course ? "实践二" : "实践一", credits: "1", teacher: "", time: "周五 1-2节"
  });
  openPanelInPopup(popup, "rules");
  el("addCourse").click();
  await generateFromPopup(popup);
  assert.match(el("courseRows").textContent, /实践一/);
  openPanelInPopup(popup, "rules");
  courseRule(popup, "实践一").querySelector(".edit-manual").click();
  assert.equal(el("showCalendar").disabled, true);
  assert.doesNotMatch(el("ruleList").textContent, /实践一/);
  courseRule(popup, "实践二").querySelector(".remove-manual").click();
  await dialog.onclose();
  courseRule(popup, "实践二").querySelector(".remove-manual").click();
  dialog.returnValue = "yes";
  await dialog.onclose();
  await settle();
  const restored = await openPopup(t, { store });
  await generateFromPopup(restored);
  assert.doesNotMatch(restored.el("courseRows").textContent, /实践/);
  assert.equal(restored.el("creditLabel").textContent, "3");
});

test("reading the full section is opt-in, includes teaching classes and has no default page cutoff", async t => {
  const store = { "courseScraper:autoHosts:v2": { "bkxk.szu.edu.cn": true } };
  const popup = await openPopup(t, { store, replies: {
    SCAN_COURSE_GROUPS_ALL_PAGES: { ok: true, groups: [group], pages: 52, result: resultFor(classes) }
  } });
  assert.equal(popup.el("autoToggle"), null);
  assert.deepEqual(popup.messages, []);
  popup.el("scanAllPages").click();
  await settle();
  assert.equal(popup.messages.length, 1);
  assert.equal(popup.messages[0].payload.readAllDetails, true);
  assert.equal(Object.hasOwn(popup.messages[0].payload, "maxPages"), false);
  assert.match(popup.el("courseRows").textContent, /乙老师/);
  assert.match(popup.el("status").textContent, /52 页/);
  assert.deepEqual(store["courseScraper:groups:bkxk.szu.edu.cn"].selectedGroupKeys, [group.key]);
  popup.el("crawlPageLimit").value = "75";
  popup.el("scanDirectory").click();
  await settle();
  assert.equal(popup.messages.at(-1).payload.readAllDetails, false);
  assert.equal(popup.messages.at(-1).payload.maxPages, 75);
});

test("a background full scan is recovered once and preserves deliberate unchecks", async t => {
  const other = { ...group, courseName: "数据库", courseNumber: "DB", key: "db" };
  const store = {
    "courseScraper:groups:bkxk.szu.edu.cn": { groups: [other], selectedGroupKeys: [] },
    "courseScraper:scanState:bkxk.szu.edu.cn": { status: "done", mode: "all", message: "已读完 3 页" },
    "courseScraper:scanned:bkxk.szu.edu.cn": [group, other]
  };
  saveResult(store, resultFor([...classes, { ...other, time: "周三 3-4节" }]));
  const first = await openPopup(t, { store });
  assert.match(first.el("status").textContent, /3 页/);
  assert.equal(first.el("countLabel").textContent, "2");
  assert.equal(store["courseScraper:scanned:bkxk.szu.edu.cn"], undefined);
  const again = await openPopup(t, { store });
  assert.equal(again.el("countLabel").textContent, "2");
  assert.deepEqual(again.messages, []);
});

test("reopening a running scan only queries its status, pause is explicit", async t => {
  const store = { "courseScraper:scanState:bkxk.szu.edu.cn": { status: "running", mode: "all" } };
  const popup = await openPopup(t, { store, replies: {
    GET_SCAN_STATE: { ok: true, active: true, message: "第 3 页" }, PAUSE_SCAN: { ok: true, paused: true }
  } });
  assert.deepEqual(popup.messages.map(m => m.type), ["GET_SCAN_STATE"]);
  assert.equal(popup.el("scanAllPages").disabled, true);
  assert.equal(popup.el("pauseScan").disabled, false);
  assert.match(popup.el("status").textContent, /第 3 页/);
  popup.el("pauseScan").click();
  await settle();
  assert.equal(popup.messages.at(-1).type, "PAUSE_SCAN");
  assert.equal(popup.el("pauseScan").disabled, true);
});

async function aiPopup(t, store, reply) {
  const popup = await openPopup(t, { store });
  const { window, el } = popup;
  const calls = [];
  const session = {};
  window.TextDecoder = TextDecoder;
  window.chrome.permissions = { request: (permission, done) => done(true) };
  window.chrome.storage.session = {
    get(key, done) { done(key ? { [key]: session[key] } : session); },
    set(data, done) { Object.assign(session, data); done(); },
    remove(keys, done) { for (const key of [keys].flat()) delete session[key]; done(); }
  };
  window.fetch = async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
  };
  const dialog = el("aiDialog");
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new window.Event("close")); };
  el("openAi").click();
  await settle();
  return { ...popup, calls, session };
}

async function parseAi(popup, text) {
  setRuleInput(popup, "aiText", text);
  setRuleInput(popup, "aiBase", "https://ai.example.org/v1");
  setRuleInput(popup, "aiModel", "my-model");
  setRuleInput(popup, "aiKey", "fake-test-key");
  popup.el("interpretAi").click();
  for (let n = 0; n < 40 && popup.el("aiText").disabled; n++) await delay(5);
}

test("AI asks for review, respects manual rules, keeps secrets separate and restores the resulting plan", async t => {
  const store = {};
  saveResult(store, resultFor(classes.map(c => ({ ...c, rawText: "private-raw" }))));
  const first = await aiPopup(t, store, { requiredCourses: ["数据结构"], freeDays: [1],
    maxDaily: 4, preferTeachers: ["乙老师"], unsupported: ["<img onerror=bad>"] });
  assert.equal(first.calls.length, 0);
  await parseAi(first, "周一没课，最多四节，数据结构必排，最好是乙老师");
  assert.equal(first.calls.length, 1);
  const call = first.calls[0];
  assert.equal(call.url, "https://ai.example.org/v1/chat/completions");
  assert.doesNotMatch(call.options.body, /private-raw|bkxk\.szu|CS101|甲老师|fake-test-key/);
  assert.deepEqual(JSON.parse(JSON.parse(call.options.body).messages[1].content), { request: first.el("aiText").value });
  assert.equal(first.el("aiUnmet").querySelector("img"), null);
  assert.match(first.el("aiUnmet").textContent, /未纳入/);
  assert.equal(first.el("countLabel").textContent, "2");
  assert.equal(first.el("applyAi").disabled, false, first.el("aiStatus").textContent);
  first.el("applyAi").click();
  await delay(75);
  assert.equal(first.el("aiDialog").open, false, first.el("aiStatus").textContent);
  assert.match(first.el("courseRows").textContent, /乙老师/);
  assert.doesNotMatch(first.el("courseRows").textContent, /甲老师/);
  assert.doesNotMatch(JSON.stringify(store), /fake-test-key|周一没课/);
  assert.equal(Object.values(first.session).includes("fake-test-key"), true);
  assert.ok(!first.messages.some(m => m.type === "SHOW_ENROLLMENT"));
  const reopened = await aiPopup(t, store);
  assert.equal(reopened.el("showCalendar").disabled, false);
  assert.match(reopened.el("aiItems").textContent, /每天最多 4 节/);
  reopened.el("removeAi").click();
  assert.equal(reopened.el("countLabel").textContent, "2");
  assert.equal(reopened.el("aiLabel").textContent, "AI 排课");
  assert.equal(reopened.calls.length, 0);
});

test("an impossible AI change keeps the prior timetable, and unchecked criteria are removed before retry", async t => {
  const store = {};
  saveResult(store, resultFor(classes));
  const before = await openPopup(t, { store });
  await generateFromPopup(before);
  const old = before.el("courseRows").textContent;
  const popup = await aiPopup(t, store, { minCredits: 20, maxDaily: 4 });
  await parseAi(popup, "20学分起，每天最多四节");
  popup.el("applyAi").click();
  await delay(70);
  assert.match(popup.el("aiStatus").textContent, /原方案已保留/);
  assert.equal(popup.el("courseRows").textContent, old);
  assert.equal(popup.el("showCalendar").disabled, false);
  popup.el("aiItems").querySelector('input[value=minCredits]').click();
  popup.el("applyAi").click();
  await delay(70);
  assert.equal(popup.el("aiDialog").open, false);
  assert.equal(popup.el("aiLabel").textContent, "AI 要求 · 1");
  assert.equal(popup.calls.length, 1);
});

test("presets work without an API, can be undone and changes in the draft invalidate a preview", async t => {
  const store = {};
  saveResult(store, resultFor(classes));
  const popup = await aiPopup(t, store);
  const { el } = popup;
  el("aiPresets").querySelector("button").click();
  assert.equal(el("applyAi").disabled, false);
  setRuleInput(popup, "aiText", "周五要有课");
  assert.equal(el("applyAi").disabled, true);
  el("aiPresets").querySelector("button").click();
  el("applyAi").click();
  await delay(85);
  assert.equal(el("strategySelect").value, "long-break");
  el("openAi").click();
  el("removeAi").click();
  assert.equal(el("strategySelect").value, "compact");
  assert.equal(popup.calls.length, 0);
});
