const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { version, content_scripts } = require("./manifest.json");
const { JSDOM, VirtualConsole } = require("jsdom");

// Execute the extension's public message handler on local SZU fixtures only.
function scraper(t, html) {
  const saved = {};
  const messages = [];
  const errors = [];
  let listener;
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error));
  const dom = new JSDOM(html, {
    url: "https://bkxk.szu.edu.cn/selection?token=fake-token#secret",
    runScripts: "outside-only", virtualConsole
  });
  const { window } = dom;
  t.after(() => {
    window.close();
    assert.deepEqual(errors, []);
  });
  // jsdom doesn't do layout. Respect hidden ancestors when emulating a box.
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return this.closest("[hidden]") ? new window.DOMRect() : new window.DOMRect(0, 0, 40, 20);
  };
  let autoScan;
  window.setTimeout = (fn) => {
    if (fn.name === "checkAutoScrape") autoScan = fn;
    else queueMicrotask(fn);
  };
  window.chrome = {
    runtime: {
      getManifest: () => ({ version }),
      onMessage: { addListener: (fn) => { listener = fn; } },
      sendMessage: (message, done) => { messages.push(message); done(); }
    },
    storage: { local: {
      get: (_, done) => done(saved),
      set: (items, done) => { Object.assign(saved, items); done(); }
    } }
  };
  for (const file of content_scripts[0].js) {
    vm.runInContext(fs.readFileSync(require.resolve("./" + file), "utf8"), dom.getInternalVMContext(), { filename: file });
  }
  const send = (type, payload = {}) => new Promise((resolve, reject) => {
    const accepted = listener({ source: "course-scraper-popup:" + version, type, payload }, {}, resolve);
    if (!accepted) reject(new Error("Popup and content-script versions differ"));
  });
  return { send, messages, saved, window, document: window.document, autoScan };
}

async function calendar(t) {
  const { window, document, send } = scraper(t, "<main></main>");
  // Capture the closed root only in this isolated jsdom instance.
  const attach = window.Element.prototype.attachShadow;
  let root;
  window.Element.prototype.attachShadow = function (options) {
    root = attach.call(this, options);
    return root;
  };
  const courses = ["单", "双"].map((parity) => ({
    courseName: parity + "周课程",
    ...window.CourseScheduler.parseSchedule(`1-17周(${parity}) 星期七 15节`)[0]
  }));
  assert.equal((await send("SHOW_CALENDAR", { courses })).ok, true);
  return { window, document, send, root, courses };
}

test("calendar separates alternate-week classes sharing the last period on Sunday", async (t) => {
  const { root } = await calendar(t);
  const cards = [...root.querySelectorAll(".course")];
  assert.equal(cards.length, 2);
  assert.notEqual(cards[0].style.gridColumn, cards[1].style.gridColumn);
  const period = [...root.querySelectorAll(".period")].find((node) => node.textContent === "15");
  for (const card of cards) {
    assert.match(card.title, /周日 第 15 节/);
    assert.equal(card.style.gridRow.split("/")[0].trim(), period.style.gridRow);
  }
});

test("calendar keeps the selected week when changing plans and stays closed after dismissal", async (t) => {
  const { window, document, send, root, courses } = await calendar(t);
  const week = root.querySelector("select");
  const names = () => Array.from(root.querySelectorAll(".course strong"), (node) => node.textContent);
  week.value = "2";
  week.dispatchEvent(new window.Event("change"));
  assert.deepEqual(names(), ["双周课程"]);
  const replacement = [courses[0], { ...courses[1], courseName: "新课" }];
  assert.equal((await send("UPDATE_CALENDAR", { courses: replacement })).updated, true);
  assert.equal(root.querySelector("select").value, "2");
  assert.deepEqual(names(), ["新课"]);
  week.value = "17";
  week.dispatchEvent(new window.Event("change"));
  assert.deepEqual(names(), ["单周课程"]);
  root.querySelector("button[aria-label='关闭课表']").click();
  assert.equal((await send("UPDATE_CALENDAR", { courses })).updated, false);
  assert.equal(document.getElementById("course-scraper-calendar"), null);
});

