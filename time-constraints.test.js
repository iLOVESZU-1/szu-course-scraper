const test = require("node:test");
const assert = require("node:assert/strict");
const { generatePlans } = require("./scheduler.js");

function course(courseName, time, credits = 1) {
  return { courseName, time, credits };
}

function expectNoPlan(courses, constraints) {
  const result = generatePlans(courses, "compact", 8, constraints);
  assert.deepEqual(result.plans, [], JSON.stringify(constraints));
  assert.ok(result.reason, "a failed search should explain why");
}

test("day and period requirements apply together with required courses and exact credits", () => {
  const lecture = course("讲授", "1-17周 周二 3-6节", 2);
  const lab = course("实验", "第15周 周五 7-8节", 1.5);
  const courses = [
    lecture, lab,
    course("讲授", "周二 1-4节", 2), // Includes a blocked period inside the range.
    course("讲授", "周二 7-8节", 2),
    course("实验", "周四 7-8节", 1.5),
    course("实验", "周五 3-4节；第2周 周三 5-6节", 1.5),
    course("备选", "周二 3-4节", 2),
    course("额外", "周一 3-4节")
  ];
  const rules = {
    requiredDays: [5], freeDays: [3], requiredSlots: ["2:4"], freeSlots: ["2:2"],
    requiredCourseNames: ["讲授"], minCredits: 3.5, maxCredits: 3.5
  };
  for (const strategy of ["compact", "long-break", "max-courses", "no-early"]) {
    const result = generatePlans(courses, strategy, 8, rules);
    assert.deepEqual(result.plans.map(p => p.courses), [[lecture, lab]], strategy);
  }
});

test("impossible time requests do not silently fall back to partial schedules", () => {
  const courses = [course("甲", "周一 3-4节"), course("甲", "周二 3-4节"), course("乙", "周四 3-4节")];
  for (const constraints of [
    { requiredDays: [1], freeDays: [1] },
    { requiredSlots: ["2:4"], freeSlots: ["2:4"] },
    { requiredSlots: ["1:3"], freeDays: [1] },
    { requiredDays: [7] },
    { requiredSlots: ["1:3", "2:4"] },
    { requiredDays: [2, 4], maxDays: 1 }
  ]) expectNoPlan(courses, constraints);
});

test("two extra teaching weeks give 3/4 or 4/5 days and need exactly two exceptions to the cap", () => {
  for (const days of [3, 4]) {
    const courses = [..."一二三四五"].slice(0, days).map(day => course(day, `1-17周 周${day} 3-4节`));
    const extraDay = days === 3 ? "四" : "五";
    courses.push(course("实训", `第4、14周 周${extraDay} 5-6节`));
    const limits = { requiredCourseNames: courses.map(c => c.courseName), maxDays: days };
    expectNoPlan(courses, limits);
    expectNoPlan(courses, { ...limits, extraWeeks: 1 });
    const result = generatePlans(courses, "compact", 8, { ...limits, extraWeeks: 2 });
    assert.equal(result.plans.length, 1, result.reason);
    assert.equal(result.plans[0].metrics.classDays, days);
    assert.equal(result.plans[0].metrics.peakDays, days + 1);
  }
});

test("exception weeks never waive a time conflict or a blocked period", () => {
  const courses = [course("甲", "4、14周 周日 13-15节"), course("乙", "14周 周日 15-16节")];
  const limits = { maxDays: 1, extraWeeks: 2 };
  expectNoPlan(courses, { ...limits, requiredCourseNames: ["甲", "乙"] });
  expectNoPlan(courses, { ...limits, requiredCourseNames: ["甲"], freeSlots: ["7:14"] });
  const result = generatePlans(courses, "compact", 8, { ...limits, requiredSlots: ["7:14"] });
  assert.deepEqual(result.plans.map(p => p.courses), [[courses[0]]]);
});

test("odd and even weeks on different weekdays can still fit a one-day weekly limit", () => {
  const courses = [course("单", "1-16周(单) 周一 3-4节"), course("双", "1-16周(双) 周二 5-6节")];
  const result = generatePlans(courses, "compact", 8, { maxDays: 1, requiredDays: [1, 2] });
  assert.equal(result.plans.length, 1, result.reason);
  assert.equal(result.plans[0].metrics.classDays, 1);
  assert.equal(result.plans[0].metrics.peakDays, 1);
});

test("the usual day count uses the higher mode on a tie and ignores weeks with no courses", () => {
  const courses = [course("短课", "3-6周 周一 1-2节；5-6周 周日 3-4节")];
  const { metrics } = generatePlans(courses).plans[0];
  assert.equal(metrics.classDays, 2);
  assert.equal(metrics.peakDays, 2);
});

test("long breaks can cross Sunday and must account for weekend classes", () => {
  const option = days => course("排课", [...days].map(day => `1-17周 周${day} 3-4节`).join("；"));
  // The first choice in each pair splits the days off into shorter runs.
  for (const [split, connected] of [["一五六", "二三四"], ["一三五", "三四五"], ["二四六日", "一二六日"]]) {
    const preferred = option(connected);
    const result = generatePlans([option(split), preferred], "long-break", 1);
    assert.deepEqual(result.plans[0].courses, [preferred], connected);
  }
});

test("the displayed break cannot extend into a busy Monday on alternating weeks", () => {
  const time = ["二", "三", "四"].map(day => "1-16单周 周" + day + " 3节")
    .concat(["一", "二", "五"].map(day => "1-16双周 周" + day + " 3节")).join("；");
  const { metrics } = generatePlans([course("交替", time)], "long-break").plans[0];
  assert.ok(metrics.breakDays <= 3);
  assert.notEqual(metrics.breakLabel, "周五至周一");
  assert.ok(metrics.averageBreak <= 3);
});
