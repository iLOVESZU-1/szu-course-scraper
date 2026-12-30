const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { setImmediate: settle } = require("node:timers/promises");
const { JSDOM, VirtualConsole } = require("jsdom");
const { content_scripts, version } = require("./manifest.json");

const host = "bkxk.szu.edu.cn";
const target = {
  courseName: "示例课程", courseNumber: "1111000001", courseTotalNumber: "11110000",
  classNumber: "02", teacher: "示例教师", time: "1-17周 星期二 3-4节",
  weeks: "1-17周", sections: "3-4节", credits: "3", manual: false
};

// The two sections deliberately have identical teachers and times. Use the
// real content scripts and DOM parser; replace only the panel's user actions.
function fixture(t, seats = 2) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", error => errors.push(error));
  const dom = new JSDOM(`
    <div class="cv-body" id="recommendBody"><div class="cv-row cv-expand">
      <div class="cv-num">${target.courseNumber}</div>
      <div class="cv-courseTotalNumber">${target.courseTotalNumber}</div>
      <div class="cv-course">${target.courseName}</div>
      <div class="cv-class" aria-expanded="true">2</div>
      <div class="cv-credit-col">3</div>
      <section>${["01", "02"].map(id => `
        <div class="cv-course-card" id="card${id}">
          <div class="cv-info">
            <h5><span class="cv-info-title">[${id}]${target.teacher}</span></h5>
            <div title="时间">${target.time}</div>
          </div>
          <span class="seats">剩余名额：${id === "02" ? seats : 2}</span>
          <button type="button">选课</button>
        </div>`).join("")}</section>
    </div></div>
    <div role="dialog" hidden><button type="button">确认选课</button></div>
  `, { url: "https://" + host + "/selection", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole });
  const { window } = dom;
  const { document } = window;
  t.after(() => {
    window.close();
    assert.deepEqual(errors, []);
  });
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return this.closest("[hidden]") ? new window.DOMRect() : new window.DOMRect(0, 0, 60, 25);
  };
  const clicks = [];
  const card = document.getElementById("card02");
  const details = document.querySelector("section");
  const trigger = document.querySelector(".cv-class");
  trigger.onclick = () => {
    details.hidden = !details.hidden;
    trigger.setAttribute("aria-expanded", String(!details.hidden));
    trigger.parentElement.classList.toggle("cv-expand", !details.hidden);
  };
  document.addEventListener("click", event => {
    if (event.target.matches("button")) clicks.push(event.target.closest(".cv-course-card")?.id || "dialog");
  }, true);

  let autoScan, listener, panel;
  // Keep the watch clock under test control and complete short DOM waits
  // immediately. No requests or wall-clock delays are needed.
  const timers = new Map();
  window.setTimeout = (fn, ms) => {
    if (fn.name === "checkAutoScrape") autoScan = fn;
    else if (ms >= 30000) timers.set(fn, ms);
    else queueMicrotask(fn);
    return fn;
  };
  window.clearTimeout = fn => timers.delete(fn);
  const saved = { "courseScraper:autoHosts:v2": { [host]: true } };
  window.chrome = {
    runtime: {
      id: "sample-extension", getManifest: () => ({ version }),
      onMessage: { addListener: fn => { listener = fn; } },
      sendMessage: (_, done) => done?.()
    },
    storage: { local: {
      get: (_, done) => done(saved),
      set: (items, done) => { Object.assign(saved, items); done?.(); }
    } }
  };
  for (const file of content_scripts[0].js) {
    vm.runInContext(fs.readFileSync(require.resolve("./" + file), "utf8"), dom.getInternalVMContext(), { filename: file });
    if (file === "enrollment-panel.js") {
      window.EnrollmentPanel = { mount({ onAction }) {
        let connected = true;
        panel = {
          connected: () => connected,
          close() { connected = false; },
          minimize() {},
          render(view) { this.view = view; },
          async act(type, options = {}) { await onAction(type, 0, options); await settle(); }
        };
        return panel;
      } };
    }
  }
  const send = (type, payload = {}) => new Promise((resolve, reject) => {
    const accepted = listener({ source: "course-scraper-popup:" + version, type, payload },
      { id: window.chrome.runtime.id }, resolve);
    if (!accepted) reject(new Error("content script rejected current popup"));
  });
  async function open() {
    const response = await send("SHOW_ENROLLMENT", { courses: [{ ...target }], label: "布局 1 · 组合 1", host });
    assert.equal(response.ok, true, response.error);
    await settle();
    assert.ok(panel?.connected(), "opening should mount a panel");
    assert.deepEqual(clicks, []);
    return panel;
  }
  async function tick() {
    const [fn] = timers.keys();
    assert.equal(timers.get(fn), 30000, "expected a 30 second vacancy check");
    timers.delete(fn);
    await fn();
    await settle();
  }
  return { document, card, clicks, trigger, details, autoScan, send, open, tick, timers };
}

test("reading, opening, cross-checking and locating a plan never make a selection", async t => {
  const page = fixture(t);
  await page.autoScan();
  await settle();
  const panel = await page.open();
  await panel.act("scan");
  await panel.act("locate");
  assert.equal(panel.view.rows[0].state, "ready");
  assert.deepEqual(page.clicks, []);
});