test("calendar shows partial-term cards, weekday coverage and actual attendance for individual weeks", async t => {
  const { window, send, root } = await calendar(t);
  const courses = [
    ["甲", "1-17周 星期一 3-4节"], ["乙", "1-17周 星期二 3-4节"], ["丙", "1-17周 星期三 3-4节"],
    ["形势与政策", "9-17周 星期四 11-12节"], ["大学生心理健康", "8周、13周 星期日 11-12节"],
    ["同日另一节课", "13周 星期日 7-8节"]
  ].map(([courseName, time]) => ({ courseName, ...window.CourseScheduler.parseSchedule(time)[0] }));
  const summary = root.querySelector(".summary");
  const coverage = () => [...root.querySelectorAll(".weekday .coverage")].map(node => node.textContent);
  const card = name => [...root.querySelectorAll(".course")].find(node => node.querySelector("strong").textContent === name);
  assert.equal((await send("SHOW_CALENDAR", { courses, dayMode: "weighted", termWeeks: 17 })).ok, true);
  assert.equal(summary.querySelector("strong").textContent, "周均 3.65 天");
  assert.match(summary.textContent, /常规日 3 天/);
  assert.match(summary.textContent, /最忙 5 天/);
  assert.deepEqual(coverage(), ["9/17 周", "2/17 周"]);
  assert.equal(card("形势与政策").querySelector(".cadence").textContent, "后半学期");
  assert.equal(card("形势与政策").querySelector(".weeks").textContent, "9-17周");
  assert.equal(card("大学生心理健康").querySelector(".cadence").textContent, "仅 2 周");
  assert.equal(card("大学生心理健康").querySelector(".weeks").textContent, "8周、13周");
  assert.equal(card("甲").querySelector(".cadence"), null);

  const select = root.querySelector("select");
  for (const [week, days] of [[7, 3], [8, 4], [9, 4], [13, 5]]) {
    select.value = String(week);
    select.dispatchEvent(new window.Event("change"));
    assert.ok(summary.textContent.endsWith(days + " 天有课"));
    assert.deepEqual(coverage(), []);
    assert.equal(Boolean(card("形势与政策")), week >= 9);
    assert.equal(Boolean(card("大学生心理健康")), week === 8 || week === 13);
  }
  assert.equal((await send("UPDATE_CALENDAR", { courses, dayMode: "regular", termWeeks: 17 })).updated, true);
  assert.equal(select.value, "13");
  select.value = "0";
  select.dispatchEvent(new window.Event("change"));
  assert.equal(summary.querySelector("strong").textContent, "常规日 3 天");
  assert.deepEqual(coverage(), ["9/17 周", "2/17 周"]);
});

test("calendar merges complementary weeks on one weekday and honors the supplied term length", async t => {
  const { send, root, courses } = await calendar(t);
  assert.deepEqual([...root.querySelectorAll(".coverage")], []);
  assert.equal(root.querySelector(".summary").textContent, "2 门课 · 1 天有课");
  await send("UPDATE_CALENDAR", { courses, termWeeks: 18 });
  assert.equal(root.querySelector(".coverage").textContent, "17/18 周");
  assert.equal(root.querySelector(".summary strong").textContent, "最忙 1 天");
  assert.match(root.querySelector(".summary").textContent, /周均 0.94 天/);
});

function publicList(t, startPage = 1) {
  const page = scraper(t, `
    <section class="public-list"><div class="cv-body"><div class="cv-row">
      <span class="cv-number-col"></span>
      <span class="cv-title-col">课程与教学论 [冲突]</span>
      <span class="cv-time-col">星期一 1-2节
        星期三 5-6节</span>
      <span class="cv-credit-col">2.5</span>
      <span class="cv-teacher-col">王老师</span>
    </div></div></section>
    <nav><a id="publicUp">上一页</a> <span></span> <a id="publicDown">下一页</a></nav>`);
  const { document } = page;
  const clicks = [];
  function update(number) {
    document.querySelector("nav span").textContent = "共2页数据，当前第" + number + "页。";
    document.querySelector(".cv-number-col").textContent = "1234567890[0" + number + "]";
  }
  update(startPage);
  document.getElementById("publicDown").onclick = () => { clicks.push("next"); update(2); };
  document.getElementById("publicUp").onclick = () => { clicks.push("back"); update(1); };
  return { ...page, clicks };
}

test("direct public courses survive popup close, preserve weekday labels and omit login URLs", async (t) => {
  const { send, saved } = publicList(t);
  const { result } = await send("SCAN_COURSE_GROUPS");
  assert.equal(result.directPublic, true);
  assert.equal(result.courses[0].courseName, "课程与教学论");
  assert.equal(result.courses[0].time, "星期一 1-2节；星期三 5-6节");
  assert.equal(saved["courseScraper:last:bkxk.szu.edu.cn"], result);
  assert.doesNotMatch(JSON.stringify(saved), /fake-token|secret/);
});

