// The scheduler offers one teaching class per course name. Use the same
// normalization here, and a full course key for an explicitly pinned class.
const ruleKey = CourseScheduler.courseNameKey;

function rulesKey() {
  return "courseScraper:rules:" + state.currentHost;
}

function loadRules(data = {}) {
  state.rules = new Map();
  for (const item of data.rules || []) {
    if (item?.name && ["required", "blocked"].includes(item.mode)) state.rules.set(ruleKey(item.name), item);
  }
  state.manualCourses = data.manualCourses || [];
  state.openRule = "";
  els.minCredits.value = data.minCredits ?? "";
  els.maxCredits.value = data.maxCredits ?? "";
  els.ruleSearch.value = "";
  els.ruleFilter.value = "all";
}

function persistRules() {
  return storageSet({ [rulesKey()]: {
    rules: [...state.rules.values()],
    manualCourses: state.manualCourses,
    minCredits: els.minCredits.value,
    maxCredits: els.maxCredits.value
  } });
}

function readCreditBounds() {
  const inputs = [els.minCredits, els.maxCredits];
  const [minCredits, maxCredits] = inputs.map(input => input.value === "" ? null : Number(input.value));
  const inverted = minCredits !== null && maxCredits !== null && minCredits > maxCredits;
  const bad = inputs.some(input => !input.validity.valid);
  for (const input of inputs) input.setAttribute("aria-invalid", String(inverted || !input.validity.valid));
  const error = bad ? "学分须为非负数，留空表示不限。" : inverted ? "最低学分不能高于最高学分。" : "";
  const label = minCredits === null
    ? (maxCredits === null ? "" : "≤ " + maxCredits)
    : maxCredits === null ? "≥ " + minCredits : minCredits === maxCredits ? String(minCredits) : minCredits + "–" + maxCredits;
  return { minCredits, maxCredits, error, label: label && label + " 学分" };
}

function requirements() {
  return [...state.rules.values()].filter(rule => rule.mode === "required");
}

function courseAllowed(course) {
  const rule = state.rules.get(ruleKey(course.courseName));
  if (rule?.mode === "blocked" || !allowedCategory(course)) return false;
  const key = courseKey(course);
  return !state.deletedCourseKeys.has(key) && (!rule?.pin || rule.pin === key);
}

function ruleProblem(candidates, bounds = readCreditBounds()) {
  if (bounds.error) return bounds.error;
  const required = requirements();
  if (!required.length) return "";
  const byName = new Map();
  for (const course of candidates) {
    const key = ruleKey(course.courseName);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(course);
  }
  for (const { name, pin } of required) {
    const options = byName.get(ruleKey(name));
    if (!options?.length) return "《" + name + "》" + (pin ? "指定的班不可用，请重新指定或解除指定。" : "没有可用的班，请检查勾选、屏蔽和读取结果。");
    if (!options.some(course => sessionsFor(course).length)) return "必排课程《" + name + "》缺少有效时间，请检查课程。";
  }
  return "";
}

function updateRuleSummary(candidates) {
  const required = requirements().length;
  const blocked = state.rules.size - required;
  const bounds = readCreditBounds();
  const { label } = bounds;
  const badges = [required && "必排 " + required, blocked && "屏蔽 " + blocked, label].filter(Boolean);
  els.editRules.textContent = badges.length ? badges.join(" · ") + "  ›" : "设置必排、屏蔽与学分  ›";
  const summary = ["必排 " + required + " 门", "屏蔽 " + blocked + " 门"];
  if (state.deletedCourseKeys.size) summary.push("另屏蔽 " + state.deletedCourseKeys.size + " 个班");
  els.ruleSummary.textContent = summary.join(" · ");
  const problem = ruleProblem(candidates, bounds);
  els.ruleHint.textContent = problem || (label ? "目标 " + label + "，所有方案均须满足" : "展开课程可指定或屏蔽教学班");
  els.ruleHint.classList.toggle("warn", Boolean(problem));
  els.ruleHint.title = els.ruleHint.textContent;
  els.goPlan.disabled = !state.ready || state.busy || Boolean(problem) || !candidates.length;
  els.clearCredits.disabled = !state.ready || state.busy || (!label && !bounds.error);
  return problem;
}

function ruleChanged(message, changedClasses = false) {
  if (changedClasses) storageSet({ [deletedCoursesKeyForHost(state.currentHost)]: [...state.deletedCourseKeys] });
  persistRules();
  invalidatePlans();
  renderCourseGroups();
  renderCurrentView();
  const problem = ruleProblem(getCandidateCourses());
  setStatus(problem || message, problem ? "warn" : "ok");
}