test("locating a class on another page navigates and expands without selecting it", async t => {
  const page = fixture(t);
  const number = page.document.querySelector(".cv-num");
  number.textContent = "2222000002";
  page.trigger.click();
  page.document.body.insertAdjacentHTML("beforeend",
    '<nav><a id="recommendUp">上一页</a><span>共2页数据，当前第1页。</span><a id="recommendDown">下一页</a></nav>');
  page.document.querySelector("#recommendDown").onclick = () => {
    number.textContent = target.courseNumber;
    page.document.querySelector("nav span").textContent = "共2页数据，当前第2页。";
  };
  const panel = await page.open();
  assert.equal(panel.view.rows[0].state, "missing");
  await panel.act("locate");
  assert.equal(panel.view.rows[0].state, "ready", panel.view.notice);
  assert.equal(page.details.hidden, false);
  assert.deepEqual(page.clicks, []);
});

test("an existing choice of another section prevents a second selection and a watch", async t => {
  const page = fixture(t);
  page.document.querySelector("#card01 button").textContent = "退课";
  const panel = await page.open();
  assert.equal(panel.view.rows[0].state, "blocked");
  await panel.act("select");
  await panel.act("watch", { interval: 30, auto: true });
  assert.equal(page.timers.size, 0);
  assert.deepEqual(page.clicks, []);
});

test("an elective row reads the class number from the course code and uses only the displayed vacancy", async t => {
  const page = fixture(t);
  page.document.querySelector(".cv-body").outerHTML = `
    <section class="public-list"><div class="cv-body"><div class="cv-row">
      <span class="cv-number-col">${target.courseNumber}[02]</span>
      <span class="cv-courseTotalNumber">${target.courseTotalNumber}</span>
      <span class="cv-title-col">${target.courseName}</span>
      <span class="cv-time-col">${target.time}</span>
      <span class="cv-credit-col">3</span>
      <span class="cv-teacher-col">${target.teacher}</span>
      <span class="remaining">余量：0</span>
      <button type="button">选课</button>
    </div></div></section>`;
  const panel = await page.open();
  assert.equal(panel.view.rows[0].state, "full");
  await panel.act("watch", { interval: 30, auto: true });
  await page.tick();
  assert.deepEqual(page.clicks, []);
  page.document.querySelector(".remaining").textContent = "余量：1";
  await page.tick();
  assert.equal(page.clicks.length, 1);
  assert.equal(page.timers.size, 0);
});

test("locate can go back to a previous page with the same course code and a different section", async t => {
  const page = fixture(t);
  page.document.querySelector(".cv-body").outerHTML = `
    <section class="public-list"><div class="cv-body"><div class="cv-row">
      <span class="cv-number-col">${target.courseNumber}[03]</span>
      <span class="cv-courseTotalNumber">${target.courseTotalNumber}</span>
      <span class="cv-title-col">${target.courseName}</span>
      <span class="cv-time-col">${target.time}</span>
      <span class="cv-credit-col">3</span>
      <span class="cv-teacher-col">${target.teacher}</span>
      <button type="button">选课</button>
    </div></div></section>
    <nav><a id="publicUp">上一页</a><span>共2页数据，当前第2页。</span><a id="publicDown">下一页</a></nav>`;
  page.document.querySelector("#publicUp").onclick = () => {
    page.document.querySelector(".cv-number-col").textContent = target.courseNumber + "[02]";
    page.document.querySelector("nav span").textContent = "共2页数据，当前第1页。";
  };
  const panel = await page.open();
  await panel.act("locate");
  assert.equal(panel.view.rows[0].state, "ready", panel.view.notice);
  assert.deepEqual(page.clicks, []);
});

test("no enrollment session starts with the wrong host, empty plan or expired login", async t => {
  const page = fixture(t);
  const payload = { host, label: "测试布局", courses: [target] };
  for (const invalid of [{ host: "bkxk.webvpn.szu.edu.cn" }, { courses: [] }]) {
    assert.equal((await page.send("SHOW_ENROLLMENT", { ...payload, ...invalid })).ok, false);
  }
  page.document.body.insertAdjacentHTML("beforeend", '<input type="password">');
  assert.equal((await page.send("SHOW_ENROLLMENT", payload)).ok, false);
  assert.deepEqual(page.clicks, []);
});

test("a confirmed selection clicks only the intended section once and leaves the official confirmation alone", async t => {
  const page = fixture(t);
  const panel = await page.open();
  const dialog = page.document.querySelector('[role="dialog"]');
  page.card.querySelector("button").onclick = () => { dialog.hidden = false; };
  await panel.act("select");
  assert.equal(dialog.hidden, false);
  assert.deepEqual(page.clicks, ["card02"]);
  dialog.hidden = true;
  await panel.act("select");
  assert.deepEqual(page.clicks, ["card02"], "a pending request must not be retried");
});