test("page limit is checked before clicking next", async (t) => {
  const { send, clicks, saved } = publicList(t);
  const data = await send("SCAN_COURSE_GROUPS_ALL_PAGES", { maxPages: 1 });
  assert.equal(data.pages, 1);
  assert.equal(data.partial, true);
  assert.equal(data.result.partial, true);
  assert.equal(saved[scanState].partial, true);
  assert.match(data.message, /上限/);
  assert.deepEqual(clicks, []);
});

test("a full scan requested from page two starts with the classes on page one", async (t) => {
  const { send, clicks } = publicList(t, 2);
  const { result, pages } = await send("SCAN_COURSE_GROUPS_ALL_PAGES");
  assert.equal(pages, 2);
  assert.deepEqual(Array.from(result.courses, (course) => course.classNumber), ["01", "02"]);
  assert.deepEqual(clicks, ["back", "next", "back"]);
});

test("if the page cannot be rewound the previous scan is preserved", async (t) => {
  const { send, document, saved } = publicList(t, 2);
  const { result } = await send("SCAN_COURSE_GROUPS");
  document.getElementById("publicUp").onclick = () => {};
  const scan = await send("SCAN_COURSE_GROUPS_ALL_PAGES");
  assert.equal(scan.ok, false);
  assert.match(scan.error, /未能返回第一页/);
  assert.equal(saved["courseScraper:lastResult"], result);
});

test("a stalled next page cannot replace cached results with a partial scan", async (t) => {
  const { send, document, saved } = publicList(t);
  const { result } = await send("SCAN_COURSE_GROUPS_ALL_PAGES");
  document.getElementById("publicDown").onclick = () => {};
  const failed = await send("SCAN_COURSE_GROUPS_ALL_PAGES");
  assert.equal(failed.ok, false);
  assert.match(failed.error, /第 2 页未加载/);
  assert.equal(saved["courseScraper:lastResult"], result);
  assert.equal(result.courses.length, 2);
});

test("distinct section numbers survive pagination, with a single scan at a time", async (t) => {
  const { send, clicks, saved } = publicList(t);
  const pending = send("SCAN_COURSE_GROUPS_ALL_PAGES", { maxPages: 8 });
  assert.equal((await send("SCAN_COURSE_GROUPS_ALL_PAGES")).ok, false);
  const data = await pending;
  assert.equal(data.result.count, 2);
  assert.equal(data.result.courses[1].classNumber, "02");
  assert.equal(data.result.courses[1].courseNumber, "1234567890");
  assert.deepEqual(clicks, ["next", "back"]);
  assert.equal(saved["courseScraper:lastResult"], data.result);
});

function courseList(t, action = "showClasses()") {
  const page = scraper(t, `
    <div class="cv-body" id="recommendBody"><div class="cv-row">
      <div class="cv-num">1000000003 <span class="cv-detail">课程详情</span></div>
      <div>87654321</div>
      <div class="cv-course">课程与教学论</div>
      <div class="cv-class" onclick="${action}">2</div>
      <div class="cv-credit-col">3</div>
      <section hidden></section>
    </div></div>`);
  const { document } = page;
  const clicks = [];
  const panel = document.querySelector("section");
  panel.innerHTML = ["01", "02"].map((number) => `
    <div class="cv-course-card"><div class="cv-info">
      <h5><span class="cv-info-title">[${number}]周老师</span></h5>
      <div title="时间">· 1-17周 星期二 1-2节 教室甲
        · 2-16周(双) 星期四 3-4节 教室乙</div>
      <div class="cv-caption-text">选课说明：第5周</div>
    </div></div>`).join("");
  document.querySelector(".cv-class").addEventListener("click", () => {
    clicks.push("click");
    panel.hidden = !panel.hidden;
  });
  document.querySelector(".cv-detail").addEventListener("click", () => clicks.push("detail"));
  return { ...page, clicks };
}

test("group selection reads only its own cards, retaining numbers and alternating weeks", async (t) => {
  const { send, clicks, saved } = courseList(t, "showClasses()");
  const { groups } = await send("SCAN_COURSE_GROUPS");
  assert.equal(groups[0].key, "1000000003|课程与教学论");
  assert.equal((await send("EXPAND_SELECTED_COURSES", { selectedGroupKeys: [groups[0].key] })).accepted, true);
  await new Promise(setImmediate);
  assert.deepEqual(clicks, ["click"]);
  const { courses } = saved["courseScraper:lastResult"];
  assert.equal(courses.length, 2);
  assert.equal(courses[0].courseNumber, "1000000003");
  assert.equal(courses[0].courseTotalNumber, "87654321");
  assert.equal(courses[0].classNumber, "01");
  assert.equal(courses[0].teacher, "周老师");
  assert.equal(courses[0].weeks, "1-17周、2-16周(双)");
  assert.equal(courses[0].time, "1-17周 星期二 1-2节 教室甲；2-16周(双) 星期四 3-4节 教室乙");
  assert.doesNotMatch(courses[0].rawText, /\[02\]/);
});

