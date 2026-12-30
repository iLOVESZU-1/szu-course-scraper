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

  function prepareCourseGroups(courses) {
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

  // Class numbers matter to the user but not to conflicts or scores. Search
  // each equivalent slot once so a large class cannot fill the entire beam.
  function groupEquivalentOptions(group, requireCredits) {
    const slots = new Map();
    for (const option of group.options) {
      const credits = creditValue(option.course.credits);
      if (requireCredits && credits === null) continue;
      const key = `${option.signature}:${credits}`;
      if (!slots.has(key)) slots.set(key, { ...option, credits: credits ?? 0, classes: [] });
      slots.get(key).classes.push(option.course);
    }
    return { ...group, options: [...slots.values()] };
  }

  function* classCombinations(options, index = 0) {
    if (index === options.length) {
      yield [];
      return;
    }
    for (const course of options[index].classes) {
      for (const rest of classCombinations(options, index + 1)) {
        yield [course, ...rest];
      }
    }
  }

  function generatePlans(courses, strategy = "compact", maxPlans = 8, constraints = {}) {
    const prepared = prepareCourseGroups(courses);
    const totalGroups = prepared.groups.length + prepared.skipped.length;
    const result = { plans: [], skipped: prepared.skipped, groupCount: totalGroups, constraints };
    const fail = (reason) => ({ ...result, reason });
    const min = creditBound(constraints.minCredits);
    const max = creditBound(constraints.maxCredits);
    if (min === null || max === null) return fail("请填写非负的学分数，或留空表示不限。");
    if (min !== undefined && max !== undefined && min > max) return fail("最低学分不能高于最高学分。");
    const requireCredits = min !== undefined || max !== undefined;
    const limits = { ...constraints, minCredits: min ?? 0, maxCredits: max ?? Infinity };
    const names = constraints.requiredCourseNames ?? [];
    if (!Array.isArray(names) || names.some((name) => typeof name !== "string" || !normalize(name))) {
      return fail("请检查必排课程名称。");
    }
    const missing = new Map(names.map((name) => [courseNameKey(name), normalize(name)]));
    const groups = prepared.groups.map((group) => ({
      ...groupEquivalentOptions(group, requireCredits),
      required: missing.delete(courseNameKey(group.courseName))
    })).sort((a, b) => Number(b.required) - Number(a.required) || a.options.length - b.options.length);
    if (missing.size) return fail(`必排课程「${missing.values().next().value}」缺少有效上课时间或不在候选中。`);
    if (!groups.length) return fail("没有可排课的教学班，请检查上课时间。");
    const unknown = groups.find((group) => group.required && !group.options.length);
    if (unknown) return fail(`必排课程「${unknown.courseName}」缺少有效学分，请核对学分或取消学分限制。`);

    // Suffix bounds ignore clashes, so they only discard impossible totals.
    // Alternatives within one course contribute at most one class's credits.
    let availableCredits = 0;
    let mandatoryCredits = 0;
    for (let i = groups.length - 1; i >= 0; i -= 1) {
      const group = groups[i];
      group.maxRemaining = availableCredits;
      group.minRemaining = mandatoryCredits;
      const credits = group.options.map((option) => option.credits);
      availableCredits = addCredits(availableCredits, Math.max(0, ...credits));
      if (group.required) mandatoryCredits = addCredits(mandatoryCredits, Math.min(...credits));
    }
    if (mandatoryCredits > limits.maxCredits) return fail(`必排课程至少需要 ${mandatoryCredits} 学分，请提高最高学分或减少必排课。`);
    if (availableCredits < limits.minCredits) return fail(`候选课程最多 ${availableCredits} 学分，请加入更多课程或降低最低学分。`);

    let states = [{ selected: [], skippedCourseNames: [], occupancy: new Map(), credits: 0, metrics: null }];
    for (const group of groups) {
      const canFinish = (credits) =>
        (min === undefined || addCredits(credits, group.maxRemaining) >= min)
        && (max === undefined || addCredits(credits, group.minRemaining) <= max);
      const next = [];
      for (const state of states) {
        if (!group.required && canFinish(state.credits)) {
          next.push({ ...state, skippedCourseNames: [...state.skippedCourseNames, group.courseName] });
        }
        for (const option of group.options) {
          const credits = addCredits(state.credits, option.credits);
          if (!canFinish(credits) || !isOptionAllowed(state, option, limits) || hasConflict(state.occupancy, option.sessions)) {
            continue;
          }
          next.push(addOption(state, option, credits));
        }
      }
      states = pruneStates(next, strategy, limits);
      if (!states.length) break;
    }

    const candidates = states.filter((state) => meetsFinalConstraints(state, limits)).map((state) => {
      const metrics = measureState(state);
      const score = scorePlan(metrics, totalGroups, availableCredits);
      return {
        options: state.selected,
        names: state.selected.map((item) => item.course.courseName).join("|"),
        skippedCourses: [...new Set([...prepared.skipped, ...state.skippedCourseNames])],
        metrics: { ...metrics, totalGroups, score }
      };
    });
    // Rank before truncating, so asking for one plan returns the top result.
    candidates.sort((left, right) => comparePlans(left, right, strategy));
    const plans = result.plans;
    const limit = Math.max(1, Math.floor(maxPlans) || 1);
    for (const { options, metrics, skippedCourses } of candidates) {
      const sorted = [...options].sort((a, b) => compareSessions(a.sessions[0], b.sessions[0]));
      for (const courses of classCombinations(sorted)) {
        const id = plans.length + 1;
        plans.push({ id, courses, skippedCourses, metrics, label: buildPlanLabel(id, metrics, strategy, metrics.score) });
        if (plans.length === limit) break;
      }
      if (plans.length === limit) break;
    }

    if (plans.length) return result;
    return fail(explainRequiredConflict(groups, limits) || "未找到符合要求的方案，请检查必排课、学分和时间限制。");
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
    if (maxDays > 0) {
      const days = new Set();
      for (const key of state.occupancy.keys()) {
        days.add(Number(String(key).split(":")[0]));
      }
      for (const session of sessions) {
        days.add(session.day);
      }
      if (days.size > maxDays) {
        return false;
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

  function addOption(state, option, credits) {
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
    if (constraints.minCredits > 0) {
      // A low-count subtotal may be the only way to hit an exact credit
      // target later. Reserve one path per subtotal before filling by rank.
      const subtotals = new Set();
      const kept = new Set();
      for (const { state } of ranked) {
        if (subtotals.has(state.credits)) continue;
        subtotals.add(state.credits);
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

  function scoreTuple(metrics, strategy) {
    if (strategy === "max-courses") {
      return [-metrics.selectedCount];
    }
    const compact = [
      -metrics.selectedCount,
      metrics.classDays,
      -Number(metrics.mondayAndFridayFree),
      -Number(metrics.tuesdayAndThursdayFree),
      -metrics.weekendConnectedFree,
      metrics.gaps,
      metrics.totalSpan,
      metrics.earlySessions
    ];
    if (strategy === "no-early") {
      return [-metrics.selectedCount, metrics.earlySessions, metrics.earlySections, ...compact.slice(1)];
    }
    return compact;
  }

  function scorePlan(metrics, totalGroups, availableCredits = metrics.selectedCredits) {
    const classDaysScore = clampScore(100 - Math.max(0, metrics.classDays - 1) * 20);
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
      classDays: daySections.size,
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
    const suffix = ` · ${metrics.classDays} 天上课${early}`;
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
    compactTime,
    courseNameKey,
    creditValue,
    courseScheduleSignature,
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
