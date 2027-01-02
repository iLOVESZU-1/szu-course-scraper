const test = require("node:test");
const assert = require("node:assert/strict");
const { generatePlans, generateLayouts } = require("./scheduler.js");

const course = (courseName, time, credits = 1, teacher = "", classNumber = "") =>
  ({ courseName, time, credits, teacher, classNumber });

function requireAll(courses, flex, limits = {}) {
  return generateLayouts(courses, "compact", 8, {
    flex, ...limits, requiredCourseNames: courses.map(c => c.courseName)
  }).plans;
}

test("empty flexible rules preserve the original results and metrics", () => {
  const courses = [course("甲", "周一 1-2节"), course("乙", "周二 3节"), course("乙", "周五 3节")];
  for (const generate of [generatePlans, generateLayouts]) {
    assert.deepEqual(generate(courses, "compact", 8, { flex: {} }).plans, generate(courses).plans);
  }
});

test("invalid flexible rules cannot silently generate a plan without the requested limit", () => {
  for (const flex of [
    "test", [], { maxDaily: 0 }, { maxDaily: 31 }, { maxCourses: -1 }, { minCourses: 3, maxCourses: 2 },
    { maxConsecutive: 1.5 }, { maxGap: -1 }, { minBreak: 8 }, { maxEarlyDays: "1" }, { maxEveningDays: null },
    { preferSlots: ["8:2"] }, { avoidSlots: ["1:0"] }, { preferSlots: ["1:2"], avoidSlots: ["1:2"] },
    { preferCourses: [1] }, { preferTeachers: [" "] }, { groups: true }, { groups: [{ names: [] }] },
    { groups: [{ names: ["Web", "web"], min: 2 }] }, { groups: [{ names: ["甲"], min: 1, max: 0 }] },
    { groups: [{ names: ["甲"], invalid: 2 }] }, { maxGapTypo: 1 }
  ]) {
    const result = generatePlans([course("甲", "周二 5节")], "compact", 1, { flex });
    assert.deepEqual(result.plans, [], JSON.stringify(flex));
    assert.ok(result.reason);
  }
});

test("course quotas count names once across sections and intersect with each other, credits and required classes", () => {
  const a = course("Web", "周一 1节", 1, "甲", "01");
  const b = course("B", "周二 3节", 2.5);
  const c = course("C", "周三 5节", 2);
  const d = course("D", "周四 7节", 1);
  const courses = [a, { ...a, classNumber: "02" }, b, c, d];
  const groups = Object.freeze([
    Object.freeze({ names: [" web ", "B", "C"], min: 2, max: 2 }),
    Object.freeze({ names: ["c", "D"], max: 1 })
  ]);
  const flex = Object.freeze({ groups, minCourses: 3, maxCourses: 3 });
  const limits = { flex, requiredCourseNames: ["D"], minCredits: 4.5, maxCredits: 4.5 };
  for (const generate of [generatePlans, generateLayouts]) {
    const { plans } = generate(courses, "compact", 8, limits);
    assert.equal(plans.length, 2);
    assert.ok(plans.every(p => p.courses.map(c => c.courseName).join("/") === "Web/B/D"));
    for (const changes of [{ freeDays: [2] }, { minCredits: 3, maxCredits: 4 }, { requiredCourseNames: ["C", "D"] }]) {
      assert.deepEqual(generate(courses, "compact", 8, { ...limits, ...changes }).plans, []);
    }
  }
});

test("the daily cap and consecutive-period cap use real dates including alternating and isolated weeks", () => {
  const odd = course("单周", "1-17单周 周一 1-2节");
  const even = course("双周", "2-16双周 周一 3-4节");
  const extra = course("集中课", "15周 周一 3-4节");
  const separate = course("实验", "15周 周一 7-8节");
  const limits = { maxDaily: 2, maxConsecutive: 2 };
  assert.equal(requireAll([odd, even], limits).length, 1);
  assert.equal(requireAll([odd, even, extra], { maxConsecutive: 3 }).length, 0);
  assert.equal(requireAll([odd, even, extra], { maxConsecutive: 4 }).length, 1);
  assert.equal(requireAll([odd, even, separate], { maxDaily: 3 }).length, 0);
  assert.equal(requireAll([odd, even, separate], { ...limits, maxDaily: 4 }).length, 1);
  assert.equal(requireAll([course("边界", "30周 周日 28-30节")], { maxConsecutive: 2 }).length, 0);
});

test("gap limits allow intermediate courses to fill a gap, and check the largest individual gap per actual date", () => {
  const ends = course("A", "周一 1-2节；周一 7-8节");
  const bridge = course("Z", "周一 3-6节");
  assert.equal(requireAll([ends, bridge], { maxGap: 0 }).length, 1);
  assert.equal(requireAll([ends, course("Z", "单周 周一 3-6节")], { maxGap: 0 }).length, 0);
  assert.equal(requireAll([ends, course("Z", "周一 4-5节")], { maxGap: 1 }).length, 1);
  assert.equal(requireAll([course("A", "1周 周三 2节；2周 周三 12节")], { maxGap: 0 }).length, 1);
});