function setRule(name, mode, pin) {
  const key = ruleKey(name);
  if (mode === "optional") state.rules.delete(key);
  else state.rules.set(key, { name, mode, pin });
  if (pin) state.deletedCourseKeys.delete(pin);
  const verb = pin ? "已指定教学班" : { optional: "已设为备选", required: "已设为必排", blocked: "已屏蔽整门课" }[mode];
  ruleChanged(verb + " · " + name, Boolean(pin));
}

function manualEditor(original) {
  if (!state.ready || state.busy) return;
  ManualCourse.open({
    course: original,
    onSave(course) {
      const key = ruleKey(course.courseName);
      if (state.manualCourses.some(other => other !== original && ruleKey(other.courseName) === key)) {
        return "已有同名手动课程，请编辑原课程并添加上课时间。";
      }
      const existing = state.manualCourses.indexOf(original);
      if (existing !== -1) {
        const oldKey = ruleKey(original.courseName);
        if (state.rules.get(oldKey)?.pin === courseKey(original)) state.rules.delete(oldKey);
        state.deletedCourseKeys.delete(courseKey(original));
        state.manualCourses[existing] = course;
      } else {
        state.manualCourses.push(course);
      }
      state.openRule = key;
      els.ruleFilter.value = "all";
      els.ruleSearch.value = "";
      setRule(course.courseName, "required", courseKey(course));
      els.ruleList.scrollTop = 0;
      if (!ruleProblem(getCandidateCourses())) setStatus("已加入本地课表要求，默认必排。可改为备选或屏蔽。", "ok");
    }
  });
}

function removeManual(course) {
  confirmClear("移除手动课程", "将从本地清单移除《" + course.courseName + "》及其上课时间。", () => {
    const key = ruleKey(course.courseName);
    state.manualCourses = state.manualCourses.filter(item => item !== course);
    if (!getInScopeCourses().some(item => ruleKey(item.courseName) === key) || state.rules.get(key)?.pin === courseKey(course)) {
      state.rules.delete(key);
    }
    state.deletedCourseKeys.delete(courseKey(course));
    ruleChanged("已移除手动课程", true);
  }, "确认移除");
}

function ruleElement(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text) el.textContent = text;
  return el;
}

function ruleButton(className, text, label, action) {
  const button = ruleElement("button", className, text);
  button.setAttribute("aria-label", label);
  button.disabled = state.busy || !state.ready;
  button.addEventListener("click", () => {
    if (state.ready && !state.busy) action();
  });
  return button;
}

function ruleInfo(title, description) {
  const info = ruleElement("span", "rule-info");
  info.append(ruleElement("strong", "", title), ruleElement("small", "", description));
  return info;
}

function renderRuleClass(course, rule) {
  const line = ruleElement("div", "rule-class");
  const key = courseKey(course);
  const pinned = key === rule?.pin;
  const excluded = state.deletedCourseKeys.has(key);
  const manual = state.manualCourses.includes(course);
  const label = (manual ? "手动 · " : "") + (teacherLabel(course) || course.courseNumber || "教师待定");
  const name = course.courseName + " " + label;
  const note = !allowedCategory(course) ? "类别已排除" : excluded ? "已屏蔽" : pinned ? "已指定" : "";
  line.append(ruleInfo([label, note].filter(Boolean).join(" · "), timeLabel(course)));
  if (manual) {
    line.append(ruleButton("link edit-manual", "编辑", "编辑 " + name, () => manualEditor(course)),
      ruleButton("link danger remove-manual", "移除", "移除 " + name, () => removeManual(course)));
  }
  const pin = ruleButton("pin-class", pinned ? "解除指定" : "指定此班", (pinned ? "解除指定 " : "指定必排 ") + name,
    () => setRule(course.courseName, "required", pinned ? undefined : key));
  pin.setAttribute("aria-pressed", String(pinned));
  pin.title = pinned ? "解除班级限制，保留整门课必排" : "设为必排并只考虑这个教学班";
  line.append(pin);
  if (!pinned) {
    line.append(ruleButton("toggle-class link" + (excluded ? "" : " danger"), excluded ? "恢复" : "屏蔽",
      (excluded ? "恢复教学班 " : "屏蔽教学班 ") + name, () => {
        if (excluded) state.deletedCourseKeys.delete(key);
        else state.deletedCourseKeys.add(key);
        ruleChanged((excluded ? "已恢复 " : "已屏蔽 ") + name, true);
      }));
  }
  return line;
}

