const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { JSDOM, VirtualConsole } = require("jsdom");
const scheduler = require("./scheduler.js");

function editor(t, course, onSave) {
  const errors = [];
  const virtualConsole = new VirtualConsole().on("jsdomError", (error) => errors.push(error));
  const dom = new JSDOM("<body></body>", { runScripts: "outside-only", virtualConsole });
  const { window } = dom;
  const { document } = window;
  t.after(() => {
    window.close();
    assert.deepEqual(errors, []);
  });
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new window.Event("close"));
  };
  for (const filename of ["scheduler.js", "manual-course.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, filename), "utf8"), dom.getInternalVMContext(), { filename });
  }
  let saved;
  window.ManualCourse.open({ course, onSave: onSave || ((value) => { saved = structuredClone(value); }) });
  const dialog = document.querySelector("#manualCourse");
  const field = (name, row = 0) => dialog.querySelectorAll(`[name="${name}"]`)[row];
  return {
    dialog, field,
    fill(values, row = 0) {
      for (const [name, value] of Object.entries(values)) field(name, row).value = value;
    },
    add() { dialog.querySelector("#manualAddSlot").click(); },
    submit() { dialog.querySelector("#manualSave").click(); return saved; },
    error() { return dialog.querySelector("#manualError").textContent; }
  };
}

test("manual courses preserve class, teacher, decimal credits and alternating sessions through editing", (t) => {
  const form = editor(t);
  form.fill({ courseName: "  课程设计  ", teacher: "张老师", classNumber: "03", credits: "1.5", parity: "单", room: "致理楼L1-306" });
  form.add();
  form.fill({ day: 1, parity: "双", room: "致腾楼322" }, 1);
  const course = form.submit();
  assert.equal(form.dialog.isConnected, false);
  assert.equal(course.courseName, "课程设计");
  assert.equal(course.classNumber, "03");
  assert.equal(course.teacher, "张老师");
  assert.equal(course.credits, "1.5");
  assert.match(course.time, /致理楼L1-306；.*致腾楼322/);
  const sessions = scheduler.parseSchedule(course.time, course.weeks, course.sections);
  assert.deepEqual(sessions.map((session) => session.weekMask), [0x15555, 0xaaaa]);
  const reopened = editor(t, course);
  assert.equal(reopened.field("room", 1).value, "致腾楼322");
  assert.deepEqual(reopened.submit(), course);
});

test("manual course conflict checks include week 30 and Sunday section 15 in generated plans", (t) => {
  const form = editor(t);
  form.fill({ courseName: "实践", credits: "0", from: 30, to: 30, day: 7, start: 15, end: 15 });
  const course = form.submit();
  assert.equal(course.credits, "0");
  const result = scheduler.generatePlans([course, { courseName: "比赛", time: "30周 星期日 15节" },
    { courseName: "讲座", time: "29周 星期日 15节" }]);
  assert.ok(result.plans.some((plan) => plan.courses.length === 2 && plan.courses.some((c) => c.courseName === "实践")));
  assert.ok(result.plans.every((plan) => plan.courses.length < 3));
});

test("invalid values, empty parity and overlapping sections keep the dialog open until corrected", (t) => {
  const form = editor(t);
  const rejects = (values, pattern, index = 0) => {
    form.fill(values, index);
    assert.equal(form.submit(), undefined);
    assert.equal(form.dialog.open, true);
    assert.match(form.error(), pattern);
  };
  rejects({ courseName: "  " }, /名称/);
  rejects({ courseName: "英语" }, /学分/);
  rejects({ credits: "-1" }, /学分/);
  rejects({ credits: "2.5", end: 16 }, /节次/);
  rejects({ start: 3, end: 2 }, /节次/);
  rejects({ start: 1, from: 3, to: 2 }, /教学周/);
  rejects({ from: 0, to: 17 }, /教学周/);
  rejects({ from: 1, to: 31 }, /教学周/);
  rejects({ from: 1, to: 1, parity: "双" }, /没有双周/);
  rejects({ to: 17, room: "图书馆 5-6节" }, /地点/);
  form.fill({ room: "" });
  form.add();
  rejects({ day: 1, start: 2, end: 4 }, /时段 2 与时段 1 重叠/, 1);
  form.dialog.querySelectorAll(".manual-slot button")[1].click();
  assert.equal(form.submit().manualSlots.length, 1);
});

test("failed saves leave input editable, and cancelling never modifies stored data", (t) => {
  let saves = 0;
  const original = { courseName: "<img src=x>", credits: "1", manualSlots: [{ day: 3, room: '"><script>' }] };
  const form = editor(t, original, () => { saves++; return "已存在同名课程。"; });
  assert.equal(form.dialog.querySelector("img,script"), null);
  assert.equal(form.field("room").value, '"><script>');
  form.submit();
  assert.match(form.error(), /同名/);
  form.fill({ courseName: "改变", day: 6 });
  form.dialog.querySelector("#manualCancel").click();
  assert.equal(form.dialog.isConnected, false);
  assert.equal(saves, 1);
  assert.equal(original.courseName, "<img src=x>");
  assert.equal(original.manualSlots[0].day, 3);
});
