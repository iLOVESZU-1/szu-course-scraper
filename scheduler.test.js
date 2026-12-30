const test = require("node:test");
const assert = require("node:assert/strict");
const scheduler = require("./scheduler.js");

const ZH = {
  mon: "\u661f\u671f\u4e00",
  tue: "\u661f\u671f\u4e8c",
  wed: "\u661f\u671f\u4e09",
  fri: "\u661f\u671f\u4e94",
  week: "\u5468",
  section: "\u8282"
};

function time(day, sections, weeks = "1-18") {
  return `${weeks}${ZH.week} ${day} ${sections}${ZH.section}`;
}

function course(courseName, value, teacher = "") {
  return { courseName, time: value, teacher, sections: "", credits: "", weeks: "" };
}

test("parses a standard weekly schedule", () => {
  const sessions = scheduler.parseSchedule(time(ZH.fri, "3-4"));
  assert.equal(sessions.length, 1);
  assert.deepEqual({ day: sessions[0].day, start: sessions[0].start, end: sessions[0].end }, { day: 5, start: 3, end: 4 });
  assert.equal(scheduler.compactTime({ time: time(ZH.fri, "3-4") }), "\u5468\u4e94 3-4\u8282");
});

test("applies pending week ranges to the following day and sections", () => {
  const value = `2-8${ZH.week};10-11${ZH.week};13${ZH.week} ${ZH.fri} 7-10${ZH.section}`;
  const sessions = scheduler.parseSchedule(value);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].day, 5);
  assert.equal(sessions[0].start, 7);
  assert.equal(sessions[0].end, 10);
  assert.equal((sessions[0].weekMask & (1 << 1)) !== 0, true);
  assert.equal((sessions[0].weekMask & (1 << 9)) !== 0, true);
  assert.equal((sessions[0].weekMask & (1 << 12)) !== 0, true);
});

test("parses SZU class cards, including flattened lines and alternating rooms", () => {
  const meetings = [
    "· 1-17周 星期二 1-2节 教学楼A1-202",
    "· 2-16周(双) 星期四 3-4节 教学楼A1-202",
    "· 1-17周(单) 星期四 3-4节 实验楼301"
  ];
  for (const separator of ["\n", "；", " "]) {
    const sessions = scheduler.parseSchedule(meetings.join(separator));
    assert.deepEqual(sessions.map(({ day, start, end, weekMask }) => [day, start, end, scheduler.weekMaskLabel(weekMask)]), [
      [2, 1, 2, "1-17周"],
      [4, 3, 4, "2-16周（双）"],
      [4, 3, 4, "1-17周（单）"]
    ]);
  }
});

test("associates each weekday with its own sections and trailing weeks", () => {
  assert.deepEqual(scheduler.parseSchedule("星期五 1-2节（1-8周），星期一 5-6节（9-16周）"), [
    { day: 5, start: 1, end: 2, weekMask: 0xff },
    { day: 1, start: 5, end: 6, weekMask: 0xff00 }
  ]);
  const plans = scheduler.generatePlans([
    course("A", "1-17周 星期五 1-2节，星期一 5-6节"),
    course("B", "1-17周 星期五 1-2节")
  ]).plans;
  assert.ok(plans.length > 0);
  assert.ok(plans.every((plan) => plan.courses.length === 1));
});

test("supports separate week and section columns without mistaking hours for sections", () => {
  const item = { ...course("A", "星期七"), weeks: "1-8,10-12", sections: "第１３、１４、１５节" };
  const [session] = scheduler.parseSchedule(item.time, item.weeks, item.sections);
  assert.deepEqual(session, { day: 7, start: 13, end: 15, weekMask: 0xeff });
  assert.equal(scheduler.weekMaskLabel(session.weekMask), "1-8周、10-12周");
  assert.equal(scheduler.compactTime(item), "周日 13-15节");
  assert.equal(scheduler.courseScheduleSignature(item), scheduler.courseScheduleSignature(course("B", "1-8、10-12周 星期日 第13～15节")));
  assert.deepEqual(scheduler.parseSchedule("星期七", "1-17周", "16学时"), []);
  assert.deepEqual(scheduler.parseSchedule("1-17周；星期二\n第3-4节"), scheduler.parseSchedule("1-17周 星期二 3-4节"));
  const plan = scheduler.generatePlans([item, course("B", "9周 周日 13-15节")]).plans[0];
  assert.equal(plan.courses.length, 2);
  assert.equal(plan.metrics.classDays, 1);
  assert.equal(plan.metrics.freeWeekdays, 5);
});