test("group scan can be recovered after closing the popup without retaining the URL", async (t) => {
  const { send, saved, clicks } = courseList(t);
  const data = await send("SCAN_COURSE_GROUPS_ALL_PAGES", { maxPages: 1 });
  assert.equal(saved["courseScraper:scanned:bkxk.szu.edu.cn"], data.groups);
  assert.doesNotMatch(JSON.stringify(saved), /fake-token|secret/);
  assert.deepEqual(clicks, []);
});

function pagedCourseList(t, startPage) {
  const list = courseList(t);
  const { document, clicks } = list;
  const pager = document.createElement("nav");
  pager.innerHTML = '<a id="recommendUp">上一页</a><span></span><a id="recommendDown">下一页</a>';
  document.body.append(pager);
  const render = (page) => {
    document.querySelector(".cv-row").setAttribute("coursenumber", "100000000" + page);
    document.querySelector("section").hidden = true;
    pager.querySelector("span").textContent = "共2页数据，当前第" + page + "页。";
  };
  render(startPage);
  document.getElementById("recommendDown").onclick = () => { clicks.push("next"); render(2); };
  document.getElementById("recommendUp").onclick = () => { clicks.push("back"); render(1); };
  return list;
}

test("only expands a selected group on the second page and returns to page one", async (t) => {
  const { send, saved, clicks } = pagedCourseList(t, 1);
  await send("EXPAND_SELECTED_COURSES_ALL_PAGES", { selectedGroupKeys: ["1000000002|课程与教学论"] });
  await new Promise(setImmediate);
  const result = saved["courseScraper:lastResult"];
  assert.equal(result.count, 2);
  assert.equal(result.pageCount, 2);
  assert.ok(result.courses.every(({ courseNumber }) => courseNumber === "1000000002"));
  assert.deepEqual(clicks, ["next", "click", "back"]);
});

test("explicitly filling a gap keeps other cached courses, even after a one-page automatic scan", async (t) => {
  const { send, saved, clicks } = pagedCourseList(t, 1);
  const key = "courseScraper:last:bkxk.szu.edu.cn";
  saved[key] = { courses: [{ courseNumber: "9999999999", courseName: "数学", time: "星期一 1-2节" }] };
  await send("EXPAND_SELECTED_COURSES_ALL_PAGES", {
    selectedGroupKeys: ["1000000002|课程与教学论"], appendMissing: true
  });
  await new Promise(setImmediate);
  assert.equal(saved[key].count, 3);
  assert.equal(saved[key].courses[0].courseName, "数学");
  assert.deepEqual(clicks, ["next", "click", "back"]);
});

test("an old enabled preference, extension injection and opening the popup never initiate a scan", async (t) => {
  const { send, saved, clicks, autoScan } = courseList(t);
  saved["courseScraper:autoHosts:v2"] = { "bkxk.szu.edu.cn": true };
  assert.equal(autoScan, undefined);
  assert.equal((await send("GET_SCAN_STATE")).active, false);
  assert.equal((await send("AUTO_STATE_CHANGED", { enabled: true })).enabled, false);
  const response = await send("SHOW_CALENDAR", { courses: [{ courseName: "数学", day: 1, start: 1, end: 2 }] });
  assert.equal(response.ok, true);
  await new Promise(setImmediate);
  assert.deepEqual(clicks, []);
  assert.equal(saved[scanState], undefined);
  assert.equal(saved["courseScraper:lastResult"], undefined);
});

test("a full expansion from page two includes selected groups on page one", async (t) => {
  const { send, saved, clicks } = pagedCourseList(t, 2);
  await send("EXPAND_SELECTED_COURSES_ALL_PAGES", { selectedGroupKeys: ["1000000001|课程与教学论"] });
  await new Promise(setImmediate);
  const result = saved["courseScraper:lastResult"];
  assert.equal(result.count, 2);
  assert.ok(result.courses.every(({ courseNumber }) => courseNumber === "1000000001"));
  assert.deepEqual(clicks, ["back", "click", "next", "back"]);
});

test("a disabled back button on page two stops expansion without replacing class data", async (t) => {
  const { send, saved, clicks, document, messages } = pagedCourseList(t, 2);
  const previous = { courses: [{ courseName: "数学" }] };
  saved["courseScraper:lastResult"] = previous;
  document.getElementById("recommendUp").setAttribute("aria-disabled", "true");
  await send("EXPAND_SELECTED_COURSES_ALL_PAGES", { selectedGroupKeys: ["1000000002|课程与教学论"] });
  await new Promise(setImmediate);
  assert.equal(messages.at(-1).type, "SCRAPE_ERROR");
  assert.match(messages.at(-1).error, /未能返回第一页/);
  assert.equal(saved["courseScraper:lastResult"], previous);
  assert.deepEqual(clicks, []);
});

