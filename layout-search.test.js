const test = require("node:test");
const assert = require("node:assert/strict");
const { generateLayouts, generatePlans } = require("./scheduler.js");

function section(courseName, classNumber, time, credits = 2) {
  return { courseName, classNumber, time, credits, teacher: "教师" + classNumber };
}

test("equivalent teachers fill a submenu without using other layout slots", () => {
  const courses = [
    ...Array.from({ length: 20 }, (_, i) => section("A", i + 1, "周二 3-4节")),
    section("A", 21, "周二 5-6节"),
    section("A", 22, "周二 1-2节")
  ];
  const { plans } = generateLayouts(courses, "compact", 2, {}, 3);
  assert.deepEqual(plans.map(p => [p.id, p.layoutIndex, p.variantIndex, p.truncated]), [
    [1, 0, 0, true], [2, 0, 1, true], [3, 0, 2, true], [4, 1, 0, false]
  ]);
  assert.deepEqual(plans.map(p => p.courses[0].classNumber), [1, 2, 3, 21]);
  const original = generatePlans(courses, "compact", 2).plans;
  assert.deepEqual(original.map(p => p.courses[0].classNumber), [1, 2]);
  assert.deepEqual(original[0].metrics, plans[0].metrics);
  assert.equal(original[0].layoutIndex, undefined);
});

test("time layout compares each period and week, including split meetings and one-week changes", () => {
  const variants = [
    section("A", 1, "1-17周 周二 3-4节"),
    section("A", 2, "1-8周 周二 3-4节；9-17周 周二 3-4节"),
    section("A", 3, "1-17周 周二 3节；1-17周 周二 4节"),
    section("A", 4, "1-16周 周二 3-4节"),
    section("A", 5, "1-17周 周二 3-5节"),
    section("A", 6, "1-17单周 周二 3-4节"),
    section("A", 7, "1-17双周 周二 3-4节")
  ];
  const { plans } = generateLayouts(variants, "compact", 8, {}, 3);
  assert.equal(plans.length, 7);
  const byClass = new Map(plans.map(p => [p.courses[0].classNumber, p.layoutIndex]));
  assert.equal(byClass.get(1), byClass.get(2));
  assert.equal(byClass.get(1), byClass.get(3));
  assert.equal(new Set(byClass.values()).size, 5);
  assert.ok(plans.every(p => !p.truncated));
});

test("swapping required courses between slots leaves one layout with two valid variants", () => {
  const courses = ["A", "B"].flatMap(name => [
    section(name, 1, "周二 1-2节"), section(name, 2, "周三 5-6节")
  ]);
  const constraints = { requiredCourseNames: ["A", "B"], minCredits: 4, maxCredits: 4 };
  const { plans } = generateLayouts(courses, "compact", 8, constraints);
  assert.deepEqual(plans.map(p => [p.layoutIndex, p.variantIndex]), [[0, 0], [0, 1]]);
  assert.deepEqual(plans.map(p => p.courses.map(c => c.courseName).join("")).sort(), ["AB", "BA"]);
  assert.ok(plans.every(p => p.metrics.selectedCredits === 4));
  const impossible = { ...constraints, earlyPolicy: "forbid" };
  assert.deepEqual(generateLayouts(courses, "compact", 8, impossible), generatePlans(courses, "compact", 8, impossible));
});

test("variants cover competing course selections before repeating teachers and keep their own credits", () => {
  const courses = [
    ...Array.from({ length: 40 }, (_, i) => section("A", i + 1, "周二 5-6节", 3)),
    section("B", 1, "周二 5-6节", 2.5),
    section("C", 1, "周二 5-6节", 0.5)
  ];
  const { plans } = generateLayouts(courses, "compact", 1, { minCredits: 2, maxCredits: 3 }, 2);
  assert.deepEqual(plans.map(p => p.courses[0].courseName), ["A", "B"]);
  assert.deepEqual(plans.map(p => p.metrics.selectedCredits), [3, 2.5]);
  assert.ok(plans.every(p => p.truncated && !p.skippedCourses.includes(p.courses[0].courseName)));
});

test("a later ranked course sharing the chosen layout survives a one-layout cutoff", () => {
  const courses = [
    section("A", 1, "周二 3-4节"), section("B", 1, "周二 5-6节"),
    section("C", 1, "周二 3-6节")
  ];
  const { plans } = generateLayouts(courses, "max-courses", 1);
  assert.deepEqual(plans.map(p => p.courses.map(c => c.courseName)), [["A", "B"], ["C"]]);
  assert.deepEqual(plans.map(p => p.metrics.selectedCount), [2, 1]);
  assert.ok(plans.every(p => p.layoutIndex === 0));
});

test("large products of interchangeable sections stop at the default per-layout bound", () => {
  const names = Array.from({ length: 10 }, (_, i) => "课程" + i);
  const courses = names.flatMap((name, i) =>
    Array.from({ length: 20 }, (_, j) => section(name, j + 1, "周一 " + (i + 1) + "节"))
  );
  const { plans } = generateLayouts(courses, "compact", 8, { requiredCourseNames: names });
  assert.equal(plans.length, 24);
  assert.ok(plans.every(p => p.layoutIndex === 0 && p.truncated && p.courses.length === 10));
  assert.equal(new Set(plans.map(p => p.courses.map(c => c.classNumber).join("/"))).size, 24);
  for (let i = 0; i < names.length; i++) {
    assert.equal(new Set(plans.slice(0, 20).map(p => p.courses[i].classNumber)).size, 20);
  }
});

test("rotating teacher choices enumerates every combination once and preserves legacy order", () => {
  const courses = [3, 2, 1].flatMap((count, i) => Array.from({ length: count }, (_, j) =>
    section("ABC"[i], j + 1, "周三 " + (i + 1) + "节")));
  const constraints = { requiredCourseNames: ["A", "B", "C"] };
  const code = plan => plan.courses.map(c => c.classNumber).join("");
  const flat = generatePlans(courses, "compact", 8, constraints).plans.map(code);
  const grouped = generateLayouts(courses, "compact", 1, constraints, 6).plans;
  assert.deepEqual(flat, ["111", "121", "211", "221", "311", "321"]);
  assert.deepEqual(grouped.map(code).sort(), flat);
  assert.ok(grouped.every(p => !p.truncated));
});
