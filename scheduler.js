(() => {
  const DAY_LABELS = ["", "周一", "周二", "周三", "周四", "周五", "周六", "周日"];
  const DAY_NUMBERS = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7, 七: 7 };
  const DAY_RE = /(?:星期|周|礼拜)\s*([一二三四五六日天七])/g;
  const RANGE = /(?:第\s*)?\d{1,2}(?:\s*-\s*\d{1,2})?/.source;
  const RANGE_LIST = "(?<!\\d)(" + RANGE + "(?:\\s*[,、]\\s*" + RANGE + ")*)\\s*";
  const WEEK_RE = new RegExp(RANGE_LIST + /(?:\(?([单双])\)?\s*)?周(?:\s*\(?\s*([单双]))?/.source, "g");
  const SECTION_RE = new RegExp(RANGE_LIST + "节", "g");
  const BARE_LIST_RE = new RegExp("^" + RANGE_LIST + "$");
  const DEFAULT_WEEK_MASK = buildWeekMask(1, 30);
  const ODD_WEEKS = 0x15555555;
  const EVEN_WEEKS = DEFAULT_WEEK_MASK ^ ODD_WEEKS;
  const MAX_BEAM_WIDTH = 1200;
  // Each teaching week is a seven-bit set, Monday first. Cache all 128
  // shapes, including weekends, so ranking partial timetables stays cheap.
  const WEEK_PATTERNS = Array.from({ length: 128 }, (_, mask) => {
    let count = 0, longest = 0, start = 0, prefix = 0, suffix = 0;
    for (let day = 1; day <= 7; day++) {
      if (mask & (1 << (day - 1))) {
        count++;
        suffix = 0;
      } else {
        if (!count) prefix++;
        if (++suffix >= longest) {
          longest = suffix;
          start = day - suffix + 1;
        }
      }
    }
    return { count, longest, start, prefix, suffix };
  });

  function normalizeTime(value) {
    return String(value || "").normalize("NFKC").replace(/[~至到–—]/g, "-").trim();
  }

  // Some source cells flatten multiple meeting times into one line. A week
  // prefix after a period belongs to the next day; a suffix stays on its day.
  function* splitDays(line) {
    const days = [...line.matchAll(DAY_RE)];
    let start = 0;
    if (days.length > 1) {
      const prefix = parseWeekMask(line.slice(0, days[0].index)) !== null;
      for (const day of days.slice(1)) {
        const current = line.slice(start, day.index);
        const last = prefix && [...current.matchAll(SECTION_RE)].at(-1);
        const end = last ? start + last.index + last[0].length : day.index;
        yield line.slice(start, end);
        start = end;
      }
    }
    yield line.slice(start);
  }

  function parseSchedule(value, weeks = "", sections = "") {
    const text = normalizeTime(value);
    const weekText = normalizeTime(weeks);
    const sectionText = normalizeTime(sections);
    const fallbackWeeks = parseWeekMask(BARE_LIST_RE.test(weekText) ? weekText + "周" : weekText) ?? DEFAULT_WEEK_MASK;
    const fallbackSections = text.match(SECTION_RE) ? [] : parseSectionRanges(
      BARE_LIST_RE.test(sectionText) ? sectionText + "节" : sectionText
    );
    const sessions = [];
    let pendingWeekMask = null;
    let pendingDay = 0;
    for (const line of text.split(/[;\r\n]+/)) {
      let weekMask = fallbackWeeks;
      for (const chunk of splitDays(line)) {
        const mask = parseWeekMask(chunk);
        if (mask !== null) {
          pendingWeekMask = (pendingWeekMask ?? 0) | mask;
        }
        const day = chunk.matchAll(DAY_RE).next().value?.[1];
        if (day) {
          pendingDay = DAY_NUMBERS[day];
        }
        const ranges = fallbackSections.length ? fallbackSections : parseSectionRanges(chunk);
        if (!pendingDay || !ranges.length) {
          continue;
        }
        weekMask = pendingWeekMask ?? weekMask;
        if (weekMask) {
          for (const [start, end] of ranges) {
            sessions.push({ day: pendingDay, start, end, weekMask });
          }
        }
        pendingWeekMask = null;
        pendingDay = 0;
      }
    }
    return dedupeSessions(sessions);
  }

  function* rangesIn(list) {
    for (const [, from, to = from] of list.matchAll(/(\d+)(?:\s*-\s*(\d+))?/g)) {
      const start = Number(from);
      const end = Number(to);
      if (start >= 1 && end >= start && end <= 30) {
        yield [start, end];
      }
    }
  }

  function parseWeekMask(text) {
    let mask = null;
    for (const [, list, before, after] of text.matchAll(WEEK_RE)) {
      const parity = before || after;
      const allowed = parity === "单" ? ODD_WEEKS : parity === "双" ? EVEN_WEEKS : DEFAULT_WEEK_MASK;
      mask ??= 0;
      for (const [start, end] of rangesIn(list)) {
        mask |= buildWeekMask(start, end) & allowed;
      }
    }
    if (mask === null && /单周/.test(text)) return ODD_WEEKS;
    if (mask === null && /双周/.test(text)) return EVEN_WEEKS;
    return mask;
  }

  function parseSectionRanges(text) {
    const ranges = [];
    for (const [, list] of text.matchAll(SECTION_RE)) {
      for (const [start, end] of rangesIn(list)) {
        const previous = ranges.at(-1);
        if (previous && previous[1] + 1 === start) {
          previous[1] = end;
        } else {
          ranges.push([start, end]);
        }
      }
    }
    return ranges;
  }

  function buildWeekMask(start, end) {
    let mask = 0;
    for (let week = start; week <= end && week <= 30; week += 1) {
      mask |= 1 << (week - 1);
    }
    return mask;
  }

  function weekMaskLabel(mask) {
    if (!mask) return "";
    if (mask === DEFAULT_WEEK_MASK) return "每周";
    if (mask === ODD_WEEKS) return "单周";
    if (mask === EVEN_WEEKS) return "双周";
    const weeks = [];
    for (let week = 1; week <= 30; week += 1) {
      if (mask & (1 << (week - 1))) weeks.push(week);
    }
    if (weeks.length >= 3 && weeks.every((week, i) => week === weeks[0] + i * 2)) {
      return `${weeks[0]}-${weeks.at(-1)}周（${weeks[0] % 2 ? "单" : "双"}）`;
    }
    const ranges = [];
    for (let i = 0; i < weeks.length; i += 1) {
      const start = weeks[i];
      while (weeks[i + 1] === weeks[i] + 1) i += 1;
      ranges.push(start === weeks[i] ? `${start}周` : `${start}-${weeks[i]}周`);
    }
    return ranges.join("、");
  }

  // A mask without explicit bounds means "every week" (or odd/even
  // weeks), not a thirty-week semester.
  function termLength(mask) {
    if (!mask || mask === DEFAULT_WEEK_MASK || mask === ODD_WEEKS || mask === EVEN_WEEKS) return 17;
    return 32 - Math.clz32(mask);
  }

  function countBits(mask) {
    let count = 0;
    for (; mask; mask &= mask - 1) count++;
    return count;
  }

  function attendanceLabel(weekMask, termWeeks = 17) {
    if (!weekMask) return "";
    const length = Math.max(termLength(weekMask), Math.min(30, termWeeks || 17));
    const term = (1 << length) - 1;
    const mask = weekMask & term;
    if (!mask || mask === term) return "";
    const count = countBits(mask);
    if (count <= 4) return "仅 " + count + " 周";
    if (mask === (term & ODD_WEEKS)) return "单周";
    if (mask === (term & EVEN_WEEKS)) return "双周";
    const first = 1 + Math.log2(mask & -mask);
    const last = 32 - Math.clz32(mask);
    const half = Math.ceil(length / 2);
    if (last - first + 1 === count && count >= Math.floor(length / 2)) {
      if (first === 1 && last <= half) return "前半学期";
      if (last === length && first > length - half) return "后半学期";
    }
    return count <= half ? "仅 " + count + " 周" : "";
  }

  // Aggregate all meetings on a weekday before discounting it. Complementary
  // halves of a term on the same weekday still require a trip every week.
  function attendanceSummary(sessions, termWeeks = 0) {
    let length = Number.isInteger(termWeeks) && termWeeks > 0 && termWeeks <= 30 ? termWeeks : 17;
    const masks = new Uint32Array(7);
    for (const { day, weekMask } of sessions) {
      if (!Number.isInteger(day) || day < 1 || day > 7) continue;
      masks[day - 1] |= weekMask || DEFAULT_WEEK_MASK;
      length = Math.max(length, termLength(weekMask));
    }
    const term = (1 << length) - 1;
    const weeks = new Uint8Array(length);
    const days = Array.from(masks, (mask, index) => {
      for (let w = 0; w < length; w++) if (mask & (1 << w)) weeks[w] |= 1 << index;
      return { day: index + 1, count: countBits(mask & term) };
    });
    const { regularDays, weightedDays, peakDays } = weeklyStats(weeks);
    return { termWeeks: length, days, regularDays, averageDays: weightedDays, peakDays };
  }

  function dedupeSessions(sessions) {
    const seen = new Set();
    return sessions.filter((session) => {
      const key = sessionKey(session);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }

  function sessionKey(session) {
    return `${session.day}:${session.start}-${session.end}:${session.weekMask >>> 0}`;
  }

  function scheduleKey(sessions) {
    return sessions.map(sessionKey).sort().join("|");
  }

  function courseSessions(course) {
    return parseSchedule(course?.time, course?.weeks, course?.sections);
  }

  function compactTime(course) {
    const sessions = courseSessions(course);
    if (!sessions.length) {
      return normalize(course?.time || course?.sections || "");
    }
    const values = sessions
      .sort(compareSessions)
      .map((session) => `${DAY_LABELS[session.day]} ${session.start}${session.end === session.start ? "" : `-${session.end}`}节`);
    return [...new Set(values)].join("；");
  }

  function courseScheduleSignature(course) {
    return scheduleKey(courseSessions(course));
  }

  function matchesCategory(course, filterKey) {
    const category = normalize(course?.courseCategory || "").replace(/\s+/g, "");
    const nature = normalize(course?.courseNature || "").replace(/\s+/g, "");
    const rawText = normalize(course?.rawText || "").replace(/\s+/g, "");
    const isElective = /选修/.test(nature);
    const isRequired = /必修/.test(nature);

    if (filterKey === "public-elective" && /校公选/.test(`${category}${rawText}`)) {
      return true;
    }
    if (filterKey === "public-elective") {
      return /公共选修课?/.test(category) || (/公共/.test(category) && isElective) || /公共选修课/.test(rawText);
    }
    if (filterKey === "public-required") {
      return /公共必修课?/.test(category) || (/公共/.test(category) && isRequired) || /公共必修课/.test(rawText);
    }
    if (filterKey === "professional-elective") {
      return /专业选修课?/.test(category) || (/专业/.test(category) && isElective) || /专业选修课/.test(rawText);
    }
    if (filterKey === "professional-required") {
      return /专业必修课?/.test(category) || (/专业/.test(category) && isRequired) || /专业必修课/.test(rawText);
    }
    if (filterKey === "sports") {
      return /体育|体育课/.test(category) || /体育|体育课/.test(course?.courseName || "") || /体育|体育课/.test(rawText);
    }
    if (filterKey === "mooc") {
      return /mooc|慕课/i.test(category) || /mooc|慕课/i.test(course?.courseName || "") || /mooc|慕课/i.test(rawText);
    }
    return false;
  }

  function courseNameKey(name) {
    return normalize(name).toLocaleLowerCase("zh-CN");
  }

  function prepareCourseGroups(courses, distinguishTeachers = false) {
    const grouped = new Map();
    const namesWithInvalidTimes = new Map();
    for (const original of courses || []) {
      const courseName = normalize(original?.courseName || "");
      if (!courseName) {
        continue;
      }
      const key = courseNameKey(courseName);
      const sessions = courseSessions(original).sort(compareSessions);
      if (!sessions.length) {
        namesWithInvalidTimes.set(key, courseName);
        continue;
      }
      if (!grouped.has(key)) {
        grouped.set(key, { courseName, options: new Map() });
      }
      const group = grouped.get(key);
      const signature = scheduleKey(sessions);
      // Separate numbered sections even if teachers share the same time slot.
      const optionKey = JSON.stringify([
        signature, normalize(original.courseNumber), normalize(original.courseTotalNumber), normalize(original.classNumber),
        // Without class IDs only the teacher identifies the preferred choice.
        distinguishTeachers && !normalize(original.classNumber) ? normalize(original.teacher) : "",
        creditValue(original.credits)
      ]);
      const option = group.options.get(optionKey);
      if (option) {
        option.course.teacher = mergeText(option.course.teacher, original.teacher);
        option.course.source = mergeText(option.course.source, original.source);
        option.course.rawText = mergeRawText(option.course.rawText, original.rawText);
      } else {
        group.options.set(optionKey, {
          course: { ...original, courseName },
          sessions,
          signature
        });
      }
    }

    return {
      groups: [...grouped.values()]
        .map((group) => ({ courseName: group.courseName, options: [...group.options.values()] }))
        .filter((group) => group.options.length)
        .sort((a, b) => a.options.length - b.options.length || a.courseName.localeCompare(b.courseName, "zh-CN")),
      skipped: [...namesWithInvalidTimes].filter(([key]) => !grouped.has(key)).map(([, name]) => name)
    };
  }

  // A preferred teacher changes the score, even for a class in the same
  // slot. Keep all classes of equal cost together to bound the search.
  function groupEquivalentOptions(group, requireCredits, flex) {
    const slots = new Map();
    for (const option of group.options) {
      const credits = creditValue(option.course.credits);
      if (requireCredits && credits === null) continue;
      const preferred = Boolean(flex?.preferTeachers.size && normalize(option.course.teacher)
        .split(/[、,，/;；|]+|(?<=\p{Script=Han})\s+(?=\p{Script=Han})/u)
        .some(name => flex.preferTeachers.has(courseNameKey(name))));
      const key = `${option.signature}:${credits}:${preferred}`;
      if (!slots.has(key)) slots.set(key, { ...option, preferred, credits: credits ?? 0, classes: [] });
      slots.get(key).classes.push(option.course);
    }
    return { ...group, options: [...slots.values()] };
  }

  function* classCombinations(options, spread) {
    const classes = options.map(option => option.classes);
    const positions = classes.map(() => 0);
    const order = classes.map((_, i) => i).reverse();
    // In a short submenu, rotate all courses with the largest class list.
    // For a fixed leading digit this only permutes each other list, so the
    // counter still visits every combination exactly once. The flat API
    // keeps its original rightmost-first order without rotation.
    if (spread) order.sort((a, b) => classes[b].length - classes[a].length);
    do {
      const offset = spread ? positions[order[0]] : 0;
      yield classes.map((choices, i) => {
        const position = i === order[0] ? positions[i] : positions[i] + offset;
        return choices[position % choices.length];
      });
      for (const i of order) {
        if (++positions[i] < classes[i].length) break;
        positions[i] = 0;
      }
    } while (positions.some(Boolean));
  }

  function* expandCandidates(candidates, spread = false) {
    for (const { options, metrics, skippedCourses } of candidates) {
      const sorted = [...options].sort((a, b) => compareSessions(a.sessions[0], b.sessions[0]));
      for (const courses of classCombinations(sorted, spread)) yield { courses, metrics, skippedCourses };
    }
  }

  function addPlan(plans, variant, strategy) {
    const id = plans.length + 1;
    const { metrics } = variant;
    plans.push({ id, ...variant, label: buildPlanLabel(id, metrics, strategy, metrics.score) });
  }

  function generatePlans(courses, strategy = "compact", maxPlans = 8, constraints = {}) {
    const { candidates = [], ...result } = searchCandidates(courses, strategy, constraints);
    const limit = Math.max(1, Math.floor(maxPlans) || 1);
    for (const variant of expandCandidates(candidates)) {
      addPlan(result.plans, variant, strategy);
      if (result.plans.length === limit) break;
    }
    return result;
  }

  // Visit distinct course selections in rank order before returning more
  // teachers for any one selection. Never materialize a Cartesian product.
  function* balancedVariants(layout) {
    const selections = new Map();
    for (const candidate of layout) {
      if (!selections.has(candidate.names)) selections.set(candidate.names, []);
      selections.get(candidate.names).push(candidate);
    }
    let streams = [...selections.values()].map(selection => expandCandidates(selection, true));
    while (streams.length) {
      const remaining = [];
      for (const stream of streams) {
        const next = stream.next();
        if (!next.done) {
          yield next.value;
          remaining.push(stream);
        }
      }
      streams = remaining;
    }
  }

  function* layoutVariants(layout) {
    if (layout[0].metrics.flexScore === undefined) {
      yield* balancedVariants(layout);
      return;
    }
    // Rotate courses within each score tier so a lower-scored teacher
    // cannot displace the other preferred classes in a short submenu.
    for (let start = 0; start < layout.length;) {
      const { selectedCount, flexScore } = layout[start].metrics;
      let end = start + 1;
      while (end < layout.length && layout[end].metrics.selectedCount === selectedCount &&
        layout[end].metrics.flexScore === flexScore) end++;
      yield* balancedVariants(layout.slice(start, end));
      start = end;
    }
  }

  function generateLayouts(courses, strategy = "compact", maxLayouts = 8, constraints = {}, maxVariants = 24) {
    const { candidates = [], ...result } = searchCandidates(courses, strategy, constraints);
    const layoutLimit = Math.max(1, Math.floor(maxLayouts) || 1);
    const variantLimit = Number.isFinite(maxVariants) ? Math.max(1, Math.floor(maxVariants)) : 24;
    const layouts = new Map();
    for (const candidate of candidates) {
      // Occupancy holds one week mask per weekday and period. Sort the
      // entries so course order, split meetings and teacher names don't
      // affect grouping. A single week difference still changes the key.
      const key = JSON.stringify([...candidate.occupancy].sort());
      if (!layouts.has(key)) {
        if (layouts.size === layoutLimit) continue;
        layouts.set(key, []);
      }
      layouts.get(key).push(candidate);
    }
    for (const [layoutIndex, layout] of [...layouts.values()].entries()) {
      const start = result.plans.length;
      for (const variant of layoutVariants(layout)) {
        const variantIndex = result.plans.length - start;
        // Read one extra variant to distinguish an exact fit from truncation.
        if (variantIndex === variantLimit) {
          for (let i = start; i < result.plans.length; i++) result.plans[i].truncated = true;
          break;
        }
        addPlan(result.plans, { ...variant, layoutIndex, variantIndex, truncated: false }, strategy);
      }
    }
    return result;
  }

  const FLEX_BOUNDS = {
    minCourses: [0, 200], maxCourses: [1, 200], maxDaily: [1, 30], maxConsecutive: [1, 30],
    maxGap: [0, 29], minBreak: [0, 7], maxEarlyDays: [0, 7], maxEveningDays: [0, 7]
  };
  const FLEX_LISTS = ["preferCourses", "preferTeachers", "preferSlots", "avoidSlots"];
  const validSlot = value => typeof value === "string" && /^[1-7]:([1-9]|[12]\d|30)$/.test(value);
  const validNames = names => Array.isArray(names) && names.every(name => typeof name === "string" && normalize(name));

  function prepareFlex(limits) {
    const input = limits.flex;
    if (input == null) return "";
    if (typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key =>
      !Object.hasOwn(FLEX_BOUNDS, key) && !FLEX_LISTS.includes(key) && key !== "groups"
    )) return "请检查自定义排课条件。";
    const flex = { ...input, groups: [] };
    for (const [key, [lo, hi]] of Object.entries(FLEX_BOUNDS)) {
      if (Object.hasOwn(input, key) && (!Number.isInteger(input[key]) || input[key] < lo || input[key] > hi)) {
        return "自定义排课的门数、节数或天数无效，请核对要求。";
      }
    }
    if (flex.minCourses > flex.maxCourses) return "最低课程门数不能高于最高门数。";
    for (const key of FLEX_LISTS) {
      const values = Object.hasOwn(input, key) ? input[key] : [];
      if (!validNames(values)) return "请检查偏好列表。";
      if (key.endsWith("Slots") && !values.every(validSlot)) return "请检查偏好时段的星期和节次。";
      flex[key] = new Set(values.map(courseNameKey));
    }
    for (const slot of flex.preferSlots) {
      if (flex.avoidSlots.has(slot)) return targetLabel(slot) + "同时要求优先和避开，请修改偏好。";
    }
    if (Object.hasOwn(input, "groups") && !Array.isArray(input.groups)) return "请检查课程组合。";
    for (const rule of input.groups || []) {
      if (!validNames(rule?.names) || !rule.names.length ||
        Object.keys(rule).some(key => !["names", "min", "max"].includes(key))) return "请检查课程组合的名称与门数。";
      const names = new Set(rule.names.map(courseNameKey));
      const { min = 0, max = names.size } = rule;
      if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || min > max || max > names.size) {
        return "请检查课程组合的门数范围。";
      }
      flex.groups.push({ names, min, max, remaining: 0 });
    }
    flex.daily = ["maxDaily", "maxConsecutive", "maxGap", "maxEarlyDays", "maxEveningDays"].some(key => key in flex);
    flex.scored = FLEX_LISTS.some(key => flex[key].size);
    limits.flex = flex;
    return "";
  }

  function quotaCount(state, quota) {
    let count = 0;
    for (const option of state.selected) if (quota.names.has(option.courseKey)) count++;
    return count;
  }

  function canMeetQuotas(state, group, flex, take) {
    const n = state.selected.length + take;
    if (n > flex.maxCourses || n + group.remaining < flex.minCourses) return false;
    for (const quota of group.quotas) {
      const count = quotaCount(state, quota) + take;
      if (count > quota.max || count + quota.remaining < quota.min) return false;
    }
    return true;
  }

  function searchCandidates(courses, strategy, constraints) {
    const prepared = prepareCourseGroups(courses, Boolean(constraints.flex?.preferTeachers?.length));
    const totalGroups = prepared.groups.length + prepared.skipped.length;
    const result = { plans: [], skipped: prepared.skipped, groupCount: totalGroups, constraints };
    const fail = (reason) => ({ ...result, reason });
    const min = creditBound(constraints.minCredits);
    const max = creditBound(constraints.maxCredits);
    if (min === null || max === null) return fail("请填写非负的学分数，或留空表示不限。");
    if (min !== undefined && max !== undefined && min > max) return fail("最低学分不能高于最高学分。");
    const requireCredits = min !== undefined || max !== undefined;
    const limits = { ...constraints, minCredits: min ?? 0, maxCredits: max ?? Infinity };
    const flexError = prepareFlex(limits);
    if (flexError) return fail(flexError);
    const { flex } = limits;
    const names = constraints.requiredCourseNames ?? [];
    if (!validNames(names)) {
      return fail("请检查必排课程名称。");
    }
    const missing = new Map(names.map((name) => [courseNameKey(name), normalize(name)]));
    const groups = prepared.groups.map((group) => {
      const key = courseNameKey(group.courseName);
      const choices = groupEquivalentOptions(group, requireCredits, flex);
      const quotas = flex?.groups.filter(rule => rule.names.has(key)) || [];
      // Resolve mandatory sets before unrelated electives fill the search.
      const priority = quotas.some(rule => rule.min > 0) ? 2 :
        flex?.preferCourses.has(key) || choices.options.some(option => option.preferred) ? 1 : 0;
      return { ...choices, key, quotas, priority, required: missing.delete(key) };
    }).sort((a, b) => Number(b.required) - Number(a.required) || b.priority - a.priority || a.options.length - b.options.length);
    if (missing.size) return fail(`必排课程「${missing.values().next().value}」缺少有效上课时间或不在候选中。`);
    if (!groups.length) return fail("没有可排课的教学班，请检查上课时间。");
    const unknown = groups.find((group) => group.required && !group.options.length);
    if (unknown) return fail(`必排课程「${unknown.courseName}」缺少有效学分，请核对学分或取消学分限制。`);
    const timeError = prepareTimeLimits(groups, limits);
    if (timeError) return fail(timeError);

    // Suffix bounds ignore clashes, so they only discard impossible totals.
    // Alternatives within one course contribute at most one class's credits.
    let availableCredits = 0;
    let mandatoryCredits = 0, availableCourses = 0;
    for (let i = groups.length - 1; i >= 0; i -= 1) {
      const group = groups[i];
      group.maxRemaining = availableCredits;
      group.minRemaining = mandatoryCredits;
      group.remaining = availableCourses;
      if (group.options.length) {
        availableCourses++;
        for (const quota of group.quotas) quota.remaining++;
      }
      const credits = group.options.map((option) => option.credits);
      availableCredits = addCredits(availableCredits, Math.max(0, ...credits));
      if (group.required) mandatoryCredits = addCredits(mandatoryCredits, Math.min(...credits));
    }
    if (mandatoryCredits > limits.maxCredits) return fail(`必排课程至少需要 ${mandatoryCredits} 学分，请提高最高学分或减少必排课。`);
    if (availableCredits < limits.minCredits) return fail(`候选课程最多 ${availableCredits} 学分，请加入更多课程或降低最低学分。`);
    if (availableCourses < flex?.minCourses) return fail(`满足时间和学分条件的候选只有 ${availableCourses} 门，请降低最低门数。`);
    if (groups.filter(group => group.required).length > flex?.maxCourses) return fail("必排课程超过了最高门数。");
    for (const quota of flex?.groups || []) {
      if (quota.remaining < quota.min || quota.min > flex.maxCourses) {
        return fail(`课程组合「${[...quota.names].join("、")}」无法选够 ${quota.min} 门，请检查候选课与数量限制。`);
      }
    }

    let states = [{ selected: [], skippedCourseNames: [], occupancy: new Map(), credits: 0, metrics: null,
      dayMode: limits.dayMode,
      periods: flex?.daily ? new Uint32Array(7 * limits.weekCount) : undefined,
      flexScore: flex?.scored ? 0 : undefined,
      weeks: new Uint8Array(limits.weekCount), dayMask: 0 }];
    for (const group of groups) {
      if (group.options.length) for (const quota of group.quotas) quota.remaining--;
      const canFinish = (credits) =>
        (min === undefined || addCredits(credits, group.maxRemaining) >= min)
        && (max === undefined || addCredits(credits, group.minRemaining) <= max);
      const next = [];
      for (const state of states) {
        if (!group.required && canFinish(state.credits) && (!flex || canMeetQuotas(state, group, flex, 0))) {
          next.push({ ...state, skippedCourseNames: [...state.skippedCourseNames, group.courseName] });
        }
        if (flex && !canMeetQuotas(state, group, flex, 1)) continue;
        for (const option of group.options) {
          const credits = addCredits(state.credits, option.credits);
          if (!canFinish(credits) || !isOptionAllowed(state, option, limits) || hasConflict(state.occupancy, option.sessions)) {
            continue;
          }
          const choice = addOption(state, option, credits, flex);
          if (choice) next.push(choice);
        }
      }
      // Once the last course that could fill a requested slot is past,
      // discard partial paths missing that slot before they fill the beam.
      const viable = group.due.length ? next.filter(state => covers(state, group.due)) : next;
      states = pruneStates(viable, strategy, limits);
      if (!states.length) break;
    }

    const candidates = states.filter((state) => meetsFinalConstraints(state, limits)).map((state) => {
      const metrics = measureState(state);
      const score = scorePlan(metrics, totalGroups, availableCredits);
      return {
        options: state.selected,
        occupancy: state.occupancy,
        names: state.selected.map((item) => item.course.courseName).join("|"),
        skippedCourses: [...new Set([...prepared.skipped, ...state.skippedCourseNames])],
        metrics: { ...metrics, ...describeWeeks(state), totalGroups, score }
      };
    });
    // Rank before truncating, so asking for one plan returns the top result.
    candidates.sort((left, right) => comparePlans(left, right, strategy));
    if (candidates.length) return { ...result, candidates };
    return fail(explainRequiredConflict(groups, limits) || (flex
      ? "未找到同时符合自定义要求和原排课限制的方案，请检查课程组合、节次和天数。"
      : limits.targets.length
      ? "无法同时满足指定的有课时段、学分和其他要求，请调整时间表或更换教学班。"
      : "未找到符合要求的方案，请检查必排课、学分和时间限制。"));
  }

  function covers(state, targets) {
    return targets.every(target => typeof target === "number"
      ? state.dayMask & (1 << (target - 1)) : state.occupancy.has(target));
  }

  function targetLabel(target) {
    const [day, section] = String(target).split(":");
    return DAY_LABELS[day] + (section ? `第 ${section} 节` : "");
  }

  function prepareTimeLimits(groups, limits) {
    for (const key of ["requiredDays", "freeDays", "requiredSlots", "freeSlots"]) {
      const entries = limits[key] ?? [];
      if (!Array.isArray(entries) || !entries.every(value => key.endsWith("Days")
        ? Number.isInteger(value) && value >= 1 && value <= 7
        : validSlot(value))) return "请检查指定的星期和节次。";
      limits[key] = [...new Set(entries)];
    }
    limits.targets = [...limits.requiredDays, ...limits.requiredSlots];
    limits.dayMode ??= "weekly";
    if (!["weekly", "weighted", "regular"].includes(limits.dayMode)) return "请检查天数统计方式。";
    limits.extraWeeks = Number(limits.extraWeeks ?? 0);
    if (!Number.isInteger(limits.extraWeeks) || limits.extraWeeks < 0 || limits.extraWeeks > 30) return "请检查允许超限的周数。";
    for (const target of limits.targets) {
      if (limits.freeDays.includes(Number(String(target)[0])) || limits.freeSlots.includes(target)) {
        return `${targetLabel(target)}同时要求有课和无课，请调整指定时间。`;
      }
    }

    // All candidate plans need the same denominator, even when the final
    // selection contains only courses in the first part of the semester.
    let weekCount = 17;
    for (const group of groups) {
      for (const option of group.options) {
        for (const { weekMask } of option.sessions) {
          weekCount = Math.max(weekCount, termLength(weekMask));
        }
      }
    }
    limits.weekCount = weekCount;
    const lastChance = new Map();
    for (const group of groups) {
      group.due = [];
      group.options = group.options.filter(option => {
        option.weeks = new Uint8Array(weekCount);
        const slots = new Set();
        option.dayMask = 0;
        for (const { day, start, end, weekMask } of option.sessions) {
          if (limits.freeDays.includes(day)) return false;
          const bit = 1 << (day - 1);
          option.dayMask |= bit;
          for (let w = 0; w < weekCount; w++) if (weekMask & (1 << w)) option.weeks[w] |= bit;
          for (let s = start; s <= end; s++) {
            const slot = day + ":" + s;
            if (limits.freeSlots.includes(slot)) return false;
            slots.add(slot);
          }
        }
        if (!isOptionAllowed({}, option, limits)) return false;
        if (limits.flex) prepareFlexOption(option, group.key, limits);
        for (const target of limits.targets) {
          if (typeof target === "number" ? option.dayMask & (1 << (target - 1)) : slots.has(target)) lastChance.set(target, group);
        }
        return true;
      });
      if (group.required && !group.options.length) return `必排课《${group.courseName}》与上课天数或时段要求不符，请调整时间限制。`;
    }
    for (const target of limits.targets) {
      if (!lastChance.has(target)) return `${targetLabel(target)}要求有课，但没有可用的教学班，请调整指定时间或增加候选。`;
      lastChance.get(target).due.push(target);
    }
    return "";
  }

  // Only name a pair when every eligible combination clashes, including
  // teaching weeks. A failed search alone cannot establish a time conflict.
  function explainRequiredConflict(groups, limits) {
    const required = [];
    for (const group of groups) {
      if (!group.required) continue;
      const choices = group.options.filter(option => isOptionAllowed({ occupancy: new Map() }, option, limits));
      if (!choices.length) return `必排课《${group.courseName}》与上课天数或时段要求不符，请调整自定义排课条件。`;
      for (const previous of required) {
        const overlap = choices.every(a => previous.choices.every(b => a.sessions.some(x => b.sessions.some(y =>
          x.day === y.day && x.start <= y.end && y.start <= x.end && (x.weekMask & y.weekMask)
        ))));
        if (overlap) return `必排课《${previous.name}》与《${group.courseName}》时间冲突，请换班或将其中一门改为备选。`;
      }
      required.push({ name: group.courseName, choices });
    }
    return "";
  }

  function isOptionAllowed(state, option, constraints) {
    const sessions = option.sessions || [];
    const hasEarly = sessions.some((session) => session.start <= 2);
    const hasEvening = sessions.some((session) => session.end >= 11);
    if (constraints.acceptEvening === false && hasEvening) {
      return false;
    }
    if (constraints.earlyPolicy === "forbid" && hasEarly) {
      return false;
    }
    if (constraints.eveningPolicy === "forbid" && hasEvening) {
      return false;
    }
    const maxDays = Number(constraints.maxDays || 0);
    if (maxDays > 0 && WEEK_PATTERNS[(state.dayMask || 0) | option.dayMask].count > maxDays) {
      if (constraints.dayMode === "regular") {
        return regularDayCount(option.weeks, state.weeks) <= maxDays;
      }
      if (constraints.dayMode === "weighted") {
        let visits = 0;
        for (let w = 0; w < option.weeks.length; w++) {
          visits += WEEK_PATTERNS[(state.weeks?.[w] || 0) | option.weeks[w]].count;
        }
        return visits <= maxDays * option.weeks.length;
      }
      let extra = 0;
      for (let w = 0; w < option.weeks.length; w++) {
        const pattern = (state.weeks?.[w] || 0) | option.weeks[w];
        if (WEEK_PATTERNS[pattern].count > maxDays && ++extra > constraints.extraWeeks) return false;
      }
    }
    return true;
  }

  function hasConflict(occupancy, sessions) {
    for (const session of sessions) {
      for (let section = session.start; section <= session.end; section += 1) {
        const occupiedWeeks = occupancy.get(`${session.day}:${section}`) || 0;
        if ((occupiedWeeks & session.weekMask) !== 0) {
          return true;
        }
      }
    }
    return false;
  }

  function prepareFlexOption(option, courseKey, { flex, weekCount }) {
    option.courseKey = courseKey;
    // One preferred course or teacher is worth one two-period weekly
    // meeting. Charge an avoided period only in weeks it actually occurs.
    option.flexScore = 2 * weekCount * (Number(flex.preferCourses.has(courseKey)) + Number(option.preferred));
    const slots = new Map();
    if (flex.daily) option.periods = new Map();
    for (const { day, start, end, weekMask } of option.sessions) {
      const weeks = weekMask & ((1 << weekCount) - 1);
      if (flex.daily) {
        const block = ((1 << (end - start + 1)) - 1) << (start - 1);
        for (let mask = weeks; mask; mask &= mask - 1) {
          const w = 31 - Math.clz32(mask & -mask);
          const index = w * 7 + day - 1;
          option.periods.set(index, (option.periods.get(index) || 0) | block);
        }
      }
      if (flex.preferSlots.size || flex.avoidSlots.size) {
        for (let s = start; s <= end; s++) {
          const key = day + ":" + s;
          slots.set(key, (slots.get(key) || 0) | weeks);
        }
      }
    }
    for (const [key, weeks] of slots) {
      if (flex.preferSlots.has(key)) option.flexScore += countBits(weeks);
      if (flex.avoidSlots.has(key)) option.flexScore -= countBits(weeks);
    }
  }

  function mergePeriods(previous, option, flex) {
    const periods = previous.slice();
    for (const [index, block] of option.periods) {
      periods[index] |= block;
      const mask = periods[index];
      if (flex.maxDaily && countBits(mask) > flex.maxDaily) return null;
      if (flex.maxConsecutive) {
        // Intersect neighbouring bits once per allowed period. A longer
        // uninterrupted run leaves at least one bit set.
        let run = mask;
        for (let n = 0; run && n < flex.maxConsecutive; n++) run &= run >>> 1;
        if (run) return null;
      }
    }
    if (flex.maxEarlyDays !== undefined || flex.maxEveningDays !== undefined) {
      for (let w = 0; w < option.weeks.length; w++) {
        if (!option.weeks[w]) continue;
        let early = 0, evening = 0;
        for (let day = 0; day < 7; day++) {
          const mask = periods[7 * w + day];
          if (mask & 3) early++;
          if (mask >>> 10) evening++;
        }
        if (early > flex.maxEarlyDays || evening > flex.maxEveningDays) return null;
      }
    }
    return periods;
  }

  // Gaps can be filled by a later course. Check them on finished plans,
  // never discard a partial timetable just because a bridge is missing.
  function gapsAllowed(periods, maxGap) {
    for (let mask of periods) {
      let last = 0;
      for (; mask; mask &= mask - 1) {
        const section = 32 - Math.clz32(mask & -mask);
        if (last && section - last - 1 > maxGap) return false;
        last = section;
      }
    }
    return true;
  }

  function keepsBreak(weeks, minimum, final) {
    const last = weeks.findLastIndex(Boolean);
    let active = 0;
    for (let w = 0; w < last; w++) {
      if (!weeks[w]) continue;
      if (breakLength(weeks, w, last) < minimum) return false;
      active++;
    }
    if (!final || last < 0) return true;
    const tail = WEEK_PATTERNS[weeks[last]];
    // There is no following teaching week at the end of the term. Bound
    // the final wrap by the free days in that week, not an empty week.
    return tail.longest >= minimum || (active > 0 && tail.suffix + tail.prefix >= minimum);
  }

  function addOption(state, option, credits, flex) {
    const periods = flex?.daily ? mergePeriods(state.periods, option, flex) : undefined;
    if (periods === null) return null;
    const weeks = state.weeks.slice();
    for (let w = 0; w < weeks.length; w++) weeks[w] |= option.weeks[w];
    if (flex?.minBreak && !keepsBreak(weeks, flex.minBreak, false)) return null;
    const occupancy = new Map(state.occupancy);
    for (const session of option.sessions) {
      for (let section = session.start; section <= session.end; section += 1) {
        const key = `${session.day}:${section}`;
        occupancy.set(key, (occupancy.get(key) || 0) | session.weekMask);
      }
    }
    return {
      selected: [...state.selected, option],
      skippedCourseNames: state.skippedCourseNames,
      credits,
      occupancy,
      periods,
      flexScore: flex?.scored ? state.flexScore + option.flexScore : undefined,
      dayMode: state.dayMode,
      weeks,
      dayMask: state.dayMask | option.dayMask,
      metrics: null
    };
  }

  function pruneStates(states, strategy, constraints) {
    // Options are already deduplicated within each group. Two choices can
    // occupy identical slots while assigning them to different classes.
    if (states.length <= MAX_BEAM_WIDTH) return states;
    const ranked = states
      .map((state) => ({
        state,
        meetsRequirements: meetsFinalConstraints(state, constraints),
        score: scoreTuple(measureState(state), strategy)
      }))
      .sort(compareScoredStates);
    const { flex } = constraints;
    if (constraints.minCredits > 0 || flex?.maxCourses || flex?.groups.length) {
      // A lower subtotal or a different set of remaining quota slots may
      // be the only way to meet a later mandatory course or credit target.
      const subtotals = new Set();
      const kept = new Set();
      for (const { state } of ranked) {
        const key = flex ? [state.credits, state.selected.length,
          ...flex.groups.map(rule => quotaCount(state, rule))].join("/") : state.credits;
        if (subtotals.has(key)) continue;
        subtotals.add(key);
        kept.add(state);
        if (kept.size === MAX_BEAM_WIDTH) break;
      }
      for (const { state } of ranked) {
        if (kept.size === MAX_BEAM_WIDTH) break;
        kept.add(state);
      }
      return [...kept];
    }
    return ranked.slice(0, MAX_BEAM_WIDTH).map((item) => item.state);
  }

  function meetsFinalConstraints(state, constraints) {
    if (!state.selected.length || state.credits < constraints.minCredits || state.credits > constraints.maxCredits) return false;
    if (!covers(state, constraints.targets)) return false;
    const { flex } = constraints;
    if (flex) {
      if (state.selected.length < flex.minCourses || state.selected.length > flex.maxCourses) return false;
      for (const rule of flex.groups) {
        const count = quotaCount(state, rule);
        if (count < rule.min || count > rule.max) return false;
      }
      if (flex.minBreak && !keepsBreak(state.weeks, flex.minBreak, true)) return false;
      if (flex.maxGap !== undefined && !gapsAllowed(state.periods, flex.maxGap)) return false;
    }
    const metrics = measureState(state);
    return (constraints.earlyPolicy !== "require" || metrics.earlySessions > 0)
      && (constraints.eveningPolicy !== "require" || metrics.eveningSessions > 0);
  }

  function compareScoredStates(a, b) {
    if (a.meetsRequirements !== b.meetsRequirements) return a.meetsRequirements ? -1 : 1;
    const left = a.score;
    const right = b.score;
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index]) {
        return left[index] - right[index];
      }
    }
    return 0;
  }

  function comparePlans(left, right, strategy) {
    const leftTuple = scoreTuple(left.metrics, strategy);
    const rightTuple = scoreTuple(right.metrics, strategy);
    for (let index = 0; index < Math.max(leftTuple.length, rightTuple.length); index += 1) {
      const difference = (leftTuple[index] || 0) - (rightTuple[index] || 0);
      if (difference !== 0) {
        return difference;
      }
    }
    return Number(right.metrics.score?.total || 0) - Number(left.metrics.score?.total || 0)
      || left.names.localeCompare(right.names, "zh-CN");
  }

  function rankedDays(metrics) {
    if (metrics.dayMode === "regular") return metrics.regularDays;
    if (metrics.dayMode === "weighted") return metrics.weightedDays;
    return metrics.classDays;
  }

  function scoreTuple(metrics, strategy) {
    const first = [-metrics.selectedCount];
    if (metrics.flexScore !== undefined) first.push(-metrics.flexScore);
    if (strategy === "max-courses") {
      return first;
    }
    const compact = [
      rankedDays(metrics),
      metrics.dayMode === "weekly" ? metrics.averageDays : metrics.weightedDays,
      -metrics.averageBreak,
      -Number(metrics.mondayAndFridayFree),
      -Number(metrics.tuesdayAndThursdayFree),
      -metrics.weekendConnectedFree,
      metrics.gaps,
      metrics.totalSpan,
      metrics.earlySessions
    ];
    if (strategy === "long-break") {
      return [...first, -metrics.averageBreak, compact[0], compact[1], metrics.peakDays, ...compact.slice(3)];
    }
    if (strategy === "no-early") {
      return [...first, metrics.earlySessions, metrics.earlySections, ...compact];
    }
    return [...first, ...compact];
  }

  function scorePlan(metrics, totalGroups, availableCredits = metrics.selectedCredits) {
    const days = !metrics.dayMode || metrics.dayMode === "weekly" ? metrics.averageDays ?? metrics.classDays : rankedDays(metrics);
    const classDaysScore = clampScore(100 - Math.max(0, days - 1) * 20);
    const courseCountScore = totalGroups > 0 ? clampScore((metrics.selectedCount / totalGroups) * 100) : 0;
    const creditsScore = availableCredits > 0 ? clampScore((metrics.selectedCredits / availableCredits) * 100) : 0;
    const earlyComfortScore = clampScore(
      100 - metrics.earlyStartDays * 18 - Math.max(0, metrics.earlySessions - metrics.earlyStartDays) * 3
        + Math.min(10, metrics.lateStartDays * 1.5)
    );
    const eveningScore = clampScore(100 - metrics.eveningDays * 15 - Math.max(0, metrics.eveningSessions - metrics.eveningDays) * 3);
    const densityScore = clampScore(metrics.density * 100);
    const total = classDaysScore * 0.35
      + courseCountScore * 0.25
      + creditsScore * 0.15
      + earlyComfortScore * 0.12
      + eveningScore * 0.08
      + densityScore * 0.05;
    return {
      total: Number(total.toFixed(1)),
      classDays: Number(classDaysScore.toFixed(1)),
      courseCount: Number(courseCountScore.toFixed(1)),
      credits: Number(creditsScore.toFixed(1)),
      earlyComfort: Number(earlyComfortScore.toFixed(1)),
      evening: Number(eveningScore.toFixed(1)),
      density: Number(densityScore.toFixed(1)),
      weights: { classDays: 35, courseCount: 25, credits: 15, earlyComfort: 12, evening: 8, density: 5 }
    };
  }

  function clampScore(value) {
    return Math.max(0, Math.min(100, Number(value) || 0));
  }

  // Join the end of this week only to the beginning of the actual next
  // week. Alternating schedules do not repeat across every Sunday.
  function breakLength(weeks, w, lastWeek) {
    const current = WEEK_PATTERNS[weeks[w]];
    const next = WEEK_PATTERNS[weeks[w + 1]];
    if (w >= lastWeek || !current.suffix || !next) return current.longest;
    return Math.max(current.longest, Math.min(7, current.suffix + next.prefix));
  }

  function regularDayCount(weeks, other) {
    const threshold = Math.ceil(weeks.length / 2);
    const counts = new Uint8Array(7);
    let regular = 0;
    for (let w = 0; w < weeks.length; w++) {
      for (let mask = weeks[w] | (other?.[w] || 0); mask; mask &= mask - 1) {
        const day = 31 - Math.clz32(mask & -mask);
        if (++counts[day] === threshold + 1) regular++;
      }
    }
    return regular;
  }

  function weeklyStats(weeks) {
    const histogram = new Uint8Array(8);
    // Blank weeks after teaching ends count towards the semester average,
    // but must not make the final weekend look like a recurring long break.
    const lastWeek = weeks.findLastIndex(Boolean);
    let active = 0, total = 0, peakDays = 0, classDays = 0, breaks = 0, complete = 0;
    for (let w = 0; w < weeks.length; w++) {
      if (!weeks[w]) continue;
      const current = WEEK_PATTERNS[weeks[w]];
      const count = current.count;
      active++;
      total += count;
      peakDays = Math.max(peakDays, count);
      histogram[count]++;
      if (histogram[count] > histogram[classDays] || (histogram[count] === histogram[classDays] && count > classDays)) classDays = count;
      // Compare complete week boundaries. A cut-off final Sunday shouldn't
      // penalize an otherwise identical run that continues into Monday.
      if (w < lastWeek || active === 1) {
        breaks += breakLength(weeks, w, lastWeek);
        complete++;
      }
    }
    return { classDays, peakDays, averageDays: total / (active || 1), averageBreak: breaks / (complete || 1),
      termWeeks: weeks.length, regularDays: regularDayCount(weeks), weightedDays: total / weeks.length };
  }

  function describeWeeks(state) {
    const dayCounts = new Map();
    const windows = new Map();
    const lastWeek = state.weeks.findLastIndex(Boolean);
    let first = 0, breakDays = 0, most = 0;
    for (const [w, pattern] of state.weeks.entries()) {
      if (!pattern) continue;
      const count = WEEK_PATTERNS[pattern].count;
      dayCounts.set(count, (dayCounts.get(count) || 0) | (1 << w));
      if (count !== state.metrics.classDays) continue;
      const { start, longest, suffix } = WEEK_PATTERNS[pattern];
      const length = breakLength(state.weeks, w, lastWeek);
      const from = length > longest ? 8 - suffix : start;
      const key = from * 8 + length;
      const times = (windows.get(key) || 0) + 1;
      windows.set(key, times);
      if (times > most || (times === most && length > breakDays)) {
        most = times;
        first = from;
        breakDays = length;
      }
    }
    const breakLabel = breakDays ? DAY_LABELS[first] +
      (breakDays > 1 ? "至" + DAY_LABELS[(first + breakDays - 2) % 7 + 1] : "") : "";
    return {
      daysLabel: dayCountLabel(state.metrics), breakDays, breakLabel,
      dayCounts: [...dayCounts].sort(([a], [b]) => a - b).map(([days, mask]) => ({ days, weeks: weekMaskLabel(mask) }))
    };
  }

  function dayCountLabel(metrics) {
    if (metrics.dayMode === "regular") return "常规日 " + metrics.regularDays;
    if (metrics.dayMode === "weighted") return "周均 " + Number(metrics.weightedDays.toFixed(2));
    return metrics.peakDays > metrics.classDays ? metrics.classDays + "/" + metrics.peakDays : String(metrics.classDays);
  }

  function measureState(state) {
    if (state.metrics) {
      return state.metrics;
    }
    const daySections = new Map();
    let earlySections = 0;
    for (const key of state.occupancy.keys()) {
      const [dayText, sectionText] = key.split(":");
      const day = Number(dayText);
      const section = Number(sectionText);
      if (!daySections.has(day)) {
        daySections.set(day, new Set());
      }
      daySections.get(day).add(section);
      if (section <= 2) {
        earlySections += 1;
      }
    }

    const weekdayDays = [...daySections.keys()].filter((day) => day >= 1 && day <= 5);
    const free = new Set([1, 2, 3, 4, 5].filter((day) => !daySections.has(day)));
    let gaps = 0;
    let totalSpan = 0;
    for (const sections of daySections.values()) {
      const values = [...sections].sort((a, b) => a - b);
      const span = values[values.length - 1] - values[0] + 1;
      totalSpan += span;
      gaps += span - values.length;
    }

    const earlySessions = state.selected.reduce(
      (count, option) => count + option.sessions.filter((session) => session.start <= 2).length,
      0
    );
    const earlyStartDays = [...daySections.entries()].filter(([, sections]) => [...sections].some((section) => section <= 2)).length;
    const eveningSessions = state.selected.reduce(
      (count, option) => count + option.sessions.filter((session) => session.end >= 11).length,
      0
    );
    const eveningDays = [...daySections.entries()].filter(([, sections]) => [...sections].some((section) => section >= 11)).length;
    const lateStartDays = [...daySections.values()].filter((sections) => Math.min(...sections) >= 3).length;
    const occupiedSections = [...daySections.values()].reduce((sum, sections) => sum + sections.size, 0);
    state.metrics = {
      selectedCount: state.selected.length,
      dayMode: state.dayMode,
      ...weeklyStats(state.weeks),
      freeWeekdays: 5 - weekdayDays.length,
      freeWeekdayNames: [...free].sort((a, b) => a - b).map((day) => DAY_LABELS[day]),
      mondayAndFridayFree: free.has(1) && free.has(5),
      tuesdayAndThursdayFree: free.has(2) && free.has(4),
      weekendConnectedFree: Number(free.has(1)) + Number(free.has(5)),
      gaps,
      totalSpan,
      earlySessions,
      earlySections,
      earlyStartDays,
      eveningSessions,
      eveningDays,
      lateStartDays,
      occupiedSections,
      selectedCredits: state.credits,
      density: totalSpan > 0 ? occupiedSections / totalSpan : 0
    };
    if (state.flexScore !== undefined) state.metrics.flexScore = state.flexScore;
    return state.metrics;
  }

  function creditValue(value) {
    if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
    if (typeof value !== "string") return null;
    const match = value.normalize("NFKC").trim().match(/^(?:学分\s*:?\s*)?(\d+(?:\.\d+)?|\.\d+)\s*(?:学分)?$/);
    const number = match ? Number(match[1]) : NaN;
    return Number.isFinite(number) ? number : null;
  }

  function creditBound(value) {
    if (value == null || (typeof value === "string" && !value.trim())) return undefined;
    return creditValue(value);
  }

  function addCredits(left, right) {
    // Keep decimal totals such as 0.1 + 0.2 equal to their input bounds.
    const sum = left + right;
    return Number.isInteger(sum) ? sum : Number(sum.toPrecision(15));
  }

  function buildPlanLabel(index, metrics, strategy, score = null) {
    const early = strategy === "no-early" ? `，早课 ${metrics.earlySessions}` : "";
    const suffix = ` · ${dayCountLabel(metrics)} 天上课${early}`;
    const freeDays = metrics.freeWeekdayNames?.length ? metrics.freeWeekdayNames.join("、") : "无工作日";
    const scoreText = score ? ` · 综合 ${score.total} 分` : "";
    return `方案 ${index} · 选 ${metrics.selectedCount} 门 · 无课：${freeDays}${suffix}${scoreText}`;
  }

  function compareSessions(a, b) {
    return a.day - b.day || a.start - b.start || a.end - b.end || (a.weekMask >>> 0) - (b.weekMask >>> 0);
  }

  function mergeText(left, right) {
    const values = [...normalize(left).split(/[、,，/]+/), ...normalize(right).split(/[、,，/]+/)].filter(Boolean);
    return [...new Set(values)].join("、");
  }

  function mergeRawText(left, right) {
    return [...new Set([left, right].map(normalize).filter(Boolean))].join("\n---\n");
  }

  function normalize(value) {
    return String(value || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  }

  const api = {
    attendanceLabel,
    attendanceSummary,
    compactTime,
    courseNameKey,
    creditValue,
    courseScheduleSignature,
    generateLayouts,
    generatePlans,
    matchesCategory,
    parseSchedule,
    prepareCourseGroups,
    scorePlan,
    weekMaskLabel
  };

  globalThis.CourseScheduler = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