test("rescanning replaces a changed section and does not merge another host's cache", async (t) => {
  const { send, saved } = courseList(t);
  const key = "courseScraper:last:bkxk.szu.edu.cn";
  const stale = { courseName: "课程与教学论", courseNumber: "1000000003", time: "星期四 1-2节" };
  const kept = { courseName: "数学", courseNumber: "9900000000" };
  saved[key] = { accumulatedSelection: true, courses: [stale, { ...stale, courseNumber: "" }, kept] };
  const payload = { selectedGroupKeys: ["1000000003|课程与教学论"] };
  await send("EXPAND_SELECTED_COURSES", payload);
  await new Promise(setImmediate);
  assert.equal(saved[key].count, 3);
  assert.equal(saved[key].courses[0].courseName, "数学");
  delete saved[key];
  saved["courseScraper:lastResult"].url = "https://bkxk.webvpn.szu.edu.cn";
  await send("EXPAND_SELECTED_COURSES", payload);
  await new Promise(setImmediate);
  assert.equal(saved[key].count, 2);
});

test("failed storage writes report an error instead of a successful scan", async (t) => {
  const { send, window } = publicList(t);
  window.chrome.storage.local.set = (_, done) => {
    window.chrome.runtime.lastError = { message: "quota exceeded" };
    done();
  };
  const response = await send("SCAN_COURSE_GROUPS");
  assert.equal(response.ok, false);
  assert.match(response.error, /无法保存/);
});

test("invalid filters and expired sessions stop without clicking or losing prior data", async (t) => {
  const { send, clicks, saved, document } = publicList(t);
  const previous = await send("SCAN_COURSE_GROUPS");
  const invalid = await send("SCAN_COURSE_GROUPS_ALL_PAGES", { courseRegex: "[" });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /正则/);
  const password = document.createElement("input");
  password.type = "password";
  document.body.append(password);
  const expired = await send("SCAN_COURSE_GROUPS_ALL_PAGES");
  assert.equal(expired.ok, false);
  assert.match(expired.error, /登录/);
  assert.equal(saved["courseScraper:lastResult"], previous.result);
  assert.deepEqual(clicks, []);
});

test("enrollment actions are never clicked even if styled as a course count", async (t) => {
  const { send, clicks, saved, messages } = courseList(t, "selectCourse()");
  const { groups } = await send("SCAN_COURSE_GROUPS");
  await send("EXPAND_SELECTED_COURSES", { selectedGroupKeys: [groups[0].key] });
  await new Promise(setImmediate);
  assert.equal(messages.at(-1).type, "SCRAPE_ERROR");
  assert.deepEqual(clicks, []);
  assert.deepEqual(saved, {});
});

const hostResult = "courseScraper:last:bkxk.szu.edu.cn";
const scanState = "courseScraper:scanState:bkxk.szu.edu.cn";
const checkpoint = "courseScraper:scanCheckpoint:bkxk.szu.edu.cn";
const allPages = "SCAN_COURSE_GROUPS_ALL_PAGES";
const lastResult = "courseScraper:lastResult";
const fillGaps = "EXPAND_MISSING_COURSES_ALL_PAGES";
const gapPayload = { selectedGroupKeys: ["1000000002|课程与教学论"] };

function sectionIds(result) {
  return Array.from(result.courses, c => c.courseNumber + "/" + c.classNumber).sort();
}