test("allows complementary weeks and rejects an overlapping week in the same slot", () => {
  const odd = course("A", "1-17单周 星期三 第1、2、5、6节");
  const even = course("B", "1-17周（双周） 星期三 5-6节");
  const clash = course("C", "第15周 星期三 5-6节");
  assert.equal(scheduler.compactTime(odd), "周三 1-2节；周三 5-6节");
  assert.equal(scheduler.generatePlans([odd, even]).plans[0].courses.length, 2);
  assert.equal(scheduler.generatePlans([odd, clash]).plans[0].courses.length, 1);
  assert.equal(scheduler.generatePlans([course("D", "单周 周二 1-2节"), course("E", "双周 周二 1-2节")]).plans[0].courses.length, 2);
  assert.equal(scheduler.weekMaskLabel(scheduler.parseSchedule("周二 3-4节")[0].weekMask), "每周");
  assert.deepEqual(scheduler.parseSchedule("第0周 星期一 1-2节"), []);
  assert.deepEqual(scheduler.parseSchedule("第1周（双） 星期一 1-2节"), []);
});

test("merges teachers when the same course has the same schedule", () => {
  const prepared = scheduler.prepareCourseGroups([
    course("A", time(ZH.tue, "3-4"), "Teacher 1"),
    course("A", time(ZH.tue, "3-4"), "Teacher 2")
  ]);
  assert.equal(prepared.groups.length, 1);
  assert.equal(prepared.groups[0].options.length, 1);
  assert.equal(prepared.groups[0].options[0].course.teacher, "Teacher 1\u3001Teacher 2");
});

test("keeps distinct numbered classes separate even when their time slots match", () => {
  const first = { ...course("A", time(ZH.tue, "3-4"), "甲"), courseNumber: "1001", courseTotalNumber: "123", classNumber: "01" };
  const second = { ...first, classNumber: "02", teacher: "乙" };
  const { plans } = scheduler.generatePlans([first, second, first]);
  assert.deepEqual(plans.map((plan) => plan.courses.map((c) => [c.classNumber, c.teacher])), [
    [["01", "甲"]], [["02", "乙"]]
  ]);
  assert.equal(scheduler.prepareCourseGroups([first, { ...first, courseNumber: "1002" }]).groups[0].options.length, 2);
});

test("many equivalent classes cannot crowd out the only full timetable", () => {
  const courses = ["一", "二", "三", "四", "五"].flatMap((day, i) =>
    Array.from({ length: i ? 6 : 4 }, (_, j) => ({
      ...course(day, "星期" + day + " 3-4节"), classNumber: String(j + 1)
    }))
  );
  courses.push({ ...course("一", "星期一 5-6节"), classNumber: "05" });
  for (let n = 1; n <= 11; n += 1) {
    courses.push({ ...course("额外", "星期一 3-4节"), classNumber: String(n) });
  }
  const { plans } = scheduler.generatePlans(courses, "max-courses", 8);
  assert.equal(plans.length, 8);
  assert.ok(plans.every((plan) => plan.courses.length === 6));
  assert.ok(plans.every((plan) => plan.courses.find((c) => c.courseName === "一").classNumber === "05"));
  assert.equal(new Set(plans.map((plan) => plan.courses.map((c) => c.classNumber).join("/"))).size, 8);
});

test("matches the four removable course categories", () => {
  assert.equal(scheduler.matchesCategory({ courseCategory: "\u516c\u5171\u9009\u4fee\u8bfe" }, "public-elective"), true);
  assert.equal(scheduler.matchesCategory({ courseCategory: "\u6821\u516c\u9009\u8bfe" }, "public-elective"), true);
  assert.equal(scheduler.matchesCategory({ courseCategory: "\u516c\u5171\u8bfe", courseNature: "\u5fc5\u4fee" }, "public-required"), true);
  assert.equal(scheduler.matchesCategory({ courseCategory: "\u4e13\u4e1a\u8bfe\u7a0b", courseNature: "\u9009\u4fee" }, "professional-elective"), true);
  assert.equal(scheduler.matchesCategory({ courseCategory: "\u4e13\u4e1a\u6838\u5fc3\u8bfe", courseNature: "\u5fc5\u4fee" }, "professional-required"), true);
  assert.equal(scheduler.matchesCategory({ courseCategory: "\u7efc\u5408\u9009\u4fee\u8bfe", courseNature: "\u9009\u4fee" }, "public-elective"), false);
  assert.equal(scheduler.matchesCategory({ courseCategory: "\u4f53\u80b2\u8bfe\u7a0b" }, "sports"), true);
  assert.equal(scheduler.matchesCategory({ courseName: "MOOC\u5927\u5b66\u82f1\u8bed", rawText: "MOOC" }, "mooc"), true);
});

