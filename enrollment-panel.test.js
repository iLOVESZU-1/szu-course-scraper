const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");

function setup(t, { userClick = false } = {}) {
  const dom = new JSDOM("<body></body>", { runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { window } = dom;
  const { document } = window;
  const attach = window.Element.prototype.attachShadow;
  let root;
  window.Element.prototype.attachShadow = function (options) {
    root = attach.call(this, options);
    return root;
  };
  // jsdom dispatches only untrusted clicks. Tests that need the real user's
  // path substitute this one condition inside a separate test-only VM.
  const source = fs.readFileSync(require.resolve("./enrollment-panel.js"), "utf8");
  vm.runInContext(userClick ? source.replace("!event.isTrusted", "false") : source, dom.getInternalVMContext());
  const calls = [];
  const courses = Array.from({ length: 5 }, (_, index) => ({
    courseName: "实验" + index + " <img>", courseNumber: "1001000" + index,
    classNumber: "0" + index, teacher: "王老师", time: "星期二 3-4节", weeks: "1-17周"
  }));
  const panel = window.EnrollmentPanel.mount({
    courses, label: "布局 2 · 组合 3", onAction: (...args) => calls.push(args)
  });
  const rows = [
    { state: "manual", text: "手动课" }, { state: "missing", text: "未找到" },
    { state: "ready", text: "可选", seats: 1, actionLabel: "选择该班" },
    { state: "full", text: "已满", canWatch: true, seats: 0, actionLabel: "选课" },
    { state: "pending", text: "待确认" }
  ];
  const render = extra => panel.render({ rows, ...extra });
  render();
  const get = selector => root.querySelector(selector);
  const action = (name, index) => get((index == null ? "" : '[data-index="' + index + '"] ') + '[data-action="' + name + '"]');
  return { get, panel, rows, action, calls, render, window, document };
}

test("enrollment panel keeps page markup inert, exposes only applicable controls, and detaches cleanly", t => {
  const { panel, get, action, render, document, calls } = setup(t);
  assert.equal(document.getElementById("szu-enrollment-panel").shadowRoot, null);
  assert.equal(get("img"), null);
  assert.match(get("li").textContent, /<img>/);
  assert.ok(action("locate", 0).hidden && action("locate", 4).hidden);
  assert.equal(action("locate", 1).hidden, false);
  assert.match(get('[data-index="3"]').textContent, /余 0/);
  action("scan").click();
  action("locate", 1).click();
  render({ busy: true });
  assert.ok(action("select", 2).disabled && action("watch", 3).disabled && action("scan").disabled);
  action("select", 2).click();
  assert.deepEqual(calls, [["scan"], ["locate", 1]]);
  assert.equal(panel.connected(), true);
  panel.close();
  assert.equal(panel.connected(), false);
  assert.equal(calls.length, 2);
});

test("synthetic confirmations cannot dispatch enrollment or monitoring actions", t => {
  const { action, calls, get } = setup(t);
  for (const [type, index] of [["select", 2], ["watch", 3]]) {
    action(type, index).click();
    const content = get(".review").textContent;
    for (const part of ["1001000" + index, "[0" + index + "]", "王老师", "星期二 3-4节", "1-17周", "官网按钮"]) {
      assert.ok(content.includes(part), part);
    }
    action("confirm").click();
    action("cancel").click();
  }
  assert.deepEqual(calls, []);
});

test("review stays mounted across updates and invalidates a changed official button", t => {
  const { action, get, rows, render, calls } = setup(t, { userClick: true });
  action("select", 2).click();
  const confirm = action("confirm");
  render({ notice: "核对完毕" });
  assert.equal(action("confirm"), confirm);
  rows[2].actionLabel = "不同的按钮";
  render();
  assert.ok(confirm.disabled);
  assert.match(get(".review").textContent, /重新核对/);
  confirm.click();
  action("cancel").click();
  rows[2].actionLabel = "选课";
  action("select", 2).click();
  action("confirm").click();
  assert.deepEqual(calls, [["select", 2, undefined]]);
});

test("one-class watch defaults to alerts, preserves deliberate opt-in, and remains stoppable while minimized", t => {
  const { panel, action, render, get, calls } = setup(t, { userClick: true });
  action("watch", 3).click();
  assert.equal(get("input").checked, false);
  assert.deepEqual([...get("select").options].map(o => o.value), ["30", "45", "60"]);
  action("confirm").click();
  assert.equal(calls[0][2].auto, false);
  action("watch", 3).click();
  get("select").value = "60";
  get("input").click();
  render({ notice: "数据已更新" });
  assert.ok(get(".notice").hidden);
  assert.match(action("confirm").textContent, /抢课/);
  action("confirm").click();
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1])), ["watch", 3, { interval: 60, auto: true }]);
  render({ busy: true, watch: { index: 3, auto: true, interval: 60, remaining: 7 } });
  assert.ok(action("scan").disabled && action("locate", 1).disabled);
  panel.minimize();
  assert.ok(get("ol").hidden && !action("stop").hidden && !action("stop").disabled);
  assert.match(get("h2").textContent, /抢课监测中 · 剩 7 次/);
  action("stop").click();
  render();
  action("minimize").click();
  action("watch", 3).click();
  assert.equal(get("input").checked, false);
  action("close").click();
  assert.deepEqual(calls.slice(-2), [["stop"], ["close"]]);
});