for (const source of ["public electives", "a single-page scan", "a previous cross-page scan"]) {
  test("gap fill preserves matching class numbers and names from " + source, async (t) => {
    const prior = source === "public electives" ? publicList(t) : courseList(t);
    if (source === "public electives") {
      await prior.send("SCAN_COURSE_GROUPS_ALL_PAGES");
      assert.equal(prior.saved[hostResult].directPublic, true);
    } else if (source === "a single-page scan") {
      await prior.send("EXPAND_SELECTED_COURSES", { selectedGroupKeys: ["1000000003|课程与教学论"] });
    } else {
      await prior.send("EXPAND_SELECTED_COURSES_ALL_PAGES", { selectedGroupKeys: ["1000000003|课程与教学论"] });
    }
    await new Promise(setImmediate);
    const existing = structuredClone(prior.saved[hostResult]);
    assert.equal(existing.courses.length, 2);

    const { send, clicks, saved, messages } = pagedCourseList(t, 1);
    saved[hostResult] = saved[lastResult] = existing;
    const expected = [...sectionIds(existing), "1000000002/01", "1000000002/02"].sort();
    const response = await send(fillGaps, gapPayload);
    assert.equal(response.accepted, true, response.error);
    await new Promise(setImmediate);
    assert.deepEqual(clicks, ["next", "click", "back"]);
    const notice = messages.find(message => message.type === "SCRAPE_RESULT");
    assert.ok(notice, JSON.stringify(messages.at(-1)));
    for (const result of [saved[hostResult], saved[lastResult], notice.result]) {
      assert.equal(result.count, 4);
      assert.deepEqual(sectionIds(result), expected);
      for (const original of existing.courses) {
        const kept = result.courses.find(c => c.courseNumber === original.courseNumber && c.classNumber === original.classNumber);
        assert.equal(kept.time, original.time);
        assert.equal(kept.teacher, original.teacher);
      }
    }
    assert.doesNotMatch(JSON.stringify(saved), /fake-token|secret/);
  });
}

test("a failed gap scan never replaces the cached courses or sends a successful result", async (t) => {
  const { send, saved, messages, document } = pagedCourseList(t, 1);
  const original = { count: 1, courses: [{ courseName: "数学", courseNumber: "9900000000", classNumber: "01" }] };
  saved[hostResult] = saved[lastResult] = structuredClone(original);
  document.getElementById("recommendDown").onclick = () => {};
  const response = await send(fillGaps, { selectedGroupKeys: ["1000000001|课程与教学论", ...gapPayload.selectedGroupKeys] });
  assert.equal(response.accepted, true, response.error);
  await new Promise(setImmediate);
  assert.ok(messages.some(message => message.type === "SCRAPE_ERROR"));
  assert.ok(!messages.some(message => message.type === "SCRAPE_RESULT"));
  assert.deepEqual(saved[hostResult], original);
  assert.deepEqual(saved[lastResult], original);
});

test("a manual full read merges unrelated courses already collected across pages", async (t) => {
  const initial = pagedCourseList(t, 1);
  await initial.send("EXPAND_SELECTED_COURSES_ALL_PAGES", {
    selectedGroupKeys: ["1000000001|课程与教学论", ...gapPayload.selectedGroupKeys]
  });
  await new Promise(setImmediate);
  const previous = initial.saved[hostResult];
  assert.equal(previous.count, 4);
  const { send, saved } = courseList(t);
  saved[hostResult] = saved[lastResult] = structuredClone(previous);
  const response = await send(allPages, { readAllDetails: true });
  assert.equal(response.ok, true, response.error);
  for (const result of [saved[hostResult], saved[lastResult], response.result]) {
    assert.equal(result.count, 6);
    const kept = sectionIds(result);
    for (const id of sectionIds(previous)) assert.ok(kept.includes(id), "missing cached class " + id);
  }
});

async function assertGapUnion(t, baseCourses, cachedCourses, expected) {
  const { send, saved, messages } = pagedCourseList(t, 1);
  saved[hostResult] = saved[lastResult] = {
    url: "https://bkxk.szu.edu.cn", count: cachedCourses.length, courses: cachedCourses
  };
  const response = await send(fillGaps, { ...gapPayload, baseCourses });
  assert.equal(response.accepted, true, response.error);
  await new Promise(setImmediate);
  const notices = messages.filter(message => message.type === "SCRAPE_RESULT");
  assert.equal(notices.length, 1, JSON.stringify(messages.at(-1)));
  for (const result of [saved[hostResult], saved[lastResult], notices[0].result]) {
    assert.equal(result.count, expected.length);
    assert.deepEqual(sectionIds(result), expected);
    assert.deepEqual(result.courses, saved[hostResult].courses);
  }
}

test("gap fill keeps all 37 classes from the click alongside a cache-only class and two new classes", async (t) => {
  const baseCourses = Array.from({ length: 37 }, (_, i) => ({
    courseName: "示例课程", courseNumber: "2222222222", classNumber: String(i + 1).padStart(2, "0"),
    teacher: "陈老师", time: "1-17周 星期三 7-8节", credits: "3"
  }));
  const extra = { courseName: "数学", courseNumber: "9900000000", classNumber: "01", time: "星期二 3-4节" };
  const expected = [...sectionIds({ courses: baseCourses }), "9900000000/01", "1000000002/01", "1000000002/02"].sort();
  await assertGapUnion(t, baseCourses, [extra], expected);
});