test("rejects conflicting teaching classes", () => {
  const result = scheduler.generatePlans([
    course("A", time(ZH.tue, "3-4")),
    course("B", time(ZH.tue, "3-4")),
    course("B", time(ZH.wed, "3-4"))
  ], "compact", 3);
  assert.ok(result.plans.length > 0);
  const selectedB = result.plans[0].courses.find((item) => item.courseName === "B");
  assert.equal(scheduler.compactTime(selectedB), "\u5468\u4e09 3-4\u8282");
});

test("drops conflicting courses and maximizes the number of selected courses", () => {
  const result = scheduler.generatePlans([
    course("A", time(ZH.tue, "3-4")),
    course("B", time(ZH.tue, "3-4")),
    course("C", time(ZH.wed, "5-6"))
  ], "compact", 1);
  assert.equal(result.plans[0].metrics.selectedCount, 2);
  assert.equal(result.plans[0].courses.some((item) => item.courseName === "C"), true);
  assert.equal(result.plans[0].skippedCourses.length, 1);
});

test("max-courses strategy only prioritizes the number of selected courses", () => {
  const result = scheduler.generatePlans([
    course("A", time(ZH.tue, "3-4")),
    course("B", time(ZH.tue, "3-4")),
    course("C", time(ZH.wed, "5-6"))
  ], "max-courses", 1);
  assert.equal(result.plans[0].metrics.selectedCount, 2);
});

test("orders otherwise equal plans by comprehensive score", () => {
  const result = scheduler.generatePlans([
    course("A", time(ZH.tue, "1-2")),
    course("A", time(ZH.tue, "3-4")),
    course("B", time(ZH.wed, "5-6"))
  ], "max-courses", 2);
  assert.equal(result.plans.length, 2);
  assert.ok(result.plans[0].metrics.score.total >= result.plans[1].metrics.score.total);
  assert.equal(result.plans[0].id, 1);
  assert.match(result.plans[0].label, /^方案 1 /);
});

test("ranks equal-count plans before limiting the number of results", () => {
  const courses = [course("A", "周一 1-2节"), course("A", "周一 3-4节")];
  const best = scheduler.generatePlans(courses, "max-courses", 1).plans[0];
  assert.equal(best.courses[0].time, "周一 3-4节");
  assert.deepEqual(best, scheduler.generatePlans(courses, "max-courses", 8).plans[0]);
});

test("never reports an empty schedule as a successful plan", () => {
  const early = course("A", "周一 1-2节");
  assert.deepEqual(scheduler.generatePlans([early], "compact", 8, { earlyPolicy: "forbid" }).plans, []);
  assert.deepEqual(scheduler.generatePlans([early], "compact", 8, { eveningPolicy: "require" }).plans, []);
  assert.equal(scheduler.generatePlans([early]).plans.length, 1);
  const invalid = scheduler.generatePlans([course("A", "待定")]);
  assert.equal(invalid.groupCount, 1);
  assert.deepEqual(invalid.skipped, ["A"]);
  assert.deepEqual(scheduler.generatePlans([course("a", "待定"), early]).skipped, []);
});

test("advanced constraints limit days and evening periods", () => {
  const result = scheduler.generatePlans([
    course("A", time(ZH.mon, "3-4")),
    course("B", time(ZH.tue, "11-12")),
    course("B", time(ZH.mon, "5-6"))
  ], "max-courses", 1, { maxDays: 1, acceptEvening: false, eveningPolicy: "allow", earlyPolicy: "allow" });
  assert.equal(result.plans[0].metrics.selectedCount, 2);
  assert.equal(result.plans[0].courses.some((item) => scheduler.compactTime(item) === "\u5468\u4e00 5-6\u8282"), true);
});

test("compact strategy minimizes class days and prefers Monday plus Friday free", () => {
  const result = scheduler.generatePlans([
    course("A", time(ZH.mon, "3-4")),
    course("A", time(ZH.wed, "3-4")),
    course("B", time(ZH.tue, "5-6"))
  ], "compact", 2);
  const selectedA = result.plans[0].courses.find((item) => item.courseName === "A");
  assert.equal(scheduler.compactTime(selectedA), "\u5468\u4e09 3-4\u8282");
  assert.equal(result.plans[0].metrics.mondayAndFridayFree, true);
  assert.deepEqual(result.plans[0].metrics.freeWeekdayNames, ["\u5468\u4e00", "\u5468\u56db", "\u5468\u4e94"]);
});

