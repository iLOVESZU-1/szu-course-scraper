(() => {
  // Keep in sync with manifest.json and popup.js.
  const courseOrigins = new Set([
    "http://bkxk.szu.edu.cn",
    "https://bkxk.szu.edu.cn",
    "https://bkxk.webvpn.szu.edu.cn"
  ]);
  if (!["http:", "https:"].includes(location.protocol) || !courseOrigins.has(location.origin)) {
    return;
  }

  const VERSION = chrome.runtime.getManifest().version;
  if (window.__courseScraperLoadedVersion === VERSION) {
    return;
  }
  window.__courseScraperLoaded = true;
  window.__courseScraperLoadedVersion = VERSION;

  const LAST_RESULT_KEY = "courseScraper:lastResult";
  const SCAN_STATE_KEY = `courseScraper:scanState:${location.host}`;
  const SCAN_CHECKPOINT_KEY = `courseScraper:scanCheckpoint:${location.host}`;
  const SCANNED_KEY = `courseScraper:scanned:${location.host}`;
  const CONTENT_SOURCE = "course-scraper-content";
  const POPUP_SOURCE = `course-scraper-popup:${VERSION}`;
  const POPUP_SOURCES = new Set([POPUP_SOURCE, "course-scraper-popup:0.4.9", "course-scraper-popup:0.4.8", "course-scraper-popup:0.4.7", "course-scraper-popup:0.4.6", "course-scraper-popup:0.4.5", "course-scraper-popup:0.4.4", "course-scraper-popup:0.4.3", "course-scraper-popup:0.4.2", "course-scraper-popup:0.4.1", "course-scraper-popup:0.4.0", "course-scraper-popup:0.3.1", "course-scraper-popup:0.3.0", "course-scraper-popup:0.2.4", "course-scraper-popup:0.2.3", "course-scraper-popup:0.2.2", "course-scraper-popup-v2", "course-scraper-popup"]);

  const FIELD_ALIASES = {
    courseName: ["课程名称", "课程名", "教学班名称", "课程", "科目", "名称"],
    sections: ["上课节次", "上课节数", "节次", "节数", "课节", "总学时", "学时"],
    credits: ["课程学分", "学分数", "学分"],
    teacher: ["任课教师", "授课教师", "主讲教师", "任课老师", "授课老师", "教师姓名", "教师", "老师"],
    weeks: ["起止周", "授课周次", "上课周次", "上课周", "教学周", "周次", "周数"],
    time: ["上课时间", "上课安排", "上课日期", "上课星期", "时间", "星期"],
    courseCategory: ["课程类别", "课程类型", "类别"],
    courseNature: ["课程性质", "性质"]
  };

  const ALL_LABELS = Object.values(FIELD_ALIASES).flat().sort((a, b) => b.length - a.length);
  const LABEL_PREFIX = new RegExp("^(?:" + ALL_LABELS.map(escapeRegExp).join("|") + ")\\s*[:：]\\s*", "i");
  const WEEKDAY_RE = /((?:星期|周|礼拜)[一二三四五六日天七]|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)/i;
  const SECTION_RE = /(?:第\s*)?\d{1,2}\s*(?:[-~至到\u2013\u2014]\s*\d{1,2})?\s*节/;
  const SECTION_GLOBAL_RE = /(?:第\s*)?\d{1,2}\s*(?:[-~至到\u2013\u2014]\s*\d{1,2})?\s*节/g;
  const TIME_RANGE_RE = /\d{1,2}:\d{2}\s*(?:[-~至到\u2013\u2014]\s*)\d{1,2}:\d{2}/;
  const WEEK_RANGE_RE = /(?:第\s*)?\d{1,2}\s*(?:[-~至到\u2013\u2014]\s*\d{1,2})?\s*(?:周次?|[单双]周)(?:\s*[（(][单双]周?[)）])?/;
  const DETAIL_CONTROL_RE = /(课程详情|教学班详情|查看详情|详情|明细|上课安排|授课安排|展开|查看)/;
  const DETAIL_CONTROL_NEGATIVE_RE = /(复制|下载|导出|删除|保存|提交|确认|确定|选课|退课|退选|选中|加入|志愿|收藏|帮助|刷新|搜索|查询)/;
  const MAX_DETAIL_CLICKS = 200;

  let picker = null;
  let activeExpandJob = null;
  let enrollment = null;
  const attempted = new Set();
  let activeScan = null;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!POPUP_SOURCES.has(message?.source)) {
      return undefined;
    }

    handleMessage(message)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message || "操作失败" }));

    return true;
  });

  async function handleMessage(message) {
    // Loading this script or reopening the popup never triggers a read,
    // even when the user had enabled automatic reads in an older version.
    if (message.type === "GET_SCAN_STATE") {
      return activeScan ? { ok: true, active: true, ...activeScan } : { ok: true, active: false };
    }
    if (message.type === "PAUSE_SCAN") {
      if (activeScan && activeScan.status === "running") {
        activeScan.paused = true;
        return { ok: true, paused: true };
      }
      return { ok: true, paused: false };
    }
    if (message.type === "AUTO_STATE_CHANGED") return { ok: true, enabled: false };
    // Scanning, changing combinations, or opening a preview ends the
    // previous target session. No action survives a change of timetable.
    if (enrollment) {
      enrollment.close();
      enrollment = null;
    }
    switch (message.type) {
      case "SHOW_ENROLLMENT": {
        if (message.source !== POPUP_SOURCE || message.payload?.host !== location.host) {
          throw new Error("站点或扩展版本已变化，请重新打开插件。");
        }
        if (activeExpandJob || picker) throw new Error("请先结束当前课程读取。");
        ensureSessionActive();
        const { courses, label } = message.payload;
        if (!Array.isArray(courses) || !courses.length || courses.some(course => !course?.courseName)) {
          throw new Error("请先选择有效的课表组合。");
        }
        calendarPreview?.panel.remove();
        calendarPreview = null;
        enrollment = PlanEnrollment.open({ courses, label, attempted }, {
          isVisible, parseStructuredCourseRow, extractSzuTeachingClassCards,
          isTeachingClassTrigger, isCourseDetailControl, clickElementSafely,
          findPageControl, dispatchPageClick, pageSignature, waitForPageChange, ensureSessionActive, sleep
        });
        return { ok: true, opened: true };
      }
      case "EXPAND_ALL":
      case "EXPAND_DETAILS":
      case "EXPAND_SCRAPE":
      case "EXPAND_AND_CRAWL":
      case "EXPAND_AND_SCRAPE": {
        return startExpandJob("展开爬取", {
          selectedGroupKeys: message.payload?.selectedGroupKeys || null
        });
      }
      case "SCAN_COURSE_GROUPS": {
        ensureSessionActive();
        if (activeExpandJob) {
          throw new Error("正在读取课程，请等待当前任务结束");
        }
        const groups = scanCourseGroups(document.body);
        const directCourses = extractPublicElectiveTableCourses(document.body);
        const result = directCourses.length
          ? await appendToCachedCourses(buildDirectPublicResult(directCourses, "校公选课当前页")) : null;
        if (result) await saveResult(result);
        return { ok: true, groups, count: groups.length, result };
      }
      case "SCAN_COURSE_GROUPS_ALL_PAGES": {
        ensureSessionActive();
        if (activeExpandJob) {
          throw new Error("正在读取课程，请等待当前任务结束");
        }
        activeExpandJob = runPageScan(message.payload || {});
        try {
          return await activeExpandJob;
        } finally {
          activeExpandJob = null;
        }
      }
      case "EXPAND_SELECTED_COURSES": {
        const selectedGroupKeys = Array.isArray(message.payload?.selectedGroupKeys)
          ? message.payload.selectedGroupKeys.filter(Boolean)
          : [];
        if (!selectedGroupKeys.length) {
          return { ok: false, error: "请先勾选至少一个课程大类" };
        }
        return startExpandJob("勾选大类爬取", { selectedGroupKeys, accumulateSelected: true });
      }
      // Older scripts ignore new flags on the full-scan command. Keep gap
      // filling a distinct operation so they reject it before doing any work.
      case "EXPAND_MISSING_COURSES_ALL_PAGES":
      case "EXPAND_SELECTED_COURSES_ALL_PAGES": {
        if (message.payload?.baseHost && message.payload.baseHost !== location.host) {
          throw new Error("选课站点已切换，请重新打开插件后再试。");
        }
        const selectedGroupKeys = Array.isArray(message.payload?.selectedGroupKeys)
          ? message.payload.selectedGroupKeys.filter(Boolean)
          : [];
        if (!selectedGroupKeys.length) {
          return { ok: false, error: "请先勾选至少一个课程大类" };
        }
        return startExpandAllPagesJob(selectedGroupKeys, {
          ...message.payload,
          appendMissing: message.type === "EXPAND_MISSING_COURSES_ALL_PAGES" || message.payload.appendMissing === true
        });
      }
      case "PREVIEW_SELECTED_COURSES": {
        const selectedGroupKeys = Array.isArray(message.payload?.selectedGroupKeys)
          ? message.payload.selectedGroupKeys.filter(Boolean)
          : [];
        if (!selectedGroupKeys.length) {
          return { ok: false, error: "请先勾选至少一个课程大类" };
        }
        return startExpandJob("网页预览", { selectedGroupKeys, previewOnly: true });
      }
      case "SHOW_CALENDAR": {
        const courses = Array.isArray(message.payload?.courses) ? message.payload.courses : [];
        if (!courses.length) {
          return { ok: false, error: "没有可显示的课程" };
        }
        showCourseCalendar(courses, message.payload);
        return { ok: true, count: courses.length };
      }
      case "CLOSE_CALENDAR": {
        calendarPreview?.panel.remove();
        calendarPreview = null;
        return { ok: true };
      }
      case "UPDATE_CALENDAR": {
        const courses = Array.isArray(message.payload?.courses) ? message.payload.courses : [];
        if (!courses.length || !document.getElementById("course-scraper-calendar")) {
          return { ok: true, updated: false };
        }
        showCourseCalendar(courses, message.payload);
        return { ok: true, updated: true, count: courses.length };
      }
      case "SCRAPE_PAGE": {
        const result = buildResult(document.body, "整页爬取");
        await saveResult(result);
        notifyPopup(result);
        return { ok: true, result };
      }
      case "SCRAPE_SELECTION": {
        const selection = String(window.getSelection?.() || "").trim();
        if (!selection) {
          return { ok: false, error: "当前页面没有选中文字" };
        }
        const result = buildResultFromPlainText(selection, "选中文字");
        await saveResult(result);
        notifyPopup(result);
        return { ok: true, result };
      }
      case "START_PICK": {
        startPicker();
        return { ok: true };
      }
      default:
        return { ok: false, error: "未知操作" };
    }
  }

  function startExpandJob(scope, options = {}) {
    ensureSessionActive();
    if (activeExpandJob) {
      return { ok: false, error: "正在读取课程，请等待当前任务结束" };
    }

    activeExpandJob = (async () => {
      try {
        // Acknowledge the task before sending progress or a fast error.
        await sleep(0);
        let result = await expandDetailsAndBuildResult(document.body, scope, options);
        if (!result.courses.length) {
          throw new Error("未读到教学班，已保留上次结果。请在课程列表加载完成后重试。");
        }
        if (options.accumulateSelected) {
          result = await mergeAccumulatedSelectedResult(result);
        }
        if (options.previewOnly) {
          showWebPreview(result);
          notifyPreviewDone(result.courses.length);
        } else {
          await saveResult(result);
          notifyPopup(result);
        }
      } catch (error) {
        notifyError(error.message || "展开爬取失败，请刷新页面后重试。");
      } finally {
        activeExpandJob = null;
      }
    })();

    return {
      ok: true,
      accepted: true,
      message: "已开始后台展开课程详情，结果会自动更新到表格。"
    };
  }

  function startExpandAllPagesJob(selectedGroupKeys, options = {}) {
    ensureSessionActive();
    if (activeExpandJob) {
      return { ok: false, error: "正在读取课程，请等待当前任务结束" };
    }

    activeExpandJob = (async () => {
      try {
        await sleep(0);
        const { result, message } = await runPageScan(options, selectedGroupKeys);
        notifyPopup(result);
        showToast(message);
      } catch (error) {
        notifyError(error.message || "跨页读取失败，请刷新页面后重试。");
      } finally {
        activeExpandJob = null;
      }
    })();

    return {
      ok: true,
      accepted: true,
      message: options.appendMissing ? "正在跨页补读，已有教学班将保留。" : "正在逐页读取，完成后会更新课程表。"
    };
  }

  async function closeAllExpandedCourseDetails() {
    const rows = [...document.querySelectorAll(".cv-body > .cv-row")]
      .filter((row) => isVisible(row) && isCourseRowVisiblyExpanded(row));
    let closed = 0;
    for (const row of rows) {
      assertScanning();
      const control = row.querySelector(":scope > .cv-class, .cv-class");
      if (!control || !isTeachingClassTrigger(control) || !isVisible(control) || !isCourseRowVisiblyExpanded(row)) {
        continue;
      }
      clickElementSafely(control);
      await sleep(180);
      if (!isCourseRowVisiblyExpanded(row)) {
        closed += 1;
      }
    }
    return closed;
  }

  function isCourseRowVisiblyExpanded(row) {
    const details = row.querySelectorAll(":scope > .cv-course-table, :scope > .cv-course-card, .cv-course-table, .cv-course-card");
    return [...details].some((detail) => isVisible(detail));
  }

  function showWebPreview(result) {
    showCourseCalendar(coursesToCalendarEvents(result.courses));
  }

  function coursesToCalendarEvents(courses) {
    return (courses || []).flatMap((course) =>
      CourseScheduler.parseSchedule(course.time, course.weeks, course.sections).map((session) => ({
        ...session,
        courseName: course.courseName || "未命名课程",
        teacher: course.teacher || "",
        credits: course.credits || "",
        weeks: CourseScheduler.weekMaskLabel(session.weekMask),
        time: course.time || ""
      }))
    );
  }

  let calendarPreview = null;

  function showCourseCalendar(courses, { dayMode, termWeeks } = {}) {
    if (!calendarPreview?.panel.isConnected) {
      document.getElementById("course-scraper-web-preview")?.remove();
      document.getElementById("course-scraper-calendar")?.remove();
      calendarPreview = createCalendarPreview();
    }
    calendarPreview.update(courses, dayMode, termWeeks);
  }

  function createCalendarPreview() {
    const panel = document.createElement("section");
    panel.id = "course-scraper-calendar";
    panel.setAttribute("aria-label", "我的课表");
    panel.style.cssText = `
      all:initial;position:fixed;z-index:2147483647;top:12px;left:12px;box-sizing:border-box;
      width:clamp(340px,calc(100vw - 580px),960px);height:min(840px,calc(100vh - 24px));
      min-width:min(320px,calc(100vw - 24px));max-width:calc(100vw - 24px);
      min-height:min(210px,calc(100vh - 24px));max-height:calc(100vh - 24px);
      display:flex;flex-direction:column;overflow:hidden;resize:both;
      background:#fff;border:1px solid #d4e1df;border-radius:16px;
      box-shadow:0 16px 50px #102f3930,0 3px 10px #102f3912;color-scheme:light;
      color:#15332f;font:13px/1.45 system-ui,"Microsoft YaHei",sans-serif;
    `;
    const shadow = panel.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      * { box-sizing:border-box }
      header { display:grid; grid-template-columns:minmax(0,1fr) auto auto; align-items:center;
        gap:2px 8px; padding:10px 14px; border-bottom:1px solid #dce6e4 }
      h2 { font-size:17px; line-height:1.35; margin:0; letter-spacing:.02em }
      .summary { grid-column:1/-1; font-size:12px; color:#536c68; text-wrap:pretty }
      .summary span,.summary strong { white-space:nowrap }
      .summary strong { color:#087364; font-weight:650 }
      button, select { height:32px; color:#244640; font:inherit; border:1px solid #cadbd7; background:white;
        border-radius:8px; cursor:pointer }
      select { margin-left:auto; padding:0 6px; background:#eff9f6; color:#086b5e; font-weight:600 }
      button { display:grid; place-content:center; width:32px; font-size:21px; line-height:1 }
      button:hover,select:hover { background:#ddf3ed; border-color:#87bbae }
      :focus-visible { outline:2px solid #087c6d; outline-offset:1px }
      .viewport { flex:1; min-height:0; overflow:auto; overscroll-behavior:contain; scrollbar-width:thin;
        scrollbar-color:#acc6bf transparent }
      .viewport:focus-visible { outline-offset:-2px }
      .grid { display:grid; min-height:100%; width:min-content; min-width:100%; background:#fff; isolation:isolate }
      .weekday,.period,.slot { display:grid; place-items:center; border-right:1px solid #e4edea;
        border-bottom:1px solid #e4edea }
      .weekday,.period { position:sticky; z-index:2; font-size:12px; font-weight:600; color:#45615b; background:#f5f9f8 }
      .weekday { top:0; align-content:center }
      .coverage { font-size:11px; font-weight:500; line-height:1.35; color:#087364 }
      .weekend { color:#087c6d; background:#ecf7f3 }
      .period { left:0; font-variant-numeric:tabular-nums }
      .corner { left:0; z-index:3 }
      .pair { background:#fafcfb }
      .course { z-index:1; margin:2px; padding:4px; border-radius:7px; border-left:3px solid var(--accent);
        background:var(--tint); font-size:11px; overflow-wrap:anywhere; color:#37534e }
      .course strong { display:block; color:#15332f; font-size:12px; font-weight:650 }
      .weeks { color:var(--accent); font-weight:600; margin-top:2px }
      .cadence { display:inline-block; margin-top:2px; padding:0 4px; border-radius:4px; font-weight:650;
        background:var(--accent); color:white; line-height:1.55 }
    `;

    const header = document.createElement("header");
    const title = document.createElement("h2");
    title.textContent = "我的课表";
    const summary = document.createElement("div");
    summary.className = "summary";
    summary.setAttribute("aria-live", "polite");
    const week = document.createElement("select");
    week.setAttribute("aria-label", "选择教学周");
    week.add(new Option("全部周次", "0"));
    for (let i = 1; i <= 30; i += 1) {
      week.add(new Option(`第 ${i} 周`, String(i)));
    }
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "×";
    close.title = "关闭课表";
    close.setAttribute("aria-label", close.title);
    close.addEventListener("click", () => {
      panel.remove();
      calendarPreview = null;
    });
    header.append(title, week, close, summary);

    const viewport = document.createElement("div");
    viewport.className = "viewport";
    viewport.tabIndex = 0;
    viewport.setAttribute("role", "region");
    viewport.setAttribute("aria-label", "每周课程安排");
    const grid = document.createElement("div");
    grid.className = "grid";
    viewport.append(grid);
    shadow.append(style, header, viewport);
    document.documentElement.append(panel);

    // Keep the panel and controls mounted so changing plans preserves size and week.
    let events = [], attendance, mode;
    function render() {
      const selectedWeek = Number(week.value);
      const visible = events.filter((event) =>
        !selectedWeek || !event.weekMask || event.weekMask & (1 << (selectedWeek - 1))
      );
      const names = new Set(visible.map((event) => event.courseName));
      const days = new Set(visible.map((event) => event.day));
      const overview = selectedWeek ? null : attendance;
      if (!visible.length) {
        summary.textContent = selectedWeek ? "本周无课" : "暂无上课安排";
      } else if (overview?.days.some(day => day.count > 0 && day.count < overview.termWeeks)) {
        const kinds = {
          regular: `常规日 ${overview.regularDays} 天`,
          weighted: `周均 ${Number(overview.averageDays.toFixed(2))} 天`,
          weekly: `最忙 ${overview.peakDays} 天`
        };
        const explanations = {
          regular: `同一星期几在 ${overview.termWeeks} 周里至少有 ${Math.ceil(overview.termWeeks / 2) + 1} 周上课，计为一个常规日`,
          weighted: `实际有课的总天数除以 ${overview.termWeeks} 周，同一天多节课只计一天`,
          weekly: "逐周统计有课天数，取最多的一周"
        };
        summary.textContent = `${names.size} 门课`;
        const primary = Object.hasOwn(kinds, mode) ? mode : "weekly";
        for (const key of new Set([primary, "regular", "weighted", "weekly"])) {
          const item = document.createElement(key === primary ? "strong" : "span");
          item.textContent = kinds[key];
          item.title = explanations[key];
          summary.append(" · ", item);
        }
      } else {
        summary.textContent = `${names.size} 门课 · ${days.size} 天有课`;
      }
      renderCalendarGrid(grid, visible, overview);
    }
    week.addEventListener("change", render);
    return {
      panel,
      update(courses, dayMode, termWeeks) {
        events = courses.filter(({ day, start, end }) => [day, start, end].every(Number.isInteger)
          && day >= 1 && day <= 7 && start >= 1 && end >= start && end <= 30);
        mode = dayMode;
        attendance = CourseScheduler.attendanceSummary(events, termWeeks);
        render();
      }
    };
  }

  function renderCalendarGrid(grid, courses, overview) {
    grid.replaceChildren();
    const periods = courses.reduce((max, course) => Math.max(max, course.end), 15);
    function cell(className, column, row, label = "") {
      const node = document.createElement("div");
      node.className = className;
      node.style.gridColumn = String(column);
      node.style.gridRow = String(row);
      node.textContent = label;
      grid.append(node);
      return node;
    }
    cell("weekday corner", 1, 1, "节次");
    for (let period = 1; period <= periods; period += 1) {
      cell("period", 1, period + 1, String(period).padStart(2, "0"));
    }

    let column = 2, headerHeight = 34;
    const weekdays = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
    weekdays.forEach((weekday, index) => {
      // In the all-weeks view, odd/even or partially overlapping sessions need separate lanes.
      const laneEnds = [];
      const sessions = courses.filter((course) => course.day === index + 1)
        .sort((a, b) => a.start - b.start || a.end - b.end);
      for (const course of sessions) {
        const freeLane = laneEnds.findIndex((end) => end < course.start);
        const lane = freeLane < 0 ? laneEnds.length : freeLane;
        laneEnds[lane] = course.end;
        const card = cell("course", column + lane, `${course.start + 1} / ${course.end + 2}`);
        const cadence = overview && course.weekMask ? CourseScheduler.attendanceLabel(course.weekMask, overview.termWeeks) : "";
        fillCalendarCard(card, course, weekday, cadence);
      }
      const width = laneEnds.length || 1;
      const range = `${column} / span ${width}`;
      const header = cell(index >= 5 ? "weekday weekend" : "weekday", range, 1, weekday);
      const count = overview?.days[index]?.count;
      if (count && count < overview.termWeeks) {
        const coverage = document.createElement("span");
        coverage.className = "coverage";
        coverage.textContent = `${count}/${overview.termWeeks} 周`;
        header.append(coverage);
        header.title = `${weekday}共 ${count} 周有课，同一天有多节课也只计一天`;
        headerHeight = 44;
      }
      for (let period = 1; period <= periods; period += 1) {
        cell((period - 1) % 4 < 2 ? "slot" : "slot pair", range, period + 1);
      }
      column += width;
    });
    grid.style.gridTemplateColumns = `38px repeat(${column - 2}, minmax(80px, 1fr))`;
    grid.style.gridTemplateRows = `${headerHeight}px repeat(${periods}, minmax(35px, auto))`;
  }

  function fillCalendarCard(card, course, weekday, cadence) {
    const palette = [
      ["#087364", "#def5ee"], ["#355ca0", "#e5eeff"], ["#77509b", "#f2eaff"],
      ["#8a5314", "#fff1d7"], ["#9a4665", "#ffe8f0"], ["#486e29", "#eaf5dc"]
    ];
    const name = course.courseName || "未命名课程";
    let hash = 0;
    for (const char of name) {
      hash = (hash * 31 + char.codePointAt(0)) >>> 0;
    }
    const [accent, tint] = palette[hash % palette.length];
    card.style.setProperty("--accent", accent);
    card.style.setProperty("--tint", tint);
    const heading = document.createElement("strong");
    heading.textContent = name;
    const weeks = document.createElement("div");
    weeks.className = "weeks";
    weeks.textContent = course.weeks || CourseScheduler.weekMaskLabel(course.weekMask);
    card.append(heading);
    if (cadence && !weeks.textContent.includes(cadence)) {
      const tag = document.createElement("span");
      tag.className = "cadence";
      tag.textContent = cadence;
      card.append(tag);
    }
    card.append(weeks);
    if (course.teacher) {
      card.append(document.createTextNode(course.teacher));
    }
    const range = course.start === course.end ? course.start : `${course.start}–${course.end}`;
    card.title = [name, `${weekday} 第 ${range} 节`, cadence, weeks.textContent, course.teacher,
      course.credits ? `${course.credits} 学分` : "", course.time].filter(Boolean).join("\n");
  }

  async function expandDetailsAndBuildResult(root, scope, options = {}) {
    const selectedGroupKeys = Array.isArray(options.selectedGroupKeys) ? new Set(options.selectedGroupKeys) : null;
    const directPublicCourses = selectedGroupKeys ? [] : extractPublicElectiveTableCourses(root);
    if (directPublicCourses.length) {
      return {
        ...buildDirectPublicResult(directPublicCourses, scope),
        expandedCount: 0,
        detailCourseCount: directPublicCourses.length
      };
    }
    const controls = findCourseDetailControls(root)
      .filter((control) => !selectedGroupKeys || selectedGroupKeys.has(courseGroupKeyFromControl(control)))
      .slice(0, selectedGroupKeys ? Infinity : MAX_DETAIL_CLICKS);
    const detailCourses = [];
    let expandedCount = 0;

    if (selectedGroupKeys && !options.skipMissingSelected && controls.length === 0) {
      throw new Error("没有找到已勾选的大类，请重新读取课程大类后再试");
    }

    notifyProgress(`找到 ${controls.length} 个课程详情入口，正在展开...`);

    for (let index = 0; index < controls.length; index += 1) {
      const control = controls[index];
      if (!isCourseDetailControl(control)) {
        continue;
      }

      const openerCourse = parseCourseFromControlContext(control);
      notifyProgress(`正在读取课程详情 ${index + 1}/${controls.length}...`);
      if (isAlreadyExpanded(control)) {
        const expandedRow = control.closest?.(".cv-row");
        if (expandedRow && isTeachingClassTrigger(control)) {
          const detail = await waitForDetail(control, "");
          if (detail.container) detailCourses.push(...extractSzuTeachingClassCards(detail.container, openerCourse));
        }
        continue;
      }

      const detail = await openCourseDetail(control);
      expandedCount += 1;

      const extracted = detail?.kind === "none" ? [] : extractCoursesFromDetail(detail, openerCourse);
      detailCourses.push(...extracted);

      if (detail?.kind === "modal" && detail.container) {
        await closeDetailContainer(detail.container);
      }

      if (options.detailDelayMs) {
        await politeWait(normalizeDetailDelay(options.detailDelayMs));
      } else {
        await sleep(90);
      }
    }

    await sleep(220);
    const pageResult = selectedGroupKeys || detailCourses.length ? resultMetadata(scope) : buildResult(root, scope);
    const courses = dedupeCourses(pageResult.courses || detailCourses);

    return {
      ...pageResult,
      scope,
      count: courses.length,
      expandedCount,
      detailCourseCount: detailCourses.length,
      accumulatedSelection: Boolean(selectedGroupKeys),
      processedGroupKeys: selectedGroupKeys
        ? [...new Set(courses.map((course) => groupKey(course.courseNumber, course.courseName)).filter(Boolean))]
        : [],
      courses
    };
  }

  async function cachedResultForPage() {
    const hostKey = resultKeyForHost(location.host);
    const data = await storageGet([hostKey, LAST_RESULT_KEY]);
    const cached = data[hostKey];
    if (cached && (!cached.url || getResultHost(cached) === location.host)) return cached;
    return getResultHost(data[LAST_RESULT_KEY]) === location.host ? data[LAST_RESULT_KEY] : null;
  }

  // A partial page is never authoritative for a whole course. Start with
  // the popup's snapshot, then include anything saved while we were paging.
  // This must happen here even if the popup has already closed.
  async function appendToCachedCourses(result, options = {}) {
    const existing = await cachedResultForPage();
    const base = options.baseCourses || [];
    if (!base.length && !existing?.courses?.length) return result;
    const courses = new Map();
    function append(rows, directPublic) {
      for (const course of rows) {
        const key = teachingClassKey(course);
        if (!courses.has(key)) courses.set(key, directPublic ? { ...course, directPublic: true } : course);
      }
    }
    append(base, false);
    // A verified repeat read of the same numbered section refreshes its
    // teacher and timetable. Never infer replacement from the name alone.
    const sectionKey = course => course.courseNumber && course.classNumber &&
      [course.courseNumber, course.classNumber, course.courseName].join("|");
    const updated = new Set(options.appendMissing || result.partial ? []
      : result.courses.map(sectionKey).filter(Boolean));
    append((existing?.courses || []).filter(course => !updated.has(sectionKey(course))),
      existing?.directPublic || existing?.scope?.startsWith("校公选课"));
    append(result.courses, result.directPublic);
    const merged = [...courses.values()];
    const directPublic = merged.every(course => course.directPublic);
    return {
      ...result,
      scope: !directPublic && result.scope?.startsWith("校公选课") ? "跨栏目累计读取" : result.scope,
      count: merged.length,
      directPublic,
      accumulatedSelection: Boolean(options.appendMissing || existing?.accumulatedSelection || result.accumulatedSelection),
      processedGroupKeys: [...new Set([...(options.baseProcessedGroupKeys || []),
        ...(existing?.processedGroupKeys || []), ...(result.processedGroupKeys || [])])],
      courses: merged
    };
  }

  async function mergeAccumulatedSelectedResult(result) {
    const existing = await cachedResultForPage();
    if (!existing?.courses?.length) return result;
    if (existing.directPublic || !existing.accumulatedSelection) return appendToCachedCourses(result);

    const replaced = new Set(result.processedGroupKeys || []);
    // Old versions didn't keep course numbers on teaching-class cards.
    const replacedNames = new Set(result.courses.map((course) => groupKey("", course.courseName)));
    const remaining = (existing.courses || []).filter((course) => course.courseNumber
      ? !replaced.has(groupKey(course.courseNumber, course.courseName))
      : !replacedNames.has(groupKey("", course.courseName)));
    const courses = dedupeCourses([...remaining, ...(result.courses || [])]);
    return {
      ...result,
      scope: "跨页累计勾选大类爬取",
      count: courses.length,
      expandedCount: Number(existing.expandedCount || 0) + Number(result.expandedCount || 0),
      processedGroupKeys: [...new Set([...(existing.processedGroupKeys || []), ...(result.processedGroupKeys || [])])],
      courses
    };
  }

  function getResultHost(result) {
    try {
      return new URL(result.url).host;
    } catch {
      return "";
    }
  }

  // SZU puts a login token in the query. Only the origin is needed to scope the cache.
  function resultMetadata(scope) {
    return {
      version: VERSION,
      scope,
      url: location.origin,
      title: document.title,
      scrapedAt: new Date().toISOString()
    };
  }

  function buildResult(root, scope) {
    const structuredCourses = extractFromStructuredRows(root);
    const tableCourses = extractFromTables(root);
    const publicElectiveCourses = extractPublicElectiveTableCourses(root);
    const courses = dedupeCourses([
      ...structuredCourses,
      ...tableCourses,
      ...publicElectiveCourses,
      ...(structuredCourses.length || tableCourses.length ? [] : extractFromCards(root))
    ]);

    return {
      ...resultMetadata(scope),
      count: courses.length,
      courses
    };
  }

  function extractPublicElectiveTableCourses(root) {
    const courses = [];
    for (const currentRoot of getQueryableRoots(root)) {
      const rows = currentRoot.querySelectorAll?.(".public-list .cv-body > .cv-row, .cv-list.public-list .cv-row") || [];
      for (const row of rows) {
        if (!isVisible(row) || row.matches(".cv-head") || !row.querySelector(".cv-title-col")) {
          continue;
        }
        const rawText = getElementText(row);
        const numberText = getFirstText(row, [".cv-number-col"]);
        const { courseNumber, classNumber } = parseCourseNumber(numberText);
        const courseTotalNumber = cleanValue(getFirstText(row, [".cv-courseTotalNumber"]));
        const courseName = cleanValue((getFirstText(row, [".cv-title-col"]) || "").replace(/\s*\[冲突\]\s*$/, ""));
        const time = cleanTime(getFirstText(row, [".cv-time-col"]));
        if (!courseName || !time) {
          continue;
        }
        courses.push(normalizeCourse({
          courseName,
          courseNumber,
          classNumber,
          courseTotalNumber,
          sections: findSections(time),
          credits: cleanValue(getFirstText(row, [".cv-credit-col"])),
          teacher: cleanValue(getFirstText(row, [".cv-teacher-col"])),
          weeks: findWeeks(time),
          time,
          courseCategory: "校公选课",
          courseNature: "选修",
          source: "深大校公选课",
          rawText
        }));
      }
    }
    for (const table of queryTables(root)) {
      if (!isVisible(table) || looksLikeSearchFilterTable(table)) {
        continue;
      }
      const grid = buildTableGrid(table);
      const rows = grid.map((row) => row.map((cell) => cell?.text || ""));
      const headerIndex = findHeaderRow(rows);
      if (headerIndex < 0) {
        continue;
      }
      const headers = rows[headerIndex].map((header) => oneLine(header).replace(/\s+/g, ""));
      const nameColumn = headers.findIndex((header) => /课程名称|课程名/.test(header));
      const teacherColumn = headers.findIndex((header) => /上课教师|任课教师|授课教师/.test(header));
      const timeColumn = headers.findIndex((header) => /上课时间地点|上课时间|时间地点/.test(header));
      const creditColumn = headers.findIndex((header) => /^学分$|课程学分/.test(header));
      const numberColumn = headers.findIndex((header) => /课程编号|课程序号|课程号/.test(header));
      if (nameColumn < 0 || teacherColumn < 0 || timeColumn < 0 || creditColumn < 0) {
        continue;
      }

      for (let rowIndex = headerIndex + 1; rowIndex < rows.length; rowIndex += 1) {
        const row = rows[rowIndex];
        const courseName = cleanValue(row[nameColumn] || "");
        const time = cleanTime(row[timeColumn] || "");
        if (!courseName || !time || looksLikeHeaderRow(row)) {
          continue;
        }
        const numberText = oneLine(row[numberColumn] || "");
        const { courseNumber, classNumber } = parseCourseNumber(numberText);
        const rawText = uniqueValues(row.filter((value) => !isDetailActionText(value))).join("\n");
        courses.push(normalizeCourse({
          courseName,
          courseNumber,
          classNumber,
          sections: findSections(time),
          credits: cleanValue(row[creditColumn] || ""),
          teacher: cleanValue(row[teacherColumn] || ""),
          weeks: findWeeks(time),
          time,
          courseCategory: "校公选课",
          courseNature: "选修",
          source: "深大校公选课",
          rawText
        }));
      }
    }
    return dedupeCourses(courses);
  }

  function buildDirectPublicResult(courses, scope) {
    const uniqueCourses = dedupeCourses(courses);
    return {
      ...resultMetadata(scope),
      count: uniqueCourses.length,
      directPublic: true,
      accumulatedSelection: false,
      processedGroupKeys: [],
      courses: uniqueCourses
    };
  }

  function scanCourseGroups(root) {
    const groups = [];
    const seen = new Set();
    for (const currentRoot of getQueryableRoots(root)) {
      const rows = currentRoot.querySelectorAll?.(".cv-body > .cv-row") || [];
      for (const row of rows) {
        if (!isVisible(row) || row.closest(".cv-course-table") || !row.querySelector(":scope > .cv-class")) {
          continue;
        }
        const course = parseStructuredCourseRow(row, null);
        if (!isMeaningfulCourse(course, true) || isStructuredCategoryRow(row, course)) {
          continue;
        }
        const key = courseGroupKeyFromRow(row, course);
        if (!key || seen.has(key)) {
          continue;
        }
        seen.add(key);
        groups.push({
          key,
          courseName: course.courseName,
          credits: course.credits,
          courseCategory: course.courseCategory,
          courseNature: course.courseNature,
          classCount: cleanValue(getFirstText(row, [":scope > .cv-class", ".cv-class"])),
          courseTotalNumber: course.courseTotalNumber,
          courseNumber: course.courseNumber
        });
      }
    }
    return groups;
  }

  function assertScanning() {
    if (activeScan?.paused) throw new Error("已暂停读取。");
    ensureSessionActive();
    if ([...document.querySelectorAll(".cv-setting .cv-operate")].some(isVisible)) {
      throw new Error("请先处理官网中已打开的志愿框。");
    }
  }

  async function checkScanOwner() {
    // Two course tabs share the same library. A superseded job must not
    // overwrite a newer tab's progress, checkpoint or completed results.
    if (activeScan.owner && (await storageGet([SCAN_STATE_KEY]))[SCAN_STATE_KEY]?.owner !== activeScan.owner) {
      throw new Error("另一选课页已接管读取，本页停止。");
    }
  }

  async function reportScan(message, updates = {}) {
    assertScanning();
    await checkScanOwner();
    const owner = activeScan.owner || Math.random().toString(36).slice(2);
    Object.assign(activeScan, { message, updatedAt: Date.now() });
    await storageSet({ [SCAN_STATE_KEY]: { ...activeScan, owner }, ...updates });
    activeScan.owner = owner;
    notifyProgress(message);
    assertScanning();
  }

  function scanSection() {
    // Identify the displayed list without retaining a session URL or query.
    const list = [...document.querySelectorAll(".cv-body")].find(node =>
      isVisible(node) && !node.closest(".cv-course-table") && node.querySelector(":scope > .cv-row"));
    const pager = visiblePager();
    return [location.origin, list?.id || "", list?.closest(".cv-list")?.id || "",
      pager?.id?.replace(/(?:Up|Down)$/, "") || ""].join("|");
  }

  async function readPageDetails(page, selected, detailDelayMs) {
    const targets = page.groups.filter(group => (!selected || selected.has(group.key)) && group.classCount !== "0");
    for (let index = 0; index < targets.length; index++) {
      const group = targets[index];
      if (page.processed.includes(group.key)) continue;
      await reportScan(`第 ${activeScan.pages + 1} 页 · 正在读取 ${index + 1}/${targets.length} 门 · ${group.courseName}`);
      // An AJAX expansion can replace the entire list. Always locate the
      // current row again, and only use the safe class-count trigger.
      const control = getQueryableRoots(document.body)
        .flatMap(root => [...root.querySelectorAll(".cv-body > .cv-row > .cv-class")]).find(node =>
        isTeachingClassTrigger(node) && isCourseDetailControl(node) && courseGroupKeyFromControl(node) === group.key);
      if (!control) throw new Error(`未找到「${group.courseName}」的教学班入口。`);
      const opener = parseCourseFromStructuredRow(control);
      const expanded = isAlreadyExpanded(control);
      const detail = expanded ? await waitForDetail(control, "") : await openCourseDetail(control);
      assertScanning();
      const classes = detail.container && control.isConnected && courseGroupKeyFromControl(control) === group.key
        ? extractSzuTeachingClassCards(detail.container, opener) : [];
      if (classes.length !== Number(group.classCount) || classes.some(course => !course.classNumber)) {
        throw new Error(`「${group.courseName}」教学班未读全，核对到 ${classes.length}/${group.classCount} 个班。`);
      }
      if (!expanded) page.expandedCount++;
      page.classes.push(...classes);
      page.processed.push(group.key);
      await politeWait(normalizeDetailDelay(detailDelayMs));
    }
  }

  function matchesFilter(pattern, course) {
    return !pattern || pattern.test([course.courseName, course.courseNumber, course.courseCategory,
      course.courseNature, course.rawText].filter(Boolean).join("\n"));
  }

  async function runPageScan(options, selectedKeys = null) {
    const selected = selectedKeys ? new Set(selectedKeys) : null;
    const mode = selected ? options.appendMissing ? "missing" : "selected" : options.readAllDetails ? "all" : "groups";
    const limit = Number.parseInt(options.maxPages, 10);
    const maxPages = limit > 0 ? limit : Infinity;
    const delay = normalizePageDelay(options.pageDelayMs);
    const pattern = compileCourseRegex(options.courseRegex);
    activeScan = { status: "running", mode, message: "准备读取课程…", pages: 0, updatedAt: Date.now() };
    let checkpoint;
    try {
      await reportScan("准备读取课程…");
      await preparePageScan(delay);
      const section = scanSection();
      const request = JSON.stringify([VERSION, section, mode, [...(selected || [])].sort(), options.courseRegex || ""]);
      const previous = (await storageGet([SCAN_CHECKPOINT_KEY]))[SCAN_CHECKPOINT_KEY];
      const total = currentPageInfo()?.total || null;
      const entries = previous?.request === request && total === previous.total
        && Date.now() - previous.updatedAt < 86400000 ? previous.entries : [];
      checkpoint = { request, total, entries: [], updatedAt: Date.now() };
      const seen = new Set();
      let partial = false;

      // Revalidate each page against the current list before reusing previously
      // expanded cards. Any changed prefix invalidates the rest of the checkpoint.
      let resume = true;
      while (true) {
        assertScanning();
        const index = activeScan.pages;
        const pageInfo = currentPageInfo();
        const signature = pageSignature();
        if (scanSection() !== section || (pageInfo?.total || null) !== total || (pageInfo && pageInfo.current !== index + 1)) {
          throw new Error("栏目或页码已变化，请回到原栏目。");
        }
        if (!signature || seen.has(signature)) throw new Error(`第 ${index + 1} 页为空或与之前重复。`);
        seen.add(signature);
        const groups = scanCourseGroups(document.body);
        const key = JSON.stringify([signature, groups.map(group => group.classCount)]);
        resume = resume && entries[index]?.key === key;
        const saved = resume && entries[index];
        const page = saved ? { ...saved, classes: [...saved.classes], processed: [...saved.processed] }
          : { key, groups, classes: [], processed: [], expandedCount: 0 };
        checkpoint.entries.push(page);
        await reportScan(`${resume ? "接续核对" : "正在读取"}第 ${index + 1}${total ? "/" + total : ""} 页…`);
        if (mode !== "groups") await readPageDetails(page, selected, options.detailDelayMs);
        if (pageSignature() !== signature) throw new Error("当前课程列表已变化。");
        page.direct = selected ? [] : extractPublicElectiveTableCourses(document.body);
        activeScan.pages++;
        checkpoint.updatedAt = Date.now();
        const remaining = pageInfo ? pageInfo.current < total : Boolean(findPageControl("next"));
        if (!remaining || activeScan.pages >= maxPages) {
          partial = remaining;
          break;
        }
        await reportScan(`已读取 ${activeScan.pages}${total ? "/" + total : ""} 页，准备翻页…`,
          { [SCAN_CHECKPOINT_KEY]: checkpoint });
        await advancePage(signature, activeScan.pages, delay, pageInfo);
      }
      const groups = new Map();
      const classes = [];
      const direct = [];
      const processed = new Set();
      for (const page of checkpoint.entries) {
        for (const group of page.groups) if (matchesFilter(pattern, group)) groups.set(group.key, group);
        for (const course of page.classes) if (matchesFilter(pattern, course)) classes.push(course);
        for (const course of page.direct) if (matchesFilter(pattern, course)) direct.push(course);
        for (const key of page.processed) processed.add(key);
      }
      const pages = activeScan.pages;
      await reportScan(`已读取 ${pages} 页，正在返回首页…`, { [SCAN_CHECKPOINT_KEY]: checkpoint });
      const returnedToFirstPage = await returnToFirstPage(Math.max(500, Math.round(delay * 0.55)));
      if (returnedToFirstPage && mode !== "groups") await closeAllExpandedCourseDetails();
      assertScanning();
      if (selected && !classes.length) {
        if (options.appendMissing) throw new Error("本栏目未找到待补读课程，请切换到对应栏目再试。");
        throw new Error("没有在已勾选大类中找到可读取的教学班。");
      }
      if (mode === "all" && !classes.length && !direct.length) {
        throw new Error(groups.size
          ? `找到 ${groups.size} 门课程，但未读到教学班，请核对官网班级数与筛选条件。`
          : "未读到符合条件的教学班，请核对栏目及筛选条件。");
      }
      const fresh = [...dedupeCourses(classes), ...dedupeCourses(direct).map(course => ({ ...course, directPublic: true }))];
      const result = fresh.length ? await appendToCachedCourses({
        ...resultMetadata(`跨 ${pages} 页读取`), pageCount: pages, partial, returnedToFirstPage,
        directPublic: !classes.length, accumulatedSelection: Boolean(classes.length),
        processedGroupKeys: [...processed], courses: fresh, count: fresh.length,
        expandedCount: checkpoint.entries.reduce((sum, page) => sum + page.expandedCount, 0)
      }, options) : null;
      const groupList = [...groups.values()];
      const summary = result ? `读到 ${fresh.length} 个教学班，课程库共 ${result.count} 个班` : `读到 ${groups.size} 门课`;
      const missing = selected ? [...selected].filter(key => !processed.has(key)).length : 0;
      const message = `${partial ? "已达到页数上限，仅读取前" : "已读完"} ${pages} 页，${summary}`
        + (missing ? `，仍有 ${missing} 门在所读页面中未找到` : "") + (returnedToFirstPage ? "。" : "，未能返回首页。");
      if (result) result.scanMessage = message;
      await checkScanOwner();
      assertScanning();
      const done = { ...activeScan, status: "done", hasResult: Boolean(result), partial, message, updatedAt: Date.now() };
      // Publish the course list and its completion marker together. The popup
      // may have been closed the entire time or may reopen during this write.
      await storageSet({
        ...(result ? resultStorage(result) : {}),
        ...(!selected ? { [SCANNED_KEY]: groupList } : {}),
        [SCAN_CHECKPOINT_KEY]: null, [SCAN_STATE_KEY]: done
      });
      return { ok: true, groups: groupList, count: groupList.length, pages, result, partial, message, returnedToFirstPage };
    } catch (error) {
      await checkScanOwner();
      const message = `${error.message || "读取中断。"} 已保留原有课程。${checkpoint ? "再次点击同一读取按钮可继续。" : ""}`;
      const incomplete = { ...activeScan, status: "incomplete", message, updatedAt: Date.now() };
      await storageSet({
        ...(checkpoint ? { [SCAN_CHECKPOINT_KEY]: { ...checkpoint, updatedAt: Date.now() } } : {}),
        [SCAN_STATE_KEY]: incomplete
      }).catch(() => storageSet({ [SCAN_STATE_KEY]: incomplete }));
      throw new Error(message);
    } finally {
      activeScan = null;
    }
  }

  async function advancePage(pageKey, pages, pageDelayMs, pageInfo) {
    await politeWait(pageDelayMs);
    await checkScanOwner();
    assertScanning();
    let next = findPageControl("next");
    for (let attempt = 0; !next && pageInfo && attempt < 15; attempt++) {
      await sleep(160);
      assertScanning();
      next = findPageControl("next");
    }
    if (pageSignature() !== pageKey || !next || !dispatchPageClick(next, "next")
      || !await waitForPageChange(pageKey, pageInfo && pages + 1)) {
      throw new Error(`第 ${pages + 1} 页未加载。`);
    }
  }

  function normalizePageDelay(value) {
    return Math.max(500, Math.min(15000, Number.parseInt(value, 10) || 500));
  }

  function normalizeDetailDelay(value) {
    return Math.max(400, Math.min(2500, Number.parseInt(value, 10) || 800));
  }

  async function politeWait(baseDelay) {
    const jitter = 0.8 + Math.random() * 0.4;
    await sleep(Math.round(baseDelay * jitter));
  }

  function ensureSessionActive() {
    const hasPassword = [...document.querySelectorAll("input[type='password']")].some(isVisible);
    if (hasPassword || /login|authserver|cas\/login/i.test(location.pathname)) {
      throw new Error("检测到登录已失效，读取已停止，请重新登录后继续。");
    }
  }

  function compileCourseRegex(value) {
    const text = String(value || "").trim();
    if (!text) {
      return null;
    }
    try {
      return new RegExp(text, "i");
    } catch {
      throw new Error("课程正则表达式格式错误");
    }
  }

  const pagePrefixes = ["recommend", "program", "public"];

  function visiblePager() {
    const direct = [...document.querySelectorAll(pagePrefixes.map(prefix => `#${prefix}Up,#${prefix}Down`).join(","))].find(isVisible);
    if (direct) return direct;
    return [...document.querySelectorAll("a,button,[role='button'],li,span")].find(node =>
      (isPageControl(node, "next") || isPageControl(node, "previous")) && isVisible(node));
  }

  function currentPageInfo() {
    const node = visiblePager();
    if (node) return readPageInfo(node);
    for (const parent of document.querySelectorAll("nav,[role='navigation'],.cv-page,[class*='pagination' i]")) {
      if (isVisible(parent)) {
        const page = parsePageInfo(parent);
        if (page) return page;
      }
    }
    return null;
  }

  function findPageControl(direction) {
    for (const prefix of pagePrefixes) {
      const control = document.getElementById(prefix + (direction === "next" ? "Down" : "Up"));
      if (control && isVisible(control)) {
        return canReadControl(control) && !atPageBoundary(control, direction) ? control : null;
      }
    }
    const candidates = document.querySelectorAll("a,button,[role='button'],li,span");
    return [...candidates].find((node) => isPageControl(node, direction) && canReadControl(node) && !atPageBoundary(node, direction)) || null;
  }

  function parsePageInfo(parent) {
    const text = oneLine(parent.innerText || parent.textContent).replace(/\s+/g, "");
    const match = text.match(/共(\d+)页(?:数据)?[,，]?(?:当前)?第(\d+)页/);
    if (match) return { total: Number(match[1]), current: Number(match[2]) };
    const reverse = text.match(/第(\d+)页[,，/]?共(\d+)页/);
    return reverse ? { total: Number(reverse[2]), current: Number(reverse[1]) } : null;
  }

  function readPageInfo(node) {
    let parent = node.parentElement;
    for (let depth = 0; parent && depth < 3 && parent !== document.body; depth++, parent = parent.parentElement) {
      const page = parsePageInfo(parent);
      if (page) return page;
    }
    return null;
  }

  function atPageBoundary(node, direction) {
    // The SZU pager leaves both anchors enabled even on the first/last page.
    const page = readPageInfo(node);
    return page && (direction === "next" ? page.current >= page.total : page.current <= 1);
  }

  function isPageControl(node, direction) {
    const next = direction === "next";
    if (pagePrefixes.some((prefix) => node.id === prefix + (next ? "Down" : "Up"))) return true;
    const label = next ? /^(?:下一?[页頁]|next(?:\s*page)?|›|»)$/i : /^(?:上一?[页頁]|prev(?:ious)?(?:\s*page)?|‹|«)$/i;
    const marker = next ? /(?:^|[-_\s])next(?:$|[-_\s])/i : /(?:^|[-_\s])prev(?:ious)?(?:$|[-_\s])/i;
    return [node.textContent, node.getAttribute("aria-label"), node.title].some((text) => label.test(oneLine(text)))
      || (marker.test(node.className) && Boolean(node.closest("[class*='pag' i], [role='navigation']")));
  }

  async function preparePageScan(pageDelayMs) {
    assertScanning();
    let candidate = pageSignature();
    for (let attempt = 0; attempt < 40; attempt++) {
      await sleep(160);
      assertScanning();
      const signature = pageSignature();
      if (signature && signature === candidate) break;
      candidate = signature;
    }
    if (!pageSignature()) throw new Error("未识别到课程列表，请等待列表加载完成后重试");
    if (findPageControl("previous")) await reportScan("正在返回第一页，随后核对课程…");
    if (!await returnToFirstPage(pageDelayMs)) {
      throw new Error("未能返回第一页，已保留上次结果。请手动回到第一页后重试。");
    }
  }

  async function returnToFirstPage(delayMs = 1000) {
    const visited = new Set();
    while (true) {
      assertScanning();
      const current = currentPageInfo()?.current;
      const previous = findPageControl("previous");
      if (!previous) {
        // A disabled or missing previous link is not proof that we are on page one.
        return !current || current === 1;
      }
      const before = pageSignature();
      if (!before || visited.has(before)) return false;
      visited.add(before);
      if (current) await reportScan(`正在返回首页 · 当前第 ${current} 页…`);
      await politeWait(delayMs);
      assertScanning();
      if (pageSignature() !== before || !dispatchPageClick(previous, "previous")) return false;
      if (!await waitForPageChange(before, current && current - 1)) {
        return false;
      }
    }
  }

  function isDisabledControl(node) {
    return Boolean(node.closest("[disabled], [aria-disabled='true'], [class*='disabled' i], [inert]"))
      || /禁用|不可用/i.test(String(node.className || ""));
  }

  function canReadControl(node) {
    if (!isConnectedElement(node) || !isVisible(node) || isDisabledControl(node)) return false;
    if (node.closest("#course-scraper-calendar, [formaction], [type='submit'], form button:not([type='button'])")) return false;
    const target = node.closest("a,button,[role='button'],[onclick]") || node;
    for (const control of new Set([node, target])) {
      if (DETAIL_CONTROL_NEGATIVE_RE.test(getControlText(control))) return false;
      const action = [control.id, control.className, control.getAttribute("onclick"), control.getAttribute("href")].join(" ");
      if (/submit|enroll|withdraw|(?:un|de)?selectCourse|(?:add|drop|choose|delete)Course/i.test(action)) return false;
    }
    return true;
  }

  function dispatchPageClick(node, direction) {
    ensureSessionActive();
    if (!isPageControl(node, direction) || !canReadControl(node) || atPageBoundary(node, direction)) return false;
    node.addEventListener("click", (event) => event.preventDefault(), { capture: true, once: true });
    node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
    return true;
  }

  function pageSignature() {
    const groups = scanCourseGroups(document.body);
    const publicCourses = extractPublicElectiveTableCourses(document.body);
    // The active page marker changes before the AJAX response and expanded rows
    // can have their own active state. Only compare the actual course list.
    return [...groups.map((group) => group.key), ...publicCourses.map(publicCourseKey)].join("||");
  }

  function publicCourseKey(course) {
    return [course.courseNumber, course.courseTotalNumber, course.classNumber, course.courseName, course.teacher, course.time]
      .join("|").replace(/\s+/g, "").toLocaleLowerCase("zh-CN");
  }

  async function waitForPageChange(previousSignature, expectedPage) {
    let candidate = "";
    for (let attempt = 0; attempt < 65; attempt += 1) {
      await sleep(160);
      if (activeScan) assertScanning();
      else ensureSessionActive();
      const signature = pageSignature();
      if (signature && signature !== previousSignature && signature === candidate
          && (!expectedPage || currentPageInfo()?.current === expectedPage)) return true;
      candidate = signature;
    }
    return false;
  }

  function courseGroupKeyFromControl(control) {
    const row = control.closest?.(".cv-row");
    return row ? courseGroupKeyFromRow(row, parseStructuredCourseRow(row, null)) : "";
  }

  function courseGroupKeyFromRow(row, course) {
    return groupKey(course?.courseNumber || row.getAttribute?.("coursenumber"), course?.courseName);
  }

  function groupKey(number, name) {
    return [cleanValue(number), cleanValue(name)].filter(Boolean).join("|").toLocaleLowerCase("zh-CN");
  }

  function findCourseDetailControls(root) {
    const selectors = [
      ".cv-row > .cv-class",
      "a",
      "button",
      "span.cv-detail",
      ".cv-detail",
      "[data-num]",
      "[role='button']",
      "[onclick]",
      ".el-link",
      ".ant-btn-link",
      ".ivu-btn",
      ".layui-btn"
    ];
    const candidates = new Set();
    const roots = getQueryableRoots(root);

    for (const currentRoot of roots) {
      if (isElementNode(currentRoot) && currentRoot.matches?.(selectors.join(","))) {
        candidates.add(currentRoot);
      }

      for (const selector of selectors) {
        try {
          for (const node of currentRoot.querySelectorAll?.(selector) || []) {
            candidates.add(node);
          }
        } catch {
          // Ignore unsupported selectors on older pages.
        }
      }
    }

    return [...candidates].filter(isCourseDetailControl);
  }

  function isCourseDetailControl(element) {
    if (!isElementNode(element) || !canReadControl(element)) {
      return false;
    }
    if (String(element.id || "").startsWith("course-scraper")) {
      return false;
    }

    const text = getControlText(element);
    if (!text || text.length > 80 || DETAIL_CONTROL_NEGATIVE_RE.test(text) || /收起/.test(text)) {
      return false;
    }

    if (isTeachingClassTrigger(element)) {
      return true;
    }

    if (element.closest(".cv-row")?.querySelector(":scope > .cv-class")) {
      return false;
    }

    const label = oneLine(element.innerText || element.getAttribute("aria-label") || element.title);
    return /^(?:课程详情|教学班详情|查看详情|详情|明细|上课安排|授课安排|展开|查看)$/.test(label)
      && hasLikelyCourseContext(element);
  }

  function isTeachingClassTrigger(element) {
    const row = element.closest?.(".cv-row");
    return Boolean(
      row &&
      element.matches?.(".cv-row > .cv-class") &&
      (row.hasAttribute("coursenumber") || row.querySelector(":scope > .cv-num")) &&
      row.querySelector(":scope > .cv-course") &&
      /^[1-9]\d*$/.test(oneLine(element.textContent || ""))
    );
  }

  function getControlText(element) {
    return uniqueValues([
      element.getAttribute?.("aria-label"),
      element.getAttribute?.("title"),
      element.innerText,
      element.textContent
    ]).join(" ");
  }

  function hasLikelyCourseContext(element) {
    const row = element.closest("tr,[role='row'],.cv-row,li,article");
    if (!row) {
      return false;
    }

    const text = normalizeText(row.innerText || row.textContent || "");
    if (/课程|学分|教师|老师|周次|节次|课程号|课程代码/.test(text)) {
      return true;
    }

    const cells = row.querySelectorAll("td,th,[role='cell'],[role='gridcell']");
    return cells.length >= 4;
  }

  function isAlreadyExpanded(element) {
    const text = getControlText(element);
    const courseRow = element.closest?.(".cv-row");
    return element.getAttribute("aria-expanded") === "true" ||
      /收起|已展开/.test(text) ||
      Boolean(courseRow && isCourseRowVisiblyExpanded(courseRow));
  }

  async function openCourseDetail(control) {
    const beforeText = isTeachingClassTrigger(control) ? "" : getElementText(document.body);
    control.scrollIntoView?.({ block: "center", inline: "center" });
    await sleep(80);
    if (!isCourseDetailControl(control) || !clickElementSafely(control)) return { kind: "none" };
    return waitForDetail(control, beforeText);
  }

  function clickElementSafely(element) {
    ensureSessionActive();
    if (!canReadControl(element)) return false;
    const anchor = element.closest?.("a[href]");
    if (anchor) {
      anchor.addEventListener("click", (event) => event.preventDefault(), { capture: true, once: true });
    }

    const view = element.ownerDocument?.defaultView || window;
    const rect = element.getBoundingClientRect?.();
    const clientX = rect ? rect.left + rect.width / 2 : 0;
    const clientY = rect ? rect.top + rect.height / 2 : 0;
    element.dispatchEvent(new view.MouseEvent("click", {
      bubbles: true, cancelable: true, composed: true, view, button: 0, clientX, clientY
    }));
    return true;
  }

  async function waitForDetail(control, beforeText) {
    const expected = isTeachingClassTrigger(control) ? Number(control.textContent) : 0;
    const attempts = expected ? 80 : 27;
    let best = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (activeScan) assertScanning();
      best = findBestDetailContainer(control, beforeText);
      if (best && (!expected || [...best.container.querySelectorAll(".cv-course-card")]
        .filter(card => isVisible(card) && /[\[【]\d+[\]】]/.test(getFirstText(card, [".cv-info-title", "h5"]))).length >= expected)) {
        return best;
      }
      await sleep(120);
    }

    return best || {
      kind: "none",
      container: null,
      text: ""
    };
  }

  function findBestDetailContainer(control, beforeText) {
    if (isTeachingClassTrigger(control)) {
      const teachingClassRow = control.closest(".cv-row");
      if ([...teachingClassRow.querySelectorAll(".cv-course-card")].some(isVisible)) {
        return {
          kind: "inline",
          container: teachingClassRow,
          text: getElementText(teachingClassRow)
        };
      }
      // Do not read a different open row while this teaching class is loading.
      return null;
    }

    const modal = findBestContainer(queryModalContainers(), beforeText, control, true);
    if (modal) {
      return {
        kind: "modal",
        container: modal,
        text: getElementText(modal)
      };
    }

    const inline = findInlineDetailContainer(control, beforeText);
    if (inline) {
      return {
        kind: "inline",
        container: inline,
        text: getElementText(inline)
      };
    }

    return null;
  }

  function queryModalContainers() {
    const selectors = [
      "[role='dialog']",
      "[aria-modal='true']",
      ".modal",
      ".ant-modal",
      ".el-dialog",
      ".el-drawer",
      ".layui-layer",
      ".layui-layer-content",
      ".bh-window",
      ".bh-window-content",
      ".bh-dialog",
      ".bh-dialog-content",
      ".bh-popover",
      ".bh-modal",
      ".jqx-window",
      ".jqx-window-content",
      ".ui-dialog",
      ".cv-aside-choice",
      ".cv-search-list",
      ".cv-course-info",
      ".cv-teacher-item",
      "#course_teachingClass_div",
      "#data_div",
      ".schoolcourse-view-table",
      ".ivu-modal",
      ".arco-modal",
      ".van-popup",
      ".modal-dialog",
      ".modal-content",
      "[class*='dialog']",
      "[class*='Dialog']",
      "[class*='modal']",
      "[class*='Modal']",
      "[class*='drawer']",
      "[class*='Drawer']",
      "[class*='popup']",
      "[class*='Popup']",
      "[class*='window']",
      "[class*='Window']"
    ];
    const nodes = new Set();
    for (const root of getQueryableRoots(document.body)) {
      for (const selector of selectors) {
        try {
          for (const node of root.querySelectorAll?.(selector) || []) {
            nodes.add(node);
          }
        } catch {
          // Ignore unsupported selectors.
        }
      }
    }
    return [...nodes];
  }

  function findBestContainer(containers, beforeText, control, preferLayer) {
    let best = null;
    let bestScore = 0;
    for (const container of containers) {
      if (!isElementNode(container) || !isVisible(container)) {
        continue;
      }

      const text = getElementText(container);
      const score = scoreDetailContainer(container, text, beforeText, control, preferLayer);
      if (score > bestScore) {
        best = container;
        bestScore = score;
      }
    }
    return bestScore >= 3 ? best : null;
  }

  function scoreDetailContainer(container, text, beforeText, control, preferLayer) {
    if (!text || text.length < 8 || text.length > 15000) {
      return 0;
    }

    let score = scoreTextForCourse(text);
    if (/(课程详情|教学班详情|上课安排|授课安排|任课|授课|教师|老师|学分|周次|节次|时间)/.test(text)) {
      score += 2;
    }
    if (container.matches?.(".cv-course-info, .cv-teacher-item, #course_teachingClass_div, .cv-search-list, .schoolcourse-view-table")) {
      score += 2;
    }
    if (beforeText && !beforeText.includes(text.slice(0, Math.min(80, text.length)))) {
      score += 1;
    }
    if (preferLayer) {
      const style = window.getComputedStyle(container);
      const zIndex = Number(style.zIndex);
      if (container.getAttribute("role") === "dialog" || container.getAttribute("aria-modal") === "true") {
        score += 2;
      }
      if (Number.isFinite(zIndex) && zIndex >= 100) {
        score += 1;
      }
    }

    const openerCourse = parseCourseFromControlContext(control);
    if (openerCourse?.courseName && text.includes(openerCourse.courseName)) {
      score += 2;
    }

    return score;
  }

  function findInlineDetailContainer(control, beforeText) {
    const candidates = [];
    const courseRow = control.closest(".cv-row");
    if (courseRow?.classList.contains("cv-expand") && courseRow.querySelector(".cv-course-card")) {
      candidates.push(courseRow);
    }
    const row = control.closest("tr,[role='row']");
    if (row) {
      let sibling = row.nextElementSibling;
      for (let step = 0; sibling && step < 4; step += 1) {
        candidates.push(sibling);
        sibling = sibling.nextElementSibling;
      }
    }

    const scope = control.closest("table,[role='table'],[role='grid'],section,main,div") || control.ownerDocument?.body || document.body;
    for (const selector of [
      ".el-table__expanded-cell",
      "[class*='expanded']",
      "[class*='Expanded']",
      "[class*='detail']",
      "[class*='Detail']"
    ]) {
      try {
        candidates.push(...scope.querySelectorAll(selector));
      } catch {
        // Ignore unsupported selectors.
      }
    }

    return findBestContainer(uniqueElements(candidates), beforeText, control, false);
  }

  function extractCoursesFromDetail(detail, openerCourse) {
    const text = detail?.text || "";
    let courses = [];
    if (detail?.container) {
      const teachingClassCourses = extractSzuTeachingClassCards(detail.container, openerCourse);
      // Cards already inherit the row metadata. Keep each card's own raw text
      // instead of appending every sibling teacher and timeslot to every card.
      if (teachingClassCourses.length) return teachingClassCourses;
      const structuredCourses = extractFromStructuredRows(detail.container, openerCourse);
      const tableCourses = dedupeCourses([
        ...extractDetailTableRows(detail.container, openerCourse),
        ...extractFromTables(detail.container)
      ]);
      courses = structuredCourses.length
        ? structuredCourses
        : tableCourses.length
          ? tableCourses
          : extractFromCards(detail.container);
    }
    if (!courses.length && text) {
      courses = extractFromPlainText(text, "课程详情");
    }
    if (!courses.length && text) {
      const parsed = parseCourse(text, { source: "课程详情" }, false);
      if (isMeaningfulCourse(parsed, false)) {
        courses = [parsed];
      }
    }
    if (!courses.length && openerCourse) {
      courses = [openerCourse];
    }

    return dedupeCourses(courses.map((course) => mergeCourses(openerCourse, course, text)).filter(Boolean));
  }

  function extractSzuTeachingClassCards(root, inheritedCourse) {
    const cards = [];
    if (root.matches?.(".cv-course-card")) {
      cards.push(root);
    }
    cards.push(...(root.querySelectorAll?.(".cv-course-card") || []));

    return dedupeCourses(uniqueElements(cards).map((card) => {
      if (!isVisible(card)) {
        return null;
      }

      const rawText = getElementText(card);
      const heading = cleanValue(getFirstText(card, [".cv-info-title", "h5"]) || rawText.split("\n")[0] || "");
      const classNumber = heading.match(/^[\[【](\d+)[\]】]/);
      const teacher = heading.slice(classNumber?.[0].length || 0).trim();
      const timeNodes = [...card.querySelectorAll(".cv-info > div[title]:not(.cv-caption-text)")];
      const timeText = timeNodes.map((node) => {
        const visible = getElementText(node);
        const full = normalizeText(node.title);
        return SECTION_RE.test(full) && full.length > visible.length ? full : visible;
      }).filter(Boolean).join("\n");
      const scheduleLines = uniqueValues(
        ((WEEKDAY_RE.test(timeText) || SECTION_RE.test(timeText)) ? timeText : rawText)
          .split("\n")
          .map((line) => cleanValue(line.replace(/^\s*[·•]\s*/, "")))
          .filter((line) => (WEEKDAY_RE.test(line) || WEEK_RANGE_RE.test(line) || SECTION_RE.test(line))
            && !/(容量|志愿|选中人数|选课说明)/.test(line))
      );
      const time = scheduleLines.join("；");
      const weekMatches = time.match(new RegExp(WEEK_RANGE_RE.source, "g")) || [];

      return normalizeCourse({
        courseName: inheritedCourse?.courseName || "",
        courseNumber: inheritedCourse?.courseNumber || "",
        courseTotalNumber: getFirstText(card, [".cv-courseTotalNumber"]) || inheritedCourse?.courseTotalNumber || "",
        classNumber: classNumber?.[1] || "",
        sections: findSections(time) || inheritedCourse?.sections || "",
        credits: inheritedCourse?.credits || "",
        courseCategory: inheritedCourse?.courseCategory || "",
        courseNature: inheritedCourse?.courseNature || "",
        teacher: teacher || inheritedCourse?.teacher || "",
        weeks: uniqueValues(weekMatches).join("、") || inheritedCourse?.weeks || "",
        time: time || inheritedCourse?.time || "",
        source: "深大选课列表-展开教学班",
        rawText
      });
    }).filter((course) => isMeaningfulCourse(course, true)));
  }

  function extractDetailTableRows(root, openerCourse) {
    if (!openerCourse?.courseName) {
      return [];
    }

    const tables = queryTables(root);

    const results = [];
    for (const table of tables) {
      if (!isVisible(table)) {
        continue;
      }

      const grid = buildTableGrid(table);
      const textRows = grid.map((row) => row.map((cell) => cell?.text || ""));
      const headerIndex = findHeaderRow(textRows);
      if (headerIndex < 0) {
        continue;
      }

      const headerMap = buildHeaderMap(textRows[headerIndex]);
      const keys = new Set(Object.values(headerMap));
      if (!["teacher", "weeks", "sections", "time", "credits"].some((key) => keys.has(key))) {
        continue;
      }

      for (let rowIndex = headerIndex + 1; rowIndex < textRows.length; rowIndex += 1) {
        const row = textRows[rowIndex] || [];
        const rawText = uniqueValues(row).join("\n");
        if (!rawText || looksLikeHeaderRow(row)) {
          continue;
        }

        const context = {
          source: "课程详情表格",
          courseName: openerCourse.courseName,
          credits: openerCourse.credits || ""
        };
        for (const [column, key] of Object.entries(headerMap)) {
          const value = row[Number(column)];
          if (value) {
            context[key] = value;
          }
        }

        const course = parseCourse(rawText, context, true);
        if (isMeaningfulCourse(course, true)) {
          results.push(course);
        }
      }
    }

    return results;
  }

  function extractFromStructuredRows(root, inheritedCourse = null) {
    const results = [];
    const seenNodes = new Set();

    for (const currentRoot of getQueryableRoots(root)) {
      if (currentRoot.matches?.(".cv-course-info, .cv-teacher-item, .cv-course-card")) {
        seenNodes.add(currentRoot);
        const course = currentRoot.matches(".cv-course-card")
          ? extractSzuTeachingClassCards(currentRoot, inheritedCourse)[0]
          : parseStructuredTeachingClassNode(currentRoot, inheritedCourse);
        if (isMeaningfulCourse(course, Boolean(course?.courseName))) {
          results.push(course);
        }
      }

      const teachingNodes = currentRoot.querySelectorAll?.(".cv-course-info, .cv-teacher-item, .cv-course-card") || [];
      for (const node of teachingNodes) {
        if (seenNodes.has(node) || !isVisible(node)) {
          continue;
        }
        seenNodes.add(node);
        const course = node.matches(".cv-course-card")
          ? extractSzuTeachingClassCards(node, inheritedCourse)[0]
          : parseStructuredTeachingClassNode(node, inheritedCourse);
        if (isMeaningfulCourse(course, Boolean(course?.courseName))) {
          results.push(course);
        }
      }

      const rows = currentRoot.querySelectorAll?.(".cv-list .cv-body > .cv-row, .cv-body > .cv-row, .cv-row") || [];
      if (currentRoot.matches?.(".cv-row")) {
        seenNodes.add(currentRoot);
        const course = parseStructuredCourseRow(currentRoot, inheritedCourse);
        if (isMeaningfulCourse(course, Boolean(course?.courseName)) && !isStructuredCategoryRow(currentRoot, course)) {
          results.push(course);
        }
      }

      for (const row of rows) {
        if (seenNodes.has(row) || !isVisible(row) || row.closest(".cv-course-table")) {
          continue;
        }
        seenNodes.add(row);
        const course = parseStructuredCourseRow(row, inheritedCourse);
        if (isMeaningfulCourse(course, Boolean(course?.courseName)) && !isStructuredCategoryRow(row, course)) {
          results.push(course);
        }
      }
    }

    return dedupeCourses(results);
  }

  function parseCourseFromStructuredRow(control) {
    const teachingNode = control.closest?.(".cv-course-info, .cv-teacher-item");
    if (teachingNode) {
      const course = parseStructuredTeachingClassNode(teachingNode, null);
      return isMeaningfulCourse(course, Boolean(course?.courseName)) ? course : null;
    }

    const row = control.closest?.(".cv-row");
    if (!row) {
      return null;
    }
    const course = parseStructuredCourseRow(row, null);
    return isMeaningfulCourse(course, Boolean(course?.courseName)) && !isStructuredCategoryRow(row, course) ? course : null;
  }

  function parseCourseNumber(value) {
    const match = oneLine(value).match(/([A-Z0-9][A-Z0-9_-]{3,})(?:\s*[\[【](\d+)[\]】])?/i);
    return { courseNumber: match?.[1] || "", classNumber: match?.[2] || "" };
  }

  function parseStructuredCourseRow(row, inheritedCourse = null) {
    const rawText = getElementText(row);
    const number = parseCourseNumber(getFirstText(row, [":scope > .cv-num", ".cv-number-col"]));
    const courseNumber = cleanValue(row.getAttribute("coursenumber")) || number.courseNumber || inheritedCourse?.courseNumber || "";
    const totalNumber = getFirstText(row, [":scope > .cv-courseTotalNumber", ":scope > .cv-num + div"]);
    const courseTotalNumber = oneLine(totalNumber).match(/^\d{8}$/)?.[0] || inheritedCourse?.courseTotalNumber || "";
    const courseName = cleanValue(
      getFirstText(row, [
        ".cv-course",
        ".cv-title-col",
        ".cv-school-title-col",
        "[class*='title-col']",
        "[class*='course-name']"
      ]) || inheritedCourse?.courseName || ""
    );

    const credits = cleanValue(
      getFirstText(row, [
        ".cv-credit-col",
        ".cv-school-credit-col",
        "[class*='credit-col']"
      ]) || inheritedCourse?.credits || ""
    );

    const teacher = cleanValue(
      getFirstText(row, [
        ".cv-teacher-col",
        ".cv-school-teacher-col",
        "[class*='teacher-col']"
      ]) || inheritedCourse?.teacher || ""
    );

    const time = cleanTime(
      getFirstText(row, [
        ".cv-time-col",
        "[class*='time-col']"
      ]) || inheritedCourse?.time || ""
    );

    const sections = cleanValue(
      findSections(time) ||
      getFirstText(row, [".cv-school-hours-col", "[class*='hours-col']"]) ||
      inheritedCourse?.sections ||
      ""
    );

    const weeks = cleanValue(findWeeks(time) || inheritedCourse?.weeks || "");
    const courseCategory = cleanValue(
      getFirstText(row, [".cv-type", ".cv-type-col", "[class*='type-col']"]) || inheritedCourse?.courseCategory || ""
    );
    const courseNature = cleanValue(
      getFirstText(row, [".cv-nature", "[class*='nature-col']"]) || inheritedCourse?.courseNature || ""
    );
    const source = row.closest(".public-list,.mooc-list,.school-list") ? "深大选课列表-教学班" : "深大选课列表-课程";

    return normalizeCourse({
      courseName,
      courseNumber,
      classNumber: number.classNumber || inheritedCourse?.classNumber || "",
      courseTotalNumber,
      sections,
      credits,
      teacher,
      weeks,
      time,
      courseCategory,
      courseNature,
      source,
      rawText
    });
  }

  function parseStructuredTeachingClassNode(node, inheritedCourse = null) {
    const parentCourse = inheritedCourse || parseStructuredParentCourse(node);
    const teacher = cleanValue(getFirstText(node, ["h5", ".cv-info h5"]) || findTeacher(getElementText(node)));
    const place = cleanValue(getFirstText(node, [".cv-caption-text", ".cv-info .cv-caption-text"]) || "");
    const rawText = uniqueValues([parentCourse?.rawText, getElementText(node)]).join("\n---\n");

    return normalizeCourse({
      courseName: parentCourse?.courseName || "",
      courseNumber: parentCourse?.courseNumber || "",
      classNumber: parentCourse?.classNumber || "",
      courseTotalNumber: parentCourse?.courseTotalNumber || "",
      sections: findSections(place) || parentCourse?.sections || "",
      credits: parentCourse?.credits || "",
      courseCategory: parentCourse?.courseCategory || "",
      courseNature: parentCourse?.courseNature || "",
      teacher: teacher || parentCourse?.teacher || "",
      weeks: findWeeks(place) || parentCourse?.weeks || "",
      time: place || parentCourse?.time || "",
      source: "深大选课详情-教学班",
      rawText
    });
  }

  function parseStructuredParentCourse(node) {
    const parent = node.closest(".cv-item,.cv-course,.cv-block") || node.parentElement;
    if (!parent) {
      return null;
    }

    const heading = cleanValue(getFirstText(parent, [":scope > h5", "h5"]) || "");
    const caption = cleanValue(getFirstText(parent, [":scope > .cv-caption-text", ".cv-caption-text"]) || "");
    const courseName = stripCourseNumber(heading);
    const creditMatch = caption.match(/(\d+(?:\.\d+)?)\s*学分/);
    const hoursMatch = caption.match(/(\d+(?:\.\d+)?)\s*学时/);

    return normalizeCourse({
      courseName,
      sections: hoursMatch ? `${hoursMatch[1]}学时` : "",
      credits: creditMatch ? creditMatch[1] : "",
      teacher: "",
      weeks: "",
      time: "",
      source: "深大选课详情-课程",
      rawText: getElementText(parent)
    });
  }

  function getFirstText(root, selectors) {
    for (const selector of selectors) {
      try {
        const node = root.querySelector?.(selector);
        const text = node ? getElementText(node) : "";
        if (text) {
          return text;
        }
      } catch {
        // Ignore unsupported selectors.
      }
    }
    return "";
  }

  function stripCourseNumber(value) {
    return cleanValue(value)
      .replace(/^[A-Z0-9_-]{4,}\s+/i, "")
      .replace(/^\d{4,}\s+/, "")
      .trim();
  }

  function isStructuredCategoryRow(row, course) {
    const name = oneLine(course?.courseName || "").replace(/\s+/g, "");
    if (isRejectedCourseName(name)) {
      return true;
    }
    const className = String(row.className || "");
    if (/cv-head|cv-foot|result-caption|search-no-more/.test(className)) {
      return true;
    }
    if (course.courseNumber && row.querySelector(":scope > .cv-course")) return false;
    return !course?.courseName || !isLikelyCourseNameCell(course.courseName);
  }

  function parseCourseFromControlContext(control) {
    return parseCourseFromStructuredRow(control) || parseCourseFromTableRow(control) || parseCourseFromNearbyText(control);
  }

  function parseCourseFromTableRow(control) {
    const row = control.closest("tr");
    const table = row?.closest("table");
    if (!row || !table) {
      return null;
    }

    const rows = Array.from(table.rows || []);
    const rowIndex = rows.indexOf(row);
    if (rowIndex < 0) {
      return null;
    }

    const grid = buildTableGrid(table);
    const textRows = grid.map((gridRow) => gridRow.map((cell) => cell?.text || ""));
    const headerIndex = findHeaderRow(textRows);
    if (headerIndex < 0 || rowIndex <= headerIndex) {
      return null;
    }

    const headerMap = buildHeaderMap(textRows[headerIndex]);
    const rowValues = textRows[rowIndex] || [];
    const context = { source: "课程列表" };
    for (const [column, key] of Object.entries(headerMap)) {
      const value = rowValues[Number(column)];
      if (value) {
        context[key] = value;
      }
    }

    const rawText = uniqueValues(rowValues.filter((value) => !isDetailActionText(value))).join("\n");
    const course = parseCourse(rawText, context, true);
    return isMeaningfulCourse(course, true) ? course : null;
  }

  function parseCourseFromNearbyText(control) {
    const container = control.closest("tr,[role='row'],.cv-row,li,article,[class*='course'],[class*='Course']");
    const text = normalizeText(container?.innerText || container?.textContent || "");
    if (!text || text.length > 1200) {
      return null;
    }
    const guessedName = guessCourseNameFromContainer(container);
    const course = parseCourse(text, { source: "课程列表", courseName: guessedName }, false);
    return isMeaningfulCourse(course, Boolean(guessedName)) ? course : null;
  }

  function guessCourseNameFromContainer(container) {
    if (!isElementNode(container)) {
      return "";
    }

    const cellValues = uniqueValues(
      Array.from(container.querySelectorAll("td,th,[role='cell'],[role='gridcell']"))
        .map((cell) => getElementText(cell))
    );
    const values = cellValues.length ? cellValues : uniqueValues(getElementText(container).split("\n"));
    return values.find(isLikelyCourseNameCell) || "";
  }

  function mergeCourses(base, detail, extraText = "") {
    if (!base && !detail) {
      return null;
    }

    const merged = {
      courseName: chooseCourseName(base?.courseName, detail?.courseName),
      courseNumber: detail?.courseNumber || base?.courseNumber || "",
      classNumber: detail?.classNumber || base?.classNumber || "",
      courseTotalNumber: detail?.courseTotalNumber || base?.courseTotalNumber || "",
      sections: detail?.sections || base?.sections || "",
      credits: detail?.credits || base?.credits || "",
      teacher: detail?.teacher || base?.teacher || "",
      weeks: detail?.weeks || base?.weeks || "",
      time: detail?.time || base?.time || "",
      courseCategory: detail?.courseCategory || base?.courseCategory || "",
      courseNature: detail?.courseNature || base?.courseNature || "",
      source: uniqueValues([base?.source, detail?.source, "课程详情"]).join(" + "),
      rawText: uniqueValues([base?.rawText, detail?.rawText, extraText]).join("\n---\n")
    };

    if (!merged.courseName && detail?.rawText) {
      merged.courseName = findCourseName(detail.rawText);
    }

    return merged.courseName ? merged : null;
  }

  function chooseCourseName(baseName, detailName) {
    const base = cleanValue(baseName || "");
    const detail = cleanValue(detailName || "");
    if (isProbablyCourseName(base)) {
      return base;
    }
    if (isProbablyCourseName(detail)) {
      return detail;
    }
    return base || detail;
  }

  function isProbablyCourseName(value) {
    const text = cleanValue(value);
    if (!text || text.length > 90 || isRejectedCourseName(text) || isHeaderish(text) || isDetailActionText(text)) {
      return false;
    }
    if (/^\d+(?:\.\d+)?$/.test(text)) {
      return false;
    }
    return /[\u4e00-\u9fffA-Za-z]/.test(text);
  }

  function isDetailActionText(value) {
    const text = oneLine(value);
    return text.length <= 24 && DETAIL_CONTROL_RE.test(text);
  }

  async function closeDetailContainer(container) {
    const closeControl = findCloseControl(container);
    if (closeControl) {
      clickElementSafely(closeControl);
      await sleep(220);
    }

    if (isVisible(container)) {
      const ownerDocument = container.ownerDocument || document;
      const ownerWindow = ownerDocument.defaultView || window;
      ownerDocument.dispatchEvent(new ownerWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      ownerWindow.dispatchEvent(new ownerWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await sleep(220);
    }
  }

  function findCloseControl(container) {
    const selectors = [
      "[aria-label*='关闭']",
      "[aria-label*='close' i]",
      "[title*='关闭']",
      "[title*='close' i]",
      ".el-dialog__close",
      ".ant-modal-close",
      ".ivu-modal-close",
      ".layui-layer-close",
      ".bh-dialog-close",
      ".jqx-window-close-button",
      ".ui-dialog-titlebar-close",
      ".arco-modal-close",
      ".van-popup__close-icon",
      ".close",
      "button",
      "[role='button']"
    ];
    const candidates = [];
    for (const selector of selectors) {
      try {
        candidates.push(...container.querySelectorAll(selector));
      } catch {
        // Ignore unsupported selectors.
      }
    }

    return uniqueElements(candidates).find((node) => {
      if (!isElementNode(node) || !isVisible(node)) {
        return false;
      }
      const text = getControlText(node);
      const className = String(node.className || "");
      return /close|关闭|dialog__close|modal-close|layer-close|window-close/i.test(`${text} ${className}`) || /^(×|x|关闭|取消)$/.test(text);
    });
  }

  function uniqueElements(nodes) {
    return [...new Set(nodes.filter(Boolean))];
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function buildResultFromPlainText(text, scope) {
    const courses = dedupeCourses(extractFromPlainText(text, scope));
    return {
      ...resultMetadata(scope),
      count: courses.length,
      courses
    };
  }

  function extractFromTables(root) {
    const tables = queryTables(root);
    const results = [];

    for (const table of tables) {
      if (!isVisible(table) || looksLikeSearchFilterTable(table)) {
        continue;
      }
      const grid = buildTableGrid(table);
      results.push(...extractFromMappedTable(grid));
      results.push(...extractFromCalendarTable(grid));
    }

    return results;
  }

  function extractFromMappedTable(grid) {
    const textRows = grid.map((row) => row.map((cell) => cell?.text || ""));
    const headerIndex = findHeaderRow(textRows);
    if (headerIndex < 0) {
      return [];
    }

    const headerMap = buildHeaderMap(textRows[headerIndex]);
    const results = [];
    for (let rowIndex = headerIndex + 1; rowIndex < textRows.length; rowIndex += 1) {
      const row = textRows[rowIndex] || [];
      const rawText = uniqueValues(row).join("\n");
      if (!rawText || looksLikeHeaderRow(row)) {
        continue;
      }

      const context = { source: "表格" };
      for (const [column, key] of Object.entries(headerMap)) {
        const value = row[Number(column)];
        if (value) {
          context[key] = value;
        }
      }

      const course = parseCourse(rawText, context, true);
      if (isMeaningfulCourse(course, true) && !isLikelyCategoryOnlyRow(row, context)) {
        results.push(course);
      }
    }

    return results;
  }

  function extractFromCalendarTable(grid) {
    if (!grid.length) {
      return [];
    }

    const colDays = headersByColumn(grid, isWeekdayText);
    const rowDays = headersByRow(grid, isWeekdayText);
    const colPeriods = headersByColumn(grid, isPeriodText);
    const rowPeriods = headersByRow(grid, isPeriodText);
    const hasScheduleShape =
      Object.keys(colDays).length + Object.keys(rowDays).length >= 2 ||
      Object.keys(colPeriods).length + Object.keys(rowPeriods).length >= 3;

    if (!hasScheduleShape) {
      return [];
    }

    const results = [];
    for (let rowIndex = 0; rowIndex < grid.length; rowIndex += 1) {
      const row = grid[rowIndex] || [];
      for (let colIndex = 0; colIndex < row.length; colIndex += 1) {
        const cell = row[colIndex];
        if (!cell?.isOrigin) {
          continue;
        }

        const text = cell.text;
        if (!text || text.length < 2 || text.length > 900) {
          continue;
        }
        if (isWeekdayText(text) || isPeriodText(text) || isLikelyHeaderOnly(text)) {
          continue;
        }

        const day = colDays[colIndex] || rowDays[rowIndex] || "";
        const period = rowPeriods[rowIndex] || colPeriods[colIndex] || "";
        const score = scoreTextForCourse(text) + (day ? 1 : 0) + (period ? 1 : 0);
        if (score < 2) {
          continue;
        }

        for (const block of splitCellBlocks(text)) {
          const course = parseCourse(block, { day, period, source: "课表" }, false);
          if (isMeaningfulCourse(course, false)) {
            results.push(course);
          }
        }
      }
    }

    return results;
  }

  function extractFromCards(root) {
    const selectors = [
      "li",
      "article",
      "[role='row']",
      "[class*='course' i]",
      "[id*='course' i]",
      "[class*='lesson' i]",
      "[id*='lesson' i]",
      "[class*='class' i]",
      "[id*='class' i]"
    ];

    const rootNode = isElementNode(root) ? root : null;
    const nodes = new Set(rootNode ? [rootNode] : []);
    for (const selector of selectors) {
      try {
        for (const node of root.querySelectorAll?.(selector) || []) {
          nodes.add(node);
        }
      } catch {
        // Ignore unsupported selectors on older pages.
      }
    }

    const results = [];
    for (const node of nodes) {
      if (!isElementNode(node) || node.matches("table") || !isVisible(node)) {
        continue;
      }
      if (node.closest("table") && node !== rootNode) {
        continue;
      }
      if (node.querySelector("table") || looksLikeSearchFilterNode(node)) {
        continue;
      }

      const text = normalizeText(node.innerText || node.textContent || "");
      if (text.length < 8 || text.length > 900) {
        continue;
      }
      if (node.querySelectorAll("*").length > 35 && !hasCourseClass(node)) {
        continue;
      }
      if (scoreTextForCourse(text) < 2) {
        continue;
      }

      const course = parseCourse(text, { source: "列表/卡片" }, false);
      if (isMeaningfulCourse(course, false)) {
        results.push(course);
      }
    }

    return results;
  }

  function extractFromPlainText(text, source) {
    const tabular = extractFromPlainTextTable(text, source);
    if (tabular.length) {
      return tabular;
    }

    return splitTextBlocks(text)
      .map((block) => parseCourse(block, { source }, false))
      .filter((course) => isMeaningfulCourse(course, false));
  }

  function extractFromPlainTextTable(text, source) {
    const lines = String(text)
      .replace(/\r/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

    if (lines.length < 2) {
      return [];
    }

    const rows = lines.map((line) => {
      if (line.includes("\t")) {
        return line.split(/\t+/).map((cell) => cell.trim());
      }
      return line.split(/\s{2,}/).map((cell) => cell.trim());
    });

    if (!rows.some((row) => row.length >= 3)) {
      return [];
    }

    const headerIndex = findHeaderRow(rows);
    if (headerIndex < 0) {
      return [];
    }

    const headerMap = buildHeaderMap(rows[headerIndex]);
    const results = [];
    for (let rowIndex = headerIndex + 1; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex];
      const rawText = row.join("\n");
      const context = { source };
      for (const [column, key] of Object.entries(headerMap)) {
        if (row[Number(column)]) {
          context[key] = row[Number(column)];
        }
      }
      const course = parseCourse(rawText, context, true);
      if (isMeaningfulCourse(course, true)) {
        results.push(course);
      }
    }
    return results;
  }

  function parseCourse(rawText, context = {}, trusted = false) {
    const text = normalizeText(rawText);
    if (!text) {
      return null;
    }

    const course = {
      courseName: cleanValue(context.courseName || findCourseName(text)),
      sections: cleanValue(context.sections || findSections(text) || normalizePeriod(context.period || "")),
      credits: cleanValue(context.credits || findCredits(text)),
      teacher: cleanValue(context.teacher || findTeacher(text)),
      weeks: cleanValue(context.weeks || findWeeks(text)),
      time: cleanTime(context.time || findTime(text)),
      courseCategory: cleanValue(context.courseCategory || findLabeledValue(text, FIELD_ALIASES.courseCategory, 80)),
      courseNature: cleanValue(context.courseNature || findLabeledValue(text, FIELD_ALIASES.courseNature, 80)),
      source: context.source || "网页",
      rawText: text
    };

    if (!course.time && (context.day || context.period)) {
      course.time = cleanValue([context.day, normalizePeriod(context.period || "")].filter(Boolean).join(" "));
    }
    if (!course.sections && context.period) {
      course.sections = cleanValue(normalizePeriod(context.period));
    }
    if (!course.courseName && trusted) {
      course.courseName = cleanValue(inferCourseName(text));
    }

    return course;
  }

  function findCourseName(text) {
    const labeled = findLabeledValue(text, ["课程名称", "课程名", "教学班名称", "科目"], 90);
    if (labeled) {
      return labeled;
    }

    const generic = findLabeledValue(text, ["课程"], 90, true);
    if (generic && !/代码|编号|类别|性质/.test(generic)) {
      return generic;
    }

    return inferCourseName(text);
  }

  function findCredits(text) {
    const labeled = findLabeledValue(text, FIELD_ALIASES.credits, 24);
    if (labeled) {
      const match = labeled.match(/\d+(?:\.\d+)?/);
      return match ? match[0] : labeled;
    }
    const labelMatch = text.match(/学分\s*[:：]?\s*(\d+(?:\.\d+)?)/);
    if (labelMatch) {
      return labelMatch[1];
    }
    const match = text.match(/(\d+(?:\.\d+)?)\s*学分/);
    return match ? match[1] : "";
  }

  function findTeacher(text) {
    const labeled = findLabeledValue(text, FIELD_ALIASES.teacher, 80);
    if (labeled) {
      return labeled;
    }

    const line = text
      .split("\n")
      .map((item) => item.trim())
      .find((item) => /(老师|教师|教授|讲师)/.test(item) && item.length <= 80);
    if (!line) {
      return "";
    }
    return line.replace(/^(任课教师|授课教师|主讲教师|任课老师|授课老师|教师姓名|教师|老师)\s*[:：]?\s*/, "");
  }

  function findWeeks(text) {
    const labeled = findLabeledValue(text, FIELD_ALIASES.weeks, 80);
    if (labeled) {
      return labeled;
    }
    const labelMatch = text.match(/(?:周次|周数)\s*[:：]?\s*([^\n,，;；|]+)/);
    if (labelMatch) {
      return labelMatch[1].trim();
    }
    return uniqueValues(text.match(new RegExp(WEEK_RANGE_RE.source, "g")) || []).join("、");
  }

  function findSections(text) {
    const labeled = findLabeledValue(text, FIELD_ALIASES.sections, 80);
    if (labeled) {
      return labeled;
    }
    const labelMatch = text.match(/(?:节次|节数|学时)\s*[:：]?\s*([^\n,，;；|]+)/);
    if (labelMatch) {
      return labelMatch[1].trim();
    }
    const matches = text.match(SECTION_GLOBAL_RE);
    return matches ? uniqueValues(matches).join("、") : "";
  }

  function findTime(text) {
    const labeled = findLabeledValue(text, FIELD_ALIASES.time.filter((label) => label !== "星期"), 120);
    if (labeled) {
      return labeled;
    }

    const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
    const timeLine = lines.find((line) => {
      if (line.length > 140) {
        return false;
      }
      return WEEKDAY_RE.test(line) || TIME_RANGE_RE.test(line) || SECTION_RE.test(line);
    });

    return timeLine || "";
  }

  function inferCourseName(text) {
    const lines = text.split("\n").map((line) => cleanValue(line)).filter(Boolean);
    const labeled = lines
      .map((line) => findLabeledValue(line, ["课程名称", "课程名", "教学班名称", "科目"], 90))
      .find(Boolean);
    if (labeled) {
      return labeled;
    }

    for (const line of lines) {
      const value = cleanValue(line);
      if (!value || value.length > 90 || !isLikelyCourseNameCell(value)) {
        continue;
      }
      return value;
    }

    return "";
  }

  function findLabeledValue(text, labels, maxLength = 120, requireColon = false) {
    const lines = normalizeText(text).split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      for (const label of labels) {
        const escaped = escapeRegExp(label);
        const separator = requireColon ? "\\s*[:：]\\s*" : "\\s*[:：]?\\s*";
        const regex = new RegExp(`${escaped}${separator}([^\\n,，;；|]+)`, "i");
        const match = line.match(regex);
        if (match?.[1]) {
          return match[1].trim().slice(0, maxLength);
        }
        const labelOnlyRegex = new RegExp(`^${escaped}\\s*[:：]?\\s*$`, "i");
        if (labelOnlyRegex.test(line)) {
          const next = lines[index + 1]?.trim();
          if (next && !fieldKeyForHeader(next) && !isDetailActionText(next)) {
            return next.slice(0, maxLength);
          }
        }
      }
    }
    return "";
  }

  function isMeaningfulCourse(course, trusted) {
    if (!course?.courseName) {
      return false;
    }
    if (isRejectedCourseName(course.courseName)) {
      return false;
    }
    if (isHeaderish(course.courseName) || isDetailActionText(course.courseName) || isLikelyNonCourseCell(course.courseName)) {
      return false;
    }
    if (trusted) {
      return true;
    }
    return Boolean(course.teacher || course.weeks || course.time || course.sections || course.credits || scoreTextForCourse(course.rawText) >= 3);
  }

  function scoreTextForCourse(text) {
    const value = normalizeText(text);
    let score = 0;
    if (/(课程名称|课程名|教学班名称|课程|科目)/.test(value)) score += 2;
    if (/(任课教师|授课教师|主讲教师|任课老师|授课老师|教师姓名|教师|老师)/.test(value)) score += 1;
    if (/学分/.test(value)) score += 1;
    if (WEEK_RANGE_RE.test(value) || /(授课周次|上课周次|周次|周数|上课周|教学周)/.test(value)) score += 1;
    if (SECTION_RE.test(value) || /(节次|节数|课节|总学时|学时)/.test(value)) score += 1;
    if (WEEKDAY_RE.test(value) || TIME_RANGE_RE.test(value) || /(上课星期|上课时间|上课安排)/.test(value)) score += 1;
    return score;
  }

  function buildTableGrid(table) {
    const grid = [];
    const rows = Array.from(table.rows || []);
    rows.forEach((row, rowIndex) => {
      grid[rowIndex] ||= [];
      let colIndex = 0;
      for (const cell of Array.from(row.cells || [])) {
        while (grid[rowIndex][colIndex]) {
          colIndex += 1;
        }

        const text = normalizeText(cell.innerText || cell.textContent || "");
        const rowSpan = Math.max(1, Number(cell.rowSpan) || 1);
        const colSpan = Math.max(1, Number(cell.colSpan) || 1);
        for (let rowOffset = 0; rowOffset < rowSpan; rowOffset += 1) {
          grid[rowIndex + rowOffset] ||= [];
          for (let colOffset = 0; colOffset < colSpan; colOffset += 1) {
            grid[rowIndex + rowOffset][colIndex + colOffset] = {
              text,
              cell,
              isOrigin: rowOffset === 0 && colOffset === 0
            };
          }
        }
        colIndex += colSpan;
      }
    });
    return grid;
  }

  function findHeaderRow(rows) {
    const limit = Math.min(rows.length, 8);
    for (let index = 0; index < limit; index += 1) {
      const keys = new Set(rows[index].map(fieldKeyForHeader).filter(Boolean));
      if ((keys.has("courseName") && keys.size >= 2) || keys.size >= 3) {
        return index;
      }
    }
    return -1;
  }

  function buildHeaderMap(headerRow) {
    const map = {};
    headerRow.forEach((text, index) => {
      const key = fieldKeyForHeader(text);
      if (key && !Object.values(map).includes(key)) {
        map[index] = key;
      }
    });
    return map;
  }

  function fieldKeyForHeader(text) {
    const value = oneLine(text).replace(/\s+/g, "");
    if (!value || value.length > 28 || isWeekdayText(value) || isPeriodText(value)) {
      return "";
    }
    if (/课程名称|课程名|教学班名称|教学班|科目|^课程$|^名称$/.test(value)) return "courseName";
    if (/课程学分|学分/.test(value)) return "credits";
    if (/任课教师|授课教师|主讲教师|任课老师|授课老师|教师姓名|教师|老师/.test(value)) return "teacher";
    if (/起止周|授课周次|上课周次|上课周|教学周|周次|周数/.test(value)) return "weeks";
    if (/上课节次|上课节数|节次|节数|课节|总学时|学时/.test(value)) return "sections";
    if (/上课时间|上课安排|上课日期|上课星期|时间|星期/.test(value)) return "time";
    if (/课程类别|课程类型|^类别$/.test(value)) return "courseCategory";
    if (/课程性质|^性质$/.test(value)) return "courseNature";
    return "";
  }

  function looksLikeHeaderRow(row) {
    const keys = new Set(row.map(fieldKeyForHeader).filter(Boolean));
    return keys.size >= 2;
  }

  function headersByColumn(grid, predicate) {
    const headers = {};
    const maxRows = Math.min(grid.length, 4);
    for (let rowIndex = 0; rowIndex < maxRows; rowIndex += 1) {
      const row = grid[rowIndex] || [];
      for (let colIndex = 0; colIndex < row.length; colIndex += 1) {
        const text = oneLine(row[colIndex]?.text || "");
        if (!headers[colIndex] && predicate(text)) {
          headers[colIndex] = text;
        }
      }
    }
    return headers;
  }

  function headersByRow(grid, predicate) {
    const headers = {};
    for (let rowIndex = 0; rowIndex < grid.length; rowIndex += 1) {
      const row = grid[rowIndex] || [];
      const maxCols = Math.min(row.length, 4);
      for (let colIndex = 0; colIndex < maxCols; colIndex += 1) {
        const text = oneLine(row[colIndex]?.text || "");
        if (!headers[rowIndex] && predicate(text)) {
          headers[rowIndex] = text;
        }
      }
    }
    return headers;
  }

  function splitCellBlocks(text) {
    const blocks = splitTextBlocks(text);
    if (blocks.length > 1) {
      return blocks;
    }
    return [normalizeText(text)].filter(Boolean);
  }

  function splitTextBlocks(text) {
    const raw = String(text).replace(/\r/g, "\n").replace(/\u00a0/g, " ");
    let blocks = raw
      .split(/\n\s*\n|[-=]{3,}/)
      .map(normalizeText)
      .filter((block) => block.length >= 4);

    if (blocks.length === 1 && blocks[0].length > 350) {
      blocks = raw
        .split("\n")
        .map(normalizeText)
        .filter((line) => line.length >= 4 && scoreTextForCourse(line) >= 2);
    }

    return blocks;
  }

  function teachingClassKey(course) {
    return [course.courseName, course.courseNumber, course.courseTotalNumber, course.classNumber,
      course.teacher, course.weeks, course.time, course.sections, course.credits,
      course.courseCategory, course.courseNature].join("|").toLowerCase().replace(/\s+/g, "");
  }

  function dedupeCourses(courses) {
    const seen = new Set();
    const result = [];
    for (const course of courses) {
      if (!course?.courseName) {
        continue;
      }
      const normalized = normalizeCourse(course);
      const key = teachingClassKey(normalized);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(normalized);
      }
    }
    return result;
  }

  function normalizeCourse(course) {
    return {
      courseName: cleanValue(course.courseName),
      courseNumber: cleanValue(course.courseNumber),
      courseTotalNumber: cleanValue(course.courseTotalNumber),
      classNumber: cleanValue(course.classNumber),
      sections: cleanValue(course.sections),
      credits: cleanValue(course.credits),
      teacher: cleanValue(course.teacher),
      weeks: cleanValue(course.weeks),
      time: cleanTime(course.time),
      courseCategory: cleanValue(course.courseCategory),
      courseNature: cleanValue(course.courseNature),
      source: cleanValue(course.source),
      rawText: normalizeText(course.rawText || "")
    };
  }

  function cleanValue(value) {
    // A label must be delimited: “星期一” and “课程与教学论” are data.
    return oneLine(value).replace(LABEL_PREFIX, "").trim();
  }

  function cleanTime(value) {
    return cleanValue(normalizeText(value).replace(/\n+/g, "；"));
  }

  function normalizeText(value) {
    return String(value || "")
      .replace(/\u00a0/g, " ")
      .replace(/\r/g, "\n")
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join("\n")
      .trim();
  }

  function oneLine(value) {
    return normalizeText(value).replace(/\n+/g, " ").trim();
  }

  function uniqueValues(values) {
    return [...new Set(values.map((value) => oneLine(value)).filter(Boolean))];
  }

  function isWeekdayText(text) {
    const value = oneLine(text);
    return value.length <= 12 && WEEKDAY_RE.test(value);
  }

  function isPeriodText(text) {
    const value = oneLine(text);
    if (!value || value.length > 24) {
      return false;
    }
    return /^(上午|下午|晚上|早上|中午)$/.test(value) || /^第?\s*\d{1,2}\s*(?:[-~至到\u2013\u2014]\s*\d{1,2})?\s*节?$/.test(value);
  }

  function isLikelyHeaderOnly(text) {
    return /^(课程|课程名称|星期|节次|时间|上午|下午|晚上|教师|老师|周次|周数)$/.test(oneLine(text));
  }

  function isHeaderish(text) {
    return /(课程名称|课程名|任课教师|授课教师|主讲教师|学分|周次|周数|节次|节数)/.test(oneLine(text));
  }

  function isRejectedCourseName(value) {
    const text = oneLine(value);
    const compactText = text.replace(/\s+/g, "");
    if (!text) {
      return true;
    }
    return /^(本班课程|方案内课程|方案外课程|校公选课|必修未通过课程.*|体育课程|辅修专业及辅修学士学位课程|MOOC|全校课程选课校验|退出|EXIT|TOP|上一页|下一页|版权信息|--请选择--)$/.test(compactText);
  }

  function isLikelyCourseNameCell(value) {
    const text = oneLine(value);
    if (!text || text.length > 90 || isRejectedCourseName(text) || isHeaderish(text) || isDetailActionText(text) || isLikelyNonCourseCell(text)) {
      return false;
    }
    if (/^\d+(?:\.\d+)?$/.test(text) || /^[A-Z0-9_-]{4,}$/i.test(text)) {
      return false;
    }
    if (/(课程代码|课程编号|课程序号|课程号|课程总号|课程类别|课程性质|可选班级数|开课单位|学分|教师|老师|周次|周数|上课|时间|星期|节次|节数|地点|教室|校区|容量|备注|考试|班级|学院)/.test(text)) {
      return false;
    }
    return /[\u4e00-\u9fffA-Za-z]/.test(text);
  }

  function isLikelyNonCourseCell(value) {
    const text = oneLine(value).replace(/\s+/g, "");
    return /^(必修|选修|限选|任选|公共必修|公共选修|专业必修|专业选修|基本通识课|核心通识课|一般通识课|通识课|公共课|专业课|学科基础课|专业核心课|实践教学|实验课|理论课|考试|考查|正常|已选|未选|可选|不可选|冲突|不冲突|是|否|无|有)$/.test(text);
  }

  function isLikelyCategoryOnlyRow(row, context) {
    const name = oneLine(context.courseName || "").replace(/\s+/g, "");
    if (isRejectedCourseName(name)) {
      return true;
    }
    const nonEmpty = uniqueValues(row);
    if (nonEmpty.length <= 2 && nonEmpty.some((value) => isRejectedCourseName(value))) {
      return true;
    }
    return false;
  }

  function normalizePeriod(value) {
    const text = oneLine(value);
    if (!text) {
      return "";
    }
    if (/节/.test(text) || /上午|下午|晚上|早上|中午/.test(text)) {
      return text;
    }
    if (/^\d{1,2}\s*(?:[-~至到\u2013\u2014]\s*\d{1,2})?$/.test(text)) {
      return `第${text}节`;
    }
    return text;
  }

  function hasCourseClass(node) {
    const value = `${node.className || ""} ${node.id || ""}`.toLowerCase();
    return /course|lesson|class|kc|kecheng/.test(value);
  }

  function isVisible(element) {
    if (!isElementNode(element) || typeof element.getBoundingClientRect !== "function") {
      return false;
    }
    const view = element.ownerDocument?.defaultView || window;
    const style = view.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isElementNode(node) {
    return Boolean(node && node.nodeType === 1 && typeof node.querySelectorAll === "function");
  }

  function isTableElement(node) {
    return isElementNode(node) && String(node.tagName || "").toLowerCase() === "table";
  }

  function isConnectedElement(element) {
    return Boolean(element?.isConnected || element?.ownerDocument?.contains?.(element));
  }

  function getQueryableRoots(root) {
    const roots = [];
    const seen = new Set();

    const visit = (node, depth = 0) => {
      if (!isElementNode(node) || seen.has(node) || depth > 2) {
        return;
      }
      seen.add(node);
      roots.push(node);

      for (const frame of node.querySelectorAll?.("iframe") || []) {
        const body = getFrameBody(frame);
        if (body) {
          visit(body, depth + 1);
        }
      }
    };

    visit(root);
    return roots;
  }

  function getFrameBody(frame) {
    try {
      return frame.contentDocument?.body || frame.contentWindow?.document?.body || null;
    } catch {
      return null;
    }
  }

  function getElementText(element) {
    const chunks = [];
    const seen = new Set();
    for (const root of getQueryableRoots(element)) {
      const text = normalizeText(root.innerText || root.textContent || "");
      if (text && !seen.has(text)) {
        seen.add(text);
        chunks.push(text);
      }
    }
    return normalizeText(chunks.join("\n"));
  }

  function queryTables(root) {
    const tables = [];
    for (const currentRoot of getQueryableRoots(root)) {
      if (isTableElement(currentRoot)) {
        tables.push(currentRoot);
      }
      tables.push(...(currentRoot.querySelectorAll?.("table") || []));
    }
    return uniqueElements(tables);
  }

  function looksLikeSearchFilterTable(table) {
    const text = normalizeText(table.innerText || table.textContent || "");
    const formSignals = (text.match(/--请选择--|是否冲突|是否Mooc|开始节次|结束节次|课程总号|查询|搜索|重置|筛选/g) || []).length;
    const resultSignals = (text.match(/课程号|课程选号|课程名称|可选班级数|任课教师|授课教师|周次|上课时间|上课安排/g) || []).length;
    return formSignals >= 3 && resultSignals < 4;
  }

  function looksLikeSearchFilterNode(node) {
    const text = normalizeText(node.innerText || node.textContent || "");
    const filterMatches = (text.match(/--请选择--|是否冲突|开课单位|是否Mooc|课程性质|课程类别|文\s*\/\s*理|开始节次|结束节次|课程总号|查询|搜索/g) || []).length;
    return filterMatches >= 3;
  }

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function resultStorage(result) {
    const hostKey = resultKeyForHost(location.host);
    // Keep only the authoritative host copy for large catalogues. The older
    // lastResult fallback would otherwise duplicate nearly the entire quota.
    return {
      [LAST_RESULT_KEY]: JSON.stringify(result).length > 500000 ? null : result,
      [hostKey]: result
    };
  }

  async function saveResult(result) {
    await storageSet(resultStorage(result));
  }

  function storageGet(keys) {
    return new Promise((resolve, reject) => chrome.storage.local.get(keys, (data) => {
      if (chrome.runtime.lastError) reject(new Error("无法读取课程缓存，请重新加载插件后重试"));
      else resolve(data);
    }));
  }

  function storageSet(items) {
    return new Promise((resolve, reject) => chrome.storage.local.set(items, () => {
      if (chrome.runtime.lastError) reject(new Error("无法保存课程缓存，请减少读取页数或清理旧缓存后重试"));
      else resolve();
    }));
  }

  function resultKeyForHost(host) {
    return host ? `courseScraper:last:${host}` : "";
  }

  function notifyProgress(text, tone = "") {
    try {
      chrome.runtime.sendMessage(
        {
          source: CONTENT_SOURCE,
          type: "SCRAPE_PROGRESS",
          text,
          tone
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch {
      // The popup may be closed.
    }
  }

  function notifyError(error) {
    try {
      chrome.runtime.sendMessage(
        {
          source: CONTENT_SOURCE,
          type: "SCRAPE_ERROR",
          error
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch {
      // The popup may be closed.
    }
  }

  function notifyPopup(result) {
    try {
      chrome.runtime.sendMessage(
        {
          source: CONTENT_SOURCE,
          type: "SCRAPE_RESULT",
          result
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch {
      // The popup may be closed. The result is already saved in storage.
    }
  }

  function notifyPreviewDone(count) {
    try {
      chrome.runtime.sendMessage(
        {
          source: CONTENT_SOURCE,
          type: "PREVIEW_DONE",
          count
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch {
      // The popup may be closed while the page preview remains visible.
    }
  }

  function startPicker() {
    stopPicker();

    const highlight = document.createElement("div");
    highlight.id = "course-scraper-highlight";
    Object.assign(highlight.style, {
      position: "fixed",
      zIndex: "2147483646",
      pointerEvents: "none",
      border: "2px solid #1463ff",
      background: "rgba(20, 99, 255, 0.10)",
      boxShadow: "0 0 0 99999px rgba(15, 23, 42, 0.10)",
      borderRadius: "6px",
      display: "none"
    });

    const tip = document.createElement("div");
    tip.id = "course-scraper-tip";
    tip.textContent = "点击要爬取的课程区域，Esc 取消";
    Object.assign(tip.style, {
      position: "fixed",
      left: "16px",
      bottom: "16px",
      zIndex: "2147483647",
      padding: "8px 10px",
      borderRadius: "7px",
      background: "#172033",
      color: "#fff",
      font: "13px/1.4 system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
      boxShadow: "0 8px 28px rgba(0, 0, 0, 0.24)"
    });

    document.documentElement.append(highlight, tip);

    picker = {
      highlight,
      tip,
      target: null,
      move: (event) => {
        const rawTarget = document.elementFromPoint(event.clientX, event.clientY);
        const target = pickUsefulElement(rawTarget);
        picker.target = target;
        updateHighlight(highlight, target);
      },
      click: async (event) => {
        event.preventDefault();
        event.stopPropagation();
        const target = picker.target || pickUsefulElement(event.target);
        stopPicker();

        const result = buildResult(target, "框选区域");
        await saveResult(result);
        notifyPopup(result);
        showToast(`框选爬取完成：${result.courses.length} 门课程`);
      },
      keydown: (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          stopPicker();
          showToast("已取消框选");
        }
      }
    };

    document.addEventListener("mousemove", picker.move, true);
    document.addEventListener("click", picker.click, true);
    document.addEventListener("keydown", picker.keydown, true);
  }

  function stopPicker() {
    if (!picker) {
      return;
    }
    document.removeEventListener("mousemove", picker.move, true);
    document.removeEventListener("click", picker.click, true);
    document.removeEventListener("keydown", picker.keydown, true);
    picker.highlight.remove();
    picker.tip.remove();
    picker = null;
  }

  function pickUsefulElement(rawTarget) {
    let node = isElementNode(rawTarget) ? rawTarget : document.body;
    if (node.id === "course-scraper-highlight" || node.id === "course-scraper-tip") {
      node = document.body;
    }

    let best = node;
    let current = node;
    let depth = 0;
    while (current && current !== document.body && depth < 8) {
      const text = normalizeText(current.innerText || current.textContent || "");
      const matchesUsefulShape = current.matches?.(
        "table, tbody, tr, td, th, li, article, section, main, [role='row'], [class*='course' i], [id*='course' i], [class*='lesson' i], [id*='lesson' i]"
      );

      if (matchesUsefulShape && text.length >= 4 && text.length <= 8000) {
        best = current;
        if (current.matches("table, section, article, main") || scoreTextForCourse(text) >= 2) {
          break;
        }
      }

      current = current.parentElement;
      depth += 1;
    }

    return best || document.body;
  }

  function updateHighlight(highlight, target) {
    if (!target || !isElementNode(target)) {
      highlight.style.display = "none";
      return;
    }
    const rect = target.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      highlight.style.display = "none";
      return;
    }

    Object.assign(highlight.style, {
      display: "block",
      left: `${Math.max(0, rect.left)}px`,
      top: `${Math.max(0, rect.top)}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`
    });
  }

  function showToast(text) {
    const old = document.getElementById("course-scraper-toast");
    old?.remove();

    const toast = document.createElement("div");
    toast.id = "course-scraper-toast";
    toast.textContent = text;
    Object.assign(toast.style, {
      position: "fixed",
      right: "16px",
      bottom: "16px",
      zIndex: "2147483647",
      maxWidth: "320px",
      padding: "9px 11px",
      borderRadius: "7px",
      background: "#0a7a50",
      color: "#ffffff",
      font: "13px/1.4 system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
      boxShadow: "0 8px 28px rgba(0, 0, 0, 0.24)"
    });
    document.documentElement.append(toast);
    setTimeout(() => toast.remove(), 2600);
  }
})();
