const test = require("node:test");
const assert = require("node:assert/strict");
const scheduler = require("./scheduler.js");

const course = (courseName, time) => ({ courseName, time });
const timetable = [
  course("甲", "1-17周 星期一 1-2节"),
  course("乙", "1-17周 星期二 3-4节"),
  course("丙", "1-17周 星期三 5-6节"),
  course("形势与政策", "9-17周 星期四 11-12节"),
  course("大学生心理健康", "8周、13周 星期日 11-12节")
];

function summarize(courses) {
  return scheduler.attendanceSummary(courses.flatMap(c => scheduler.parseSchedule(c.time)));
}

function requireAll(generate, courses, constraints) {
  return generate(courses, "compact", 8, {
    ...constraints, requiredCourseNames: courses.map(c => c.courseName)
  }).plans;
}

test("attendance tags identify half terms, isolated weeks and odd weeks from the actual schedule", () => {
  for (const [weeks, expected] of [
    ["1-8周", "前半学期"], ["9-17周", "后半学期"], ["8周、13周", "仅 2 周"],
    ["1-17周(单)", "单周"], ["1-17周", ""]
  ]) {
    const [session] = scheduler.parseSchedule(weeks + " 星期四 11-12节");
    assert.equal(scheduler.attendanceLabel(session.weekMask, 17), expected, weeks);
  }
});

test("three regular days, nine Thursdays and two Sundays amount to 62 visits in 17 weeks", () => {
  const summary = summarize(timetable);
  assert.equal(summary.termWeeks, 17);
  assert.equal(summary.averageDays, 62 / 17);
  assert.equal(summary.regularDays, 3);
  assert.equal(summary.peakDays, 5);
  assert.deepEqual(summary.days.map(({ day, count }) => [day, count]),
    [[1, 17], [2, 17], [3, 17], [4, 9], [5, 0], [6, 0], [7, 2]]);
});

test("short courses use a full term as the divisor and recurring sessions follow a later explicit week", () => {
  const short = summarize([timetable[4]]);
  assert.equal(short.termWeeks, 17);
  assert.equal(short.averageDays, 2 / 17);
  assert.equal(short.regularDays, 0);
  const [plan] = requireAll(scheduler.generateLayouts, [timetable[4]], { dayMode: "weighted", maxDays: 1 });
  assert.equal(plan.metrics.weightedDays, 2 / 17);
  assert.equal(plan.metrics.peakDays, 1);
  const extended = summarize([course("甲", "星期一 1-2节"), course("乙", "18周 星期二 3-4节")]);
  assert.equal(extended.termWeeks, 18);
  assert.equal(extended.averageDays, 19 / 18);
  assert.equal(extended.days[0].count, 18);
});

test("overlapping weeks on one weekday count once, complementary half terms form a regular day", () => {
  const tenthThursday = [timetable[3], course("甲", "8周 星期四 1-2节")];
  assert.equal(summarize(tenthThursday).regularDays, 1);
  const courses = [
    course("前半学期课", "1-8周 星期四 1-2节"), timetable[3], course("短课", "8-10周 星期四 5-6节")
  ];
  const summary = summarize(courses);
  assert.equal(summary.days[3].count, 17);
  assert.equal(summary.regularDays, 1);
  assert.equal(summary.averageDays, 1);
  for (const dayMode of ["regular", "weighted"]) {
    assert.equal(requireAll(scheduler.generateLayouts, courses, { dayMode, maxDays: 1 }).length, 1);
    assert.equal(requireAll(scheduler.generateLayouts, [...courses, timetable[0]], { dayMode, maxDays: 1 }).length, 0);
  }
});

for (const generate of [scheduler.generatePlans, scheduler.generateLayouts]) {
  test(generate.name + " keeps strict weekly checks by default and applies the selected day limit", () => {
    const plans = constraints => requireAll(generate, timetable, constraints);
    assert.equal(plans({ maxDays: 4 }).length, 0);
    assert.equal(plans({ dayMode: "weekly", maxDays: 4, extraWeeks: 1 }).length, 1);
    assert.equal(plans({ dayMode: "weighted", maxDays: 3, extraWeeks: 4 }).length, 0);
    assert.equal(plans({ dayMode: "regular", maxDays: 2, extraWeeks: 4 }).length, 0);
    for (const [dayMode, maxDays] of [["weighted", 4], ["regular", 3]]) {
      const result = plans({ dayMode, maxDays });
      assert.equal(result.length, 1);
      const { regularDays, weightedDays, peakDays } = result[0].metrics;
      assert.deepEqual([regularDays, weightedDays, peakDays], [3, 62 / 17, 5]);
    }
  });
}

test("a fractional or non-regular day still blocks clashes and honors explicit time restrictions", () => {
  for (const dayMode of ["weighted", "regular"]) {
    const plans = (courses, rules = {}) => requireAll(scheduler.generateLayouts, courses, { dayMode, maxDays: 4, ...rules });
    assert.equal(plans(timetable, { freeDays: [4] }).length, 0);
    assert.equal(plans(timetable, { freeSlots: ["7:12"] }).length, 0);
    assert.equal(plans(timetable, { requiredSlots: ["7:12"] }).length, 1);
    assert.equal(plans([...timetable, course("冲突", "13周 星期日 11-12节")]).length, 0);
    assert.equal(plans([...timetable, course("错开", "12周 星期日 11-12节")]).length, 1);
  }
});

test("compact ranking can favor two isolated visits over a full weekly class", () => {
  const weekly = course("选修课", "1-17周 星期一 3-4节");
  const short = course("选修课", "8周 星期二 3-4节；8周 星期三 1-2节");
  for (const dayMode of ["weekly", "weighted", "regular"]) {
    const [plan] = scheduler.generateLayouts([weekly, short], "compact", 1, { dayMode }).plans;
    assert.equal(plan.courses[0].time, dayMode === "weekly" ? weekly.time : short.time);
  }
});