test("gap fill preserves distinct sections of one group and deduplicates identical rows across all sources", async (t) => {
  const prior = pagedCourseList(t, 1);
  await prior.send("EXPAND_SELECTED_COURSES_ALL_PAGES", gapPayload);
  await new Promise(setImmediate);
  const first = structuredClone(prior.saved[hostResult].courses.find(c => c.classNumber === "01"));
  assert.ok(first);
  const baseCourses = [first, { ...first }, { ...first, classNumber: "03" }];
  const cachedCourses = [{ ...first }, { ...first, classNumber: "04" }];
  await assertGapUnion(t, baseCourses, cachedCourses, [
    "1000000002/01", "1000000002/02", "1000000002/03", "1000000002/04"
  ]);
});

test("full read includes every class from page one to the end and persists results when the popup closes", async t => {
  const { send, saved, clicks, document } = pagedCourseList(t, 2);
  document.getElementById("recommendDown").id = "programDown";
  document.getElementById("recommendUp").id = "programUp";
  const running = send(allPages, { readAllDetails: true });
  const state = await send("GET_SCAN_STATE");
  assert.equal(state.active, true);
  assert.equal(state.mode, "all");
  const response = await running;
  assert.equal(response.ok, true, response.error);
  assert.equal(response.partial, false);
  assert.equal(response.pages, 2);
  assert.deepEqual(clicks, ["back", "click", "next", "click", "back"]);
  assert.deepEqual(sectionIds(saved[hostResult]), ["1000000001/01", "1000000001/02", "1000000002/01", "1000000002/02"]);
  assert.equal(saved["courseScraper:scanned:bkxk.szu.edu.cn"].length, 2);
  assert.equal(saved[scanState].status, "done");
  assert.equal(saved[scanState].pages, 2);
  assert.equal(saved[checkpoint], null);
  assert.equal((await send("GET_SCAN_STATE")).active, false);
  assert.doesNotMatch(JSON.stringify(saved), /fake-token|secret/);
});

test("a missing next page on a known multi-page list is a recoverable failure, not the end", async t => {
  const { send, saved, document, clicks } = pagedCourseList(t, 1);
  const previous = { courses: [{ courseName: "数学", courseNumber: "2222222222" }] };
  saved[hostResult] = previous;
  const next = document.getElementById("recommendDown");
  next.hidden = true;
  const failed = await send(allPages, { readAllDetails: true });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /第 2 页未加载/);
  assert.equal(saved[scanState].status, "incomplete");
  assert.equal(saved[hostResult], previous);
  assert.equal(saved[checkpoint].entries[0].classes.length, 2);
  assert.doesNotMatch(JSON.stringify(saved), /fake-token|secret/);
  next.hidden = false;
  document.querySelector("section").hidden = true;
  const retried = await send(allPages, { readAllDetails: true });
  assert.equal(retried.ok, true, retried.error);
  assert.equal(retried.result.count, 5);
  assert.equal(saved[checkpoint], null);
  assert.deepEqual(clicks, ["click", "next", "click", "back"]);
});

test("pause keeps the old library and does not automatically resume on popup reopen", async t => {
  const { send, saved, document, clicks, window } = pagedCourseList(t, 1);
  const original = window.chrome.runtime.sendMessage;
  let pause;
  window.chrome.runtime.sendMessage = (message, done) => {
    original(message, done);
    if (!pause && /准备翻页/.test(message.text)) pause = send("PAUSE_SCAN");
  };
  const response = await send(allPages, { readAllDetails: true });
  assert.equal(response.ok, false);
  assert.match(response.error, /暂停/);
  assert.equal((await pause).paused, true);
  assert.equal(saved[scanState].status, "incomplete");
  assert.equal(saved[scanState].pages, 1);
  assert.equal(saved[hostResult], undefined);
  assert.equal((await send("GET_SCAN_STATE")).active, false);
  assert.deepEqual(clicks, ["click"]);
  document.querySelector("section").hidden = true;
  const resumed = await send(allPages, { readAllDetails: true });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.result.count, 4);
  assert.deepEqual(clicks, ["click", "next", "click", "back"]);
});

test("a different active section cannot borrow the previous section's interrupted classes", async t => {
  const { send, saved, document, clicks } = pagedCourseList(t, 1);
  const next = document.getElementById("recommendDown");
  next.setAttribute("aria-disabled", "true");
  assert.equal((await send(allPages, { readAllDetails: true })).ok, false);
  document.querySelector("section").hidden = true;
  next.removeAttribute("aria-disabled");
  next.id = "programDown";
  document.getElementById("recommendUp").id = "programUp";
  document.querySelectorAll(".cv-info-title").forEach(node => { node.textContent = node.textContent.replace("周老师", "张老师"); });
  const result = await send(allPages, { readAllDetails: true });
  assert.equal(result.ok, true, result.error);
  assert.equal(saved[hostResult].courses.every(course => course.teacher === "张老师"), true);
  assert.deepEqual(clicks, ["click", "click", "next", "click", "back"]);
});