test("two midweek free days outrank one Friday free", () => {
  const result = scheduler.generatePlans([
    course("A", time(ZH.fri, "3-4")),
    course("A", `${time(ZH.tue, "3-4")};${time("\u661f\u671f\u56db", "3-4")}`),
    course("B", time(ZH.mon, "5-6")),
    course("C", time(ZH.wed, "5-6"))
  ], "compact", 2);
  const selectedA = result.plans[0].courses.find((item) => item.courseName === "A");
  assert.equal(scheduler.compactTime(selectedA), "\u5468\u4e94 3-4\u8282");
  assert.equal(result.plans[0].metrics.freeWeekdays, 2);
});

test("no-early strategy avoids periods one and two before minimizing days", () => {
  const result = scheduler.generatePlans([
    course("A", time(ZH.tue, "1-2")),
    course("A", time(ZH.wed, "3-4")),
    course("B", time(ZH.tue, "3-4"))
  ], "no-early", 2);
  const selectedA = result.plans[0].courses.find((item) => item.courseName === "A");
  assert.equal(scheduler.compactTime(selectedA), "\u5468\u4e09 3-4\u8282");
  assert.equal(result.plans[0].metrics.earlySessions, 0);
});

test("scores plans by weighted comfort metrics", () => {
  const early = scheduler.scorePlan({
    classDays: 4,
    selectedCount: 8,
    earlyStartDays: 4,
    earlySessions: 4,
    lateStartDays: 0,
    eveningDays: 0,
    eveningSessions: 0,
    density: 1,
    selectedCredits: 16
  }, 8, 16);
  const late = scheduler.scorePlan({
    classDays: 5,
    selectedCount: 8,
    earlyStartDays: 0,
    earlySessions: 0,
    lateStartDays: 5,
    eveningDays: 0,
    eveningSessions: 0,
    density: 1,
    selectedCredits: 16
  }, 8, 16);
  assert.equal(early.weights.classDays, 35);
  assert.equal(early.weights.courseCount, 25);
  assert.equal(early.weights.credits, 15);
  assert.ok(early.earlyComfort < late.earlyComfort);
  assert.ok(Number.isFinite(early.total));
});

test("distinguishes zero credits from malformed or unknown credits", () => {
  for (const [input, expected] of [[0, 0], ["0", 0], [" ３．５ 学分 ", 3.5], ["学分：2.25", 2.25], [".5", 0.5]]) {
    assert.equal(scheduler.creditValue(input), expected);
  }
  for (const invalid of [undefined, null, false, "", " ", "未知", "16学时", "2+3", "1.2.3", "-1", -1, Infinity, NaN]) {
    assert.equal(scheduler.creditValue(invalid), null);
  }
});

test("blank limits preserve ordinary courses, explicit bounds omit unknown credits and keep zero", () => {
  const unknown = course("A", "周一 1-2节");
  const zero = { ...unknown, credits: 0, classNumber: "01" };
  const positive = { ...course("B", "周二 1-2节"), credits: 2 };
  const free = scheduler.generatePlans([unknown, positive], "compact", 8, { minCredits: "", maxCredits: null });
  assert.equal(free.plans[0].courses.length, 2);
  const limited = scheduler.generatePlans([unknown, zero, positive], "compact", 8, { maxCredits: 0 });
  assert.equal(limited.plans.length, 1);
  assert.deepEqual(limited.plans[0].courses, [zero]);
  assert.equal(limited.plans[0].metrics.selectedCredits, 0);
  const excluded = scheduler.generatePlans([unknown, positive], "compact", 8, { minCredits: 0 });
  assert.deepEqual(excluded.plans.map((p) => p.skippedCourses), [["A"]]);
  assert.deepEqual(excluded.skipped, []);
  const required = scheduler.generatePlans([unknown, positive], "compact", 8, { maxCredits: 5, requiredCourseNames: ["A"] });
  assert.deepEqual(required.plans, []);
  assert.match(required.reason, /A.*学分/);
});