test("weekly early and evening limits count weekdays, including isolated classes but not every session twice", () => {
  const courses = [
    course("单周", "单周 周一 1节；单周 周一 2节；单周 周日 11-12节"),
    course("双周", "双周 周六 1-2节；双周 周六 11节；双周 周六 13节")
  ];
  const limits = { maxEarlyDays: 1, maxEveningDays: 1 };
  assert.equal(requireAll(courses, limits).length, 1);
  for (const time of ["2周 周三 2节", "3周 周三 11节"]) {
    assert.equal(requireAll([...courses, course("补课", time)], limits, { dayMode: "regular" }).length, 0);
  }
  for (const key of Object.keys(limits)) assert.equal(requireAll(courses, { [key]: 0 }).length, 0);
  assert.equal(requireAll([course("正常", "周三 3-10节")], { maxEarlyDays: 0, maxEveningDays: 0 }).length, 1);
});

test("minimum rest may span Sunday but a single Monday class in the next week still breaks it", () => {
  const busy = course("专业课", "1-17周 周二 3节；1-17周 周三 4节；1-17周 周四 5节；1-17周 周五 6节");
  assert.equal(requireAll([busy], { minBreak: 3 }).length, 1);
  assert.equal(requireAll([busy], { minBreak: 4 }).length, 0);
  assert.equal(requireAll([busy, course("补课", "10周 周一 5节")], { minBreak: 3 }).length, 0);
  assert.equal(requireAll([busy, course("期末", "17周 周六 5节")], { minBreak: 3 }).length, 0);
  assert.equal(requireAll([course("短课", "8周 周三 5节")], { minBreak: 7 }).length, 0);
});

test("soft slot costs use the actual number of visits and never override a required slot or reduce course count", () => {
  const rare = course("A", "1周 周一 1节");
  const weekly = course("A", "周一 1节");
  const other = course("B", "周一 2节");
  for (const strategy of ["compact", "long-break", "no-early", "max-courses"]) {
    const avoid = generatePlans([weekly, rare, other], strategy, 8, { flex: { avoidSlots: ["1:1", "1:2"] } });
    assert.deepEqual(avoid.plans[0].courses, [rare, other]);
    assert.ok(avoid.plans[0].metrics.flexScore > avoid.plans[1].metrics.flexScore);
    const prefer = generatePlans([rare, weekly, other], strategy, 1, { flex: { preferSlots: ["1:1"] } });
    assert.deepEqual(prefer.plans[0].courses, [weekly, other]);
    const blocked = generatePlans([other, weekly], strategy, 1, {
      requiredSlots: ["1:1"], flex: { maxCourses: 1, preferSlots: ["1:2"] }
    });
    assert.deepEqual(blocked.plans[0].courses, [weekly]);
  }
});

test("teacher preferences rank same-time variants, including team teaching, before truncating the submenu", () => {
  const classes = [
    course("A", "周三 1节", 1, "张三丰", "01"), course("A", "周三 1节", 1, "李四、张三", "02"),
    course("A", "周三 1节", 1, "张三，王五", "03"), course("B", "周三 1节", 1, "王五", "04")
  ];
  const flex = { preferTeachers: ["张三"] };
  const { plans } = generateLayouts(classes, "compact", 1, { flex }, 2);
  assert.deepEqual(plans.map(p => p.courses[0].classNumber), ["02", "03"]);
  assert.ok(plans.every(p => p.truncated && p.metrics.flexScore > 0));
  const unnamed = classes.slice(0, 2).map(c => ({ ...c, classNumber: "" }));
  assert.equal(generatePlans(unnamed, "compact", 1, { flex }).plans[0].courses[0].teacher, "李四、张三");
  const prefer = generateLayouts(classes, "compact", 1, { flex: { preferCourses: [" b "] } });
  assert.equal(prefer.plans[0].courses[0].courseName, "B");
});

test("beam pruning leaves a place for a later requested period and a quota even at a hard course cap", () => {
  const many = Array.from({ length: 15 }, (_, i) => course("A" + i, "周一 " + (i + 1) + "节"));
  const later = course("Z", "周五 2节");
  const result = generatePlans([...many, later], "compact", 1, {
    requiredDays: [5], flex: { minCourses: 6, maxCourses: 6, groups: [{ names: ["A0", "A1"], min: 1, max: 1 }] }
  });
  assert.equal(result.plans.length, 1, result.reason);
  assert.equal(result.plans[0].courses.length, 6);
  assert.equal(result.plans[0].courses.at(-1).courseName, "Z");
  assert.equal(result.plans[0].courses.filter(c => ["A0", "A1"].includes(c.courseName)).length, 1);
});
