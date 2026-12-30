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
  for (const id of ["autoToggle", "scanCourseGroups", "scanAllPages", "expandAndScrape", "expandAllPages", "showCalendar"]) {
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