test("every plan respects decimal credit bounds, including exact totals and differing class credits", () => {
  const a = { ...course("A", "周一 1-2节"), credits: "0.1" };
  const b = { ...course("B", "周二 1-2节"), credits: "0.2 学分" };
  const oversize = { ...b, credits: "2.5" };
  const c = { ...course("C", "周三 7-8节"), credits: "0.3" };
  const constraints = Object.freeze({ minCredits: "0.3", maxCredits: 0.3 });
  const outcome = scheduler.generatePlans([a, oversize, b, c], "compact", 8, constraints);
  assert.equal(outcome.constraints, constraints);
  assert.deepEqual(outcome.plans.map((p) => p.courses), [[a, b], [c]]);
  assert.ok(outcome.plans.every((p) => p.metrics.selectedCredits === 0.3));
  const lowerOnly = scheduler.generatePlans([a, b, oversize], "compact", 8, { minCredits: 2.5 });
  assert.deepEqual(lowerOnly.plans.map((p) => p.metrics.selectedCredits), [2.6, 2.5]);
});

test("required names are normalized, deduplicated and enforced in every strategy", () => {
  const necessary = { ...course("Web 编程", "周一 1-2节"), credits: 2 };
  const alternate = { ...necessary, time: "周二 1-2节" };
  const other = { ...course("数学", "周一 1-2节"), credits: 1.5 };
  const optional = { ...course("英语", "周三 3-4节"), credits: 1 };
  for (const strategy of ["compact", "max-courses", "no-early"]) {
    const { plans } = scheduler.generatePlans([necessary, alternate, other, optional], strategy, 8, {
      requiredCourseNames: ["  WEB   编程 ", "web 编程", "数学"], minCredits: 3.5, maxCredits: 4.5
    });
    assert.deepEqual(plans.map((p) => p.courses), [[other, alternate, optional], [other, alternate]]);
    assert.deepEqual(plans.map((p) => p.metrics.selectedCredits), [4.5, 3.5]);
  }
});

test("beam pruning preserves low subtotals needed for a later exact target", () => {
  const many = Array.from({ length: 14 }, (_, i) => ({
    ...course(`C${i}`, `周一 ${i + 1}节`), credits: 1
  }));
  const exact = { ...course("Z", "周二 1-2节"), credits: 4.5 };
  const result = scheduler.generatePlans([...many, exact], "compact", 8, { minCredits: 4.5, maxCredits: 4.5 });
  assert.deepEqual(result.plans.map((plan) => plan.courses), [[exact]]);
});

test("required clash messages identify the pair only when no eligible classes can coexist", () => {
  const a = course("甲", "1-17周(单) 周一 1-2节");
  const b = course("乙", "周一 2-3节");
  const alt = course("乙", "2-16周(双) 周一 1-2节");
  const rules = { requiredCourseNames: ["甲", "乙"] };
  const clash = scheduler.generatePlans([a, b], "compact", 8, rules);
  assert.match(clash.reason, /甲.*乙|乙.*甲/);
  assert.match(clash.reason, /时间冲突/);
  assert.equal(scheduler.generatePlans([a, b, alt], "compact", 8, rules).plans.length, 1);
  const early = scheduler.generatePlans([a, b], "compact", 8, { ...rules, earlyPolicy: "forbid" });
  assert.match(early.reason, /时段/);
});

test("unavailable or conflicting required courses never yield a partial success", () => {
  const courses = [
    { ...course("A", "周一 1-2节"), credits: "1" },
    { ...course("B", "周一 1-2节"), credits: "1" },
    { ...course("C", "周二 3-4节"), credits: "2" },
    course("D", "时间待定")
  ];
  for (const constraints of [
    { requiredCourseNames: ["消失的课"] }, { requiredCourseNames: ["D"] },
    { requiredCourseNames: ["A", "B"] }, { requiredCourseNames: ["C"], maxCredits: 1 },
    { requiredCourseNames: ["A"], earlyPolicy: "forbid" },
    { requiredCourseNames: ["A", "C"], maxDays: 1 },
    { requiredCourseNames: "A" }, { requiredCourseNames: [""] },
    { minCredits: 4 }, { minCredits: 5 }, { minCredits: 2, maxCredits: 1.5 },
    { minCredits: -1 }, { maxCredits: "bad" }, { maxCredits: 0 }
  ]) {
    const outcome = scheduler.generatePlans(courses, "compact", 8, constraints);
    assert.deepEqual(outcome.plans, [], JSON.stringify(constraints));
    assert.ok(outcome.reason);
    assert.deepEqual(outcome.skipped, ["D"]);
  }
});
