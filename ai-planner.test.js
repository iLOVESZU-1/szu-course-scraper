const test = require("node:test");
const assert = require("node:assert/strict");
const { request, parse, describe, compile } = require("./ai-planner.js");
const { generateLayouts } = require("./scheduler.js");

const classes = [
  { courseName: "程序设计", teacher: "甲", classNumber: "01", time: "周二 1-2节", credits: 3 },
  { courseName: "程序设计", teacher: "乙、丙", classNumber: "02", time: "周二 3-4节", credits: 3 },
  { courseName: "程序设计", teacher: "乙", classNumber: "03", time: "周二 5-6节", credits: 3 },
  { courseName: "人工智能", teacher: "丁", time: "周三 3-4节", credits: 2 },
  { courseName: "计算机网络", teacher: "戊", time: "周四 5-6节", credits: 2 },
  { courseName: "实训", time: "周二 5-6节", credits: 1.5 },
  { courseName: "选修", time: "周二 11-12节", credits: 1.5 }
];

test("AI prompt only includes the user's text unless the name and teacher catalog is explicitly shared", () => {
  const item = { ...classes[0], url: "sensitive-url", rawText: "private page data", courseNumber: "123456" };
  const input = [item, item, classes[2]];
  const text = "  周二有课  ";
  const minimal = request(text, input);
  assert.deepEqual(JSON.parse(minimal.user), { request: "周二有课" });
  const shared = request(text, input, true);
  assert.equal(shared.system, minimal.system);
  assert.deepEqual(JSON.parse(shared.user), { request: "周二有课", catalog: [["程序设计", "甲", "乙"]] });
  for (const invalid of [" ", "课".repeat(2401)]) assert.throws(() => request(invalid, input));
  assert.throws(() => request(text, [{ courseName: "课".repeat(18000) }], true), /目录/);
});

test("model reply retains unsupported requests separately and describes only validated rules", () => {
  const reply = {
    requiredDays: [2, 2], freeSlots: ["7:15", "1:1-2", "1:2-3"], maxEarlyDays: 0,
    strategy: "long-break", dayMode: "regular", unsupported: ["教室靠近食堂"], submit: true
  };
  const { rules, unsupported } = parse("```json\n" + JSON.stringify(reply) + "\n```");
  assert.deepEqual(unsupported, ["教室靠近食堂", "未知条件 submit"]);
  assert.deepEqual(rules.requiredDays, [2]);
  assert.deepEqual(new Set(rules.freeSlots), new Set(["7:15", "1:1", "1:2", "1:3"]));
  assert.equal(Object.hasOwn(rules, "submit"), false);
  const labels = Object.fromEntries(describe(rules).map(({ key, text }) => [key, text]));
  assert.match(labels.freeSlots, /周一 1–3 节、周日 15 节/);
  assert.match(labels.requiredDays, /周二/);
  assert.match(labels.maxEarlyDays, /0 天/);
  assert.match(labels.strategy, /优先连休/);
  assert.match(labels.dayMode, /只算常规日/);
});

test("invalid model values cannot sneak through alongside a valid condition", () => {
  for (const invalid of ["{}", "[]", "null", '{"maxDays":3']) assert.throws(() => parse(invalid));
  for (const bad of [
    { maxCourses: 1.5 }, { maxCredits: "20" }, { strategy: "constructor" }, { requiredDays: [0] },
    { freeSlots: ["1:3-2"] }, { preferSlots: ["7:16"] }, { preferTeachers: [""] },
    { groups: [{ names: ["甲", "甲"], min: 2 }] }, { pins: [{ course: "程序设计" }] },
    { pins: [{ course: "程序设计", teacher: "甲", action: "submit" }] }
  ]) assert.throws(() => parse(JSON.stringify({ maxDays: 3, ...bad })), JSON.stringify(bad));
});

test("compilation preserves manual restrictions, handles team teaching, and fails on missing or conflicting requirements", () => {
  const base = { requiredCourseNames: ["实训"], minCredits: 4, maxCredits: 7, maxDays: 3, freeDays: [5] };
  const snapshot = structuredClone({ base, classes });
  const { courses, constraints } = compile(classes, base, {
    requiredCourses: ["人工智能"], excludeTeachers: ["丙"], excludeCourses: ["选修"],
    minCredits: 5.5, maxCredits: 8, maxDays: 4, freeDays: [5, 6]
  });
  assert.deepEqual(courses, [classes[0], ...classes.slice(2, 6)]);
  assert.deepEqual(constraints.requiredCourseNames, ["实训", "人工智能"]);
  assert.equal(constraints.minCredits, 5.5);
  assert.equal(constraints.maxCredits, 7);
  assert.equal(constraints.maxDays, 3);
  assert.deepEqual(constraints.freeDays, [5, 6]);
  for (const rules of [
    { excludeCourses: ["实训"] }, { minCredits: 8 }, { preferTeachers: ["不存在的老师"] }, { dayMode: "regular" },
    { pins: [{ course: "程序设计", teacher: "丁" }] }, { requiredCourses: ["没有这门课"] }
  ]) assert.throws(() => compile(classes, base, rules));
  assert.deepEqual({ base, classes }, snapshot);
});

test("a case variant of the same course cannot bypass a class pin or exclusion", () => {
  const one = { ...classes[0], courseName: "WEB" };
  const two = { ...classes[1], courseName: "Web" };
  const input = [one, two, classes[3]];
  const pinned = compile(input, {}, { pins: [{ course: "WEB", classNumber: "02" }] });
  const { plans } = generateLayouts(pinned.courses, "compact", 8, pinned.constraints);
  assert.ok(plans.length);
  for (const plan of plans) assert.equal(plan.courses.find(c => c.courseName.toLowerCase() === "web")?.classNumber, "02");
  assert.deepEqual(compile(input, {}, { excludeCourses: ["web"] }).courses, [classes[3]]);
  assert.throws(() => compile(input, { requiredCourseNames: ["WEB"] }, { excludeCourses: ["web"] }));
});

test("the local scheduler enforces AI pins, quotas, daily caps and required periods before ranking by soft preferences", () => {
  const { rules } = parse(JSON.stringify({
    strategy: "long-break", pins: [{ course: "程序设计", teacher: "乙", classNumber: "2" }],
    groups: [{ names: ["人工智能", "计算机网络"], min: 1, max: 1 }],
    requiredSlots: ["2:3-4"], avoidSlots: ["4:5-6"], maxDaily: 4, maxGap: 0, minBreak: 3,
    maxEveningDays: 0, maxDays: 2, minCredits: 6.5
  }));
  const { courses, constraints } = compile(classes, { requiredCourseNames: ["实训"] }, rules);
  const { plans, reason } = generateLayouts(courses, rules.strategy, 8, constraints);
  assert.equal(plans.length, 2, reason);
  for (const [index, elective] of ["人工智能", "计算机网络"].entries()) {
    const plan = plans[index];
    assert.deepEqual(new Set(plan.courses.map(c => c.courseName)), new Set(["程序设计", "实训", elective]));
    assert.equal(plan.courses.find(c => c.courseName === "程序设计").classNumber, "02");
    assert.equal(plan.metrics.selectedCredits, 6.5);
  }
  assert.ok(plans[0].metrics.flexScore > plans[1].metrics.flexScore);
  const blocked = compile(classes, { freeDays: [2] }, rules);
  assert.deepEqual(generateLayouts(blocked.courses, rules.strategy, 8, blocked.constraints).plans, []);
});