function renderRuleItem({ name, courses, rule, manual, excluded }) {
  const key = ruleKey(name);
  const mode = rule?.mode || "optional";
  const expanded = state.openRule === key;
  const item = ruleElement("div", "rule-item");
  item.dataset.state = mode;
  const head = ruleElement("div", "rule-head");
  const expand = ruleButton("rule-expand", "", name + " 的教学班", () => {
    state.openRule = expanded ? "" : key;
    renderRules();
    const target = els.ruleList.querySelector('[aria-expanded=true]');
    if (target && typeof target.scrollIntoView === "function") target.scrollIntoView({ block: "nearest" });
  });
  expand.setAttribute("aria-expanded", String(expanded));
  const options = courses.filter(courseAllowed);
  const pin = rule?.pin && courses.find(course => courseKey(course) === rule.pin);
  const known = courses.some(course => CourseScheduler.creditValue(course.credits) !== null);
  const subtitle = [manual && "手动", courses.length && (known ? formatCredits(totalCredits(courses)) + " 学分" : "学分待定"),
    !courses.length ? "未在候选中" : rule?.pin ? pin ? (teacherLabel(pin) ? "指定 " + teacherLabel(pin) : "已指定班级") : "指定班已失效"
      : mode === "blocked" ? courses.length + " 个班已屏蔽" : options.length + "/" + courses.length + " 班可用",
    excluded && mode !== "blocked" && "已屏蔽 " + excluded + " 班"].filter(Boolean);
  expand.append(ruleInfo(name, subtitle.join(" · ")));
  const modes = ruleElement("div", "rule-modes");
  for (const [value, title] of [["optional", "备选"], ["required", "必排"], ["blocked", "屏蔽"]]) {
    const button = ruleButton("", title, name + " 设为" + title, () => {
      if (value !== mode) setRule(name, value);
      else if (rule?.pin) expand.click();
    });
    button.dataset.mode = value;
    button.setAttribute("aria-pressed", String(value === mode));
    if (value === "required" && rule?.pin) button.title = "查看指定教学班";
    modes.append(button);
  }
  head.append(expand, modes);
  item.append(head);
  if (expanded) {
    const classes = ruleElement("div", "rule-classes");
    if (!courses.length || (rule?.pin && !pin)) {
      classes.append(ruleElement("p", "unavailable", "请在课程库勾选并读取教学班，或改为备选以解除要求。"));
    }
    for (const course of courses) classes.append(renderRuleClass(course, rule));
    item.append(classes);
  }
  return item;
}

function renderRules() {
  if (els.rules.hidden) return;
  const groups = new Map();
  const query = normalized(els.ruleSearch.value);
  const filter = els.ruleFilter.value;
  for (const course of getInScopeCourses()) {
    const key = ruleKey(course.courseName);
    if (!groups.has(key)) groups.set(key, { name: course.courseName, courses: [], rule: state.rules.get(key) });
    groups.get(key).courses.push(course);
  }
  for (const [key, rule] of state.rules) {
    if (!groups.has(key)) groups.set(key, { name: rule.name, rule, courses: [] });
  }
  const nodes = [];
  for (const group of groups.values()) {
    const { name, courses, rule } = group;
    if (query && !normalized(name).includes(query) &&
      !courses.some(c => [c.courseNumber, c.courseTotalNumber, c.teacher, c.classNumber].some(v => normalized(v).includes(query)))) continue;
    group.manual = courses.some(course => state.manualCourses.includes(course));
    group.excluded = courses.filter(course => state.deletedCourseKeys.has(courseKey(course))).length;
    if (filter === "required" && rule?.mode !== "required") continue;
    if (filter === "blocked" && rule?.mode !== "blocked" && !group.excluded) continue;
    if (filter === "manual" && !group.manual) continue;
    nodes.push(renderRuleItem(group));
  }
  if (!nodes.length) nodes.push(ruleElement("div", "empty", groups.size ? "没有匹配的课程" : "从课程库获取教学班，或点击「手动加课」补充课程。"));
  els.ruleList.replaceChildren(...nodes);
}

function bindRules() {
  els.ruleSearch.addEventListener("input", renderRules);
  els.ruleFilter.addEventListener("change", renderRules);
  els.addCourse.addEventListener("click", () => manualEditor());
  els.goPlan.addEventListener("click", () => openPanel("planner"));
  els.editRules.addEventListener("click", () => openPanel("rules"));
  function updateBounds() {
    if (!state.ready || state.busy) return;
    const { label } = readCreditBounds();
    persistRules();
    if (state.planResult) {
      invalidatePlans();
      renderCurrentView();
    } else {
      setBusy(false);
    }
    const problem = ruleProblem(getCandidateCourses());
    setStatus(problem || (label ? "学分要求已更新为 " + label : "已取消学分限制"), problem ? "warn" : "ok");
  }
  for (const field of [els.minCredits, els.maxCredits]) field.addEventListener("input", updateBounds);
  els.clearCredits.addEventListener("click", () => {
    els.minCredits.value = els.maxCredits.value = "";
    updateBounds();
  });
}