test("a replaced action button requires a new review, even when its caption is unchanged", async t => {
  const page = fixture(t);
  const panel = await page.open();
  const button = page.card.querySelector("button");
  button.replaceWith(button.cloneNode(true));
  await panel.act("select");
  assert.deepEqual(page.clicks, []);
  await panel.act("locate");
  await panel.act("select");
  assert.deepEqual(page.clicks, ["card02"]);
});

test("selection revalidates the live class after confirmation rather than trusting the old button", async t => {
  const page = fixture(t);
  const panel = await page.open();
  const original = page.card.innerHTML;
  for (const [selector, replacement] of [
    [".cv-info-title", "[02]另一位老师"],
    ["[title]", "1-17周 星期二 5-6节"],
    [".seats", "时间冲突"],
    [".seats", "已选"],
    ["button", "退课"]
  ]) {
    page.card.innerHTML = original;
    await panel.act("locate");
    assert.equal(panel.view.rows[0].state, "ready");
    page.card.querySelector(selector).textContent = replacement;
    await panel.act("select");
    assert.deepEqual(page.clicks, [], replacement);
  }
});

for (const auto of [false, true]) {
  test("a vacancy appearing on refresh " + (auto ? "allows one confirmed attempt" : "only notifies by default"), async t => {
    const page = fixture(t, 0);
    const panel = await page.open();
    assert.equal(panel.view.rows[0].state, "full");
    await panel.act("watch", { interval: 30, auto });
    assert.deepEqual(page.clicks, []);
    page.trigger.addEventListener("click", () => {
      if (!page.details.hidden) page.card.querySelector(".seats").textContent = "剩余名额：2";
    });
    await page.tick();
    assert.deepEqual(page.clicks, auto ? ["card02"] : []);
    assert.equal(page.timers.size, 0);
    assert.ok(!panel.view.watch);
  });
}

test("capacity and application totals do not establish a vacancy for automatic selection", async t => {
  const page = fixture(t, 0);
  const panel = await page.open();
  await panel.act("watch", { interval: 30, auto: true });
  page.trigger.addEventListener("click", () => {
    if (!page.details.hidden) page.card.querySelector(".seats").textContent = "容量：20 志愿人数：10";
  });
  await page.tick();
  assert.deepEqual(page.clicks, []);
  await panel.act("stop");
});

test("a watch expires after ten checks with no vacant seat", async t => {
  const page = fixture(t, 0);
  const panel = await page.open();
  await panel.act("watch", { interval: 30, auto: true });
  for (let i = 0; i < 10; i++) await page.tick();
  assert.equal(page.timers.size, 0);
  assert.ok(!panel.view.watch);
  assert.deepEqual(page.clicks, []);
});

test("switching to the background stops monitoring without restarting on return", async t => {
  const page = fixture(t, 0);
  const panel = await page.open();
  await panel.act("watch", { interval: 30, auto: true });
  assert.equal(page.timers.size, 1);
  for (const hidden of [true, false]) {
    Object.defineProperty(page.document, "hidden", { configurable: true, value: hidden });
    page.document.dispatchEvent(new page.document.defaultView.Event("visibilitychange"));
    assert.equal(page.timers.size, 0);
    assert.ok(!panel.view.watch);
  }
  assert.deepEqual(page.clicks, []);
});

test("an official verification warning cancels the next check even when a vacancy appears", async t => {
  const page = fixture(t, 0);
  const panel = await page.open();
  await panel.act("watch", { interval: 30, auto: true });
  page.document.body.insertAdjacentHTML("beforeend", '<div role="alert">请填写验证码</div>');
  page.card.querySelector(".seats").textContent = "剩余名额：2";
  await page.tick();
  assert.deepEqual(page.clicks, []);
  assert.ok(!panel.view.watch);
  assert.equal(page.timers.size, 0);
});

test("stopping during the refresh prevents even an already queued result from submitting", async t => {
  const page = fixture(t, 0);
  const panel = await page.open();
  await panel.act("watch", { interval: 30, auto: true });
  let stopping;
  page.trigger.addEventListener("click", () => {
    if (page.details.hidden) return;
    page.card.querySelector(".seats").textContent = "剩余名额：2";
    stopping = panel.act("stop");
  });
  await page.tick();
  assert.ok(stopping, "the replacement card should have arrived");
  await stopping;
  assert.deepEqual(page.clicks, []);
  assert.equal(page.timers.size, 0);
});

for (const action of ["stop", "close", "CLOSE_CALENDAR", "UPDATE_CALENDAR"]) {
  test(action + " cancels a watch and makes stale callbacks harmless", async t => {
    const page = fixture(t, 0);
    const panel = await page.open();
    await panel.act("watch", { interval: 30, auto: true });
    const [late] = page.timers.keys();
    assert.equal(typeof late, "function");
    if (action === "stop" || action === "close") await panel.act(action);
    else await page.send(action, { courses: [{ courseName: "替换方案", day: 1, start: 1, end: 2, weekMask: 1 }] });
    assert.equal(page.timers.size, 0);
    page.card.querySelector(".seats").textContent = "剩余名额：2";
    await late();
    await settle();
    assert.deepEqual(page.clicks, []);
    assert.equal(page.timers.size, 0);
    if (action !== "stop") assert.equal(panel.connected(), false);
  });
}