test("a partial teaching-class response is never published as a complete course", async t => {
  const { send, saved, document } = courseList(t);
  const prior = { courses: [{ courseName: "数学" }] };
  saved[hostResult] = prior;
  document.querySelector(".cv-course-card").hidden = true;
  const failed = await send(allPages, { readAllDetails: true });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /未读全/);
  assert.equal(saved[hostResult], prior);
  assert.equal(saved[scanState].status, "incomplete");
  document.querySelector(".cv-course-card").hidden = false;
  const retry = await send(allPages, { readAllDetails: true });
  assert.equal(retry.ok, true, retry.error);
  assert.equal(retry.result.count, 3);
});

test("a slow response after the pager updates is allowed to finish", async t => {
  const { send, document } = publicList(t);
  const next = document.getElementById("publicDown");
  const show = next.onclick;
  next.onclick = () => {
    document.querySelector("nav span").textContent = "共2页数据，当前第2页。";
    let ticks = 0;
    function delay() { if (++ticks < 90) queueMicrotask(delay); else show(); }
    delay();
  };
  const response = await send(allPages, { readAllDetails: true });
  assert.equal(response.ok, true, response.error);
  assert.equal(response.result.count, 2);
  assert.equal(response.returnedToFirstPage, true);
});

test("the natural end of a long list is not truncated at 50 pages", async t => {
  const { send, document } = publicList(t);
  let current = 1;
  function render(page) {
    current = page;
    document.querySelector("nav span").textContent = "共52页数据，当前第" + page + "页。";
    document.querySelector(".cv-number-col").textContent = "1234567890[" + String(page).padStart(2, "0") + "]";
  }
  document.getElementById("publicDown").onclick = () => render(current + 1);
  document.getElementById("publicUp").onclick = () => render(current - 1);
  render(1);
  const response = await send(allPages, { readAllDetails: true });
  assert.equal(response.ok, true, response.error);
  assert.equal(response.pages, 52);
  assert.equal(response.result.count, 52);
  assert.equal(response.partial, false);
  assert.equal(current, 1);
});

test("a manual request made while the list and seven advertised cards are still rendering waits for both", async t => {
  const { send, document, clicks } = courseList(t);
  const list = document.getElementById("recommendBody");
  const panel = document.querySelector("section");
  const template = panel.querySelector(".cv-course-card");
  document.querySelector(".cv-class").textContent = "7";
  const appendLater = (after, callback) => {
    function delay() { if (--after > 0) queueMicrotask(delay); else callback(); }
    delay();
  };
  document.querySelector(".cv-class").addEventListener("click", () => {
    if (panel.hidden) return;
    appendLater(20, () => {
      for (let number = 3; number <= 7; number++) {
        const card = template.cloneNode(true);
        card.querySelector(".cv-info-title").textContent = "[0" + number + "]李老师";
        panel.append(card);
      }
    });
  });
  list.hidden = true;
  const pending = send(allPages, { readAllDetails: true });
  appendLater(24, () => { list.hidden = false; });
  const response = await pending;
  assert.equal(response.ok, true, response.error);
  assert.equal(response.result.count, 7);
  assert.deepEqual(clicks, ["click", "click"]);
});

test("a list with zero available sections cannot claim to have read all teaching classes", async t => {
  const { send, saved, document, clicks } = courseList(t);
  document.querySelector(".cv-class").textContent = "0";
  const response = await send(allPages, { readAllDetails: true });
  assert.equal(response.ok, false);
  assert.match(response.error, /未读到教学班/);
  assert.equal(saved[scanState].status, "incomplete");
  assert.equal(saved[hostResult], undefined);
  assert.deepEqual(clicks, []);
});

test("a superseded scan cannot overwrite another tab's progress or class library", async t => {
  const { send, saved, clicks, window } = pagedCourseList(t, 1);
  const original = window.chrome.runtime.sendMessage;
  const newer = { owner: "different-tab", status: "running" };
  window.chrome.runtime.sendMessage = (message, done) => {
    original(message, done);
    if (/准备翻页/.test(message.text)) saved[scanState] = newer;
  };
  const response = await send(allPages, { readAllDetails: true });
  assert.equal(response.ok, false);
  assert.match(response.error, /另一选课页/);
  assert.equal(saved[scanState], newer);
  assert.equal(saved[hostResult], undefined);
  assert.deepEqual(clicks, ["click"]);
});
