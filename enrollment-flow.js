// The only path to a website selection is a review in EnrollmentPanel.
// This session holds no authentication data and never starts on page load.
(() => {
  const id = value => String(value ?? "").normalize("NFKC").trim();
  const actionText = button => id(button?.tagName === "INPUT" ? button.value : button?.innerText ?? button?.textContent).replace(/\s/g, "");

  function open({ courses, label, attempted }, site) {
    const { isVisible, sleep } = site;
    const version = chrome.runtime.getManifest().version;
    const path = location.pathname;
    let generation = 0, timer = null, watch = null, busy = false, closed = false;
    let choice = null, opening = false;
    let rows = [], notice = "点「核对本栏目」跨页查找，或点「定位」找一个班。切换栏目后请重新核对。";
    const panel = EnrollmentPanel.mount({ courses, label, onAction });

    function render() {
      if (!closed && panel.connected()) panel.render({ rows, notice, busy, watch, choice: choice?.view || null });
    }

    function releaseChoice() {
      choice?.observer.disconnect();
      choice = null;
      opening = false;
    }

    function cancel(message) {
      generation++;
      releaseChoice();
      clearTimeout(timer);
      timer = null;
      watch = null;
      busy = false;
      notice = message;
    }

    function close() {
      if (closed) return;
      closed = true;
      cancel("");
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("click", manualAction, true);
      window.removeEventListener("pagehide", close);
      panel.close();
    }

    function manualAction(event) {
      if (event.target?.id === "szu-enrollment-panel") return;
      // The user can also finish either action in the official card.
      // Release the corresponding review before the site's handlers run.
      if (choice && choice.form.contains(event.target)) {
        const action = event.target.closest("button");
        if (action && (action === choice.confirm || action === choice.cancel)) {
          const { index } = choice;
          finishChoice(index, action === choice.confirm);
          return;
        }
      }
      // A manual change on the site may change the selection, category or
      // account. Never compete with a manual action or resume silently.
      if ((watch || opening) && event.isTrusted) {
        cancel("检测到网页操作，已停止自动操作，请核对官网。");
        render();
      }
    }

    function visibility() {
      if (document.hidden && (busy || watch || choice)) {
        cancel("选课页已转入后台，任务已停止。");
        render();
      }
    }

    function check(run) {
      if (run !== generation || closed || !panel.connected()) throw new Error("任务已结束");
      if (document.hidden || location.pathname !== path || chrome.runtime.getManifest().version !== version) {
        throw new Error("页面或插件已变化，请重新打开按表选课。");
      }
      site.ensureSessionActive();
      const overlays = document.querySelectorAll(
        "dialog[open],[role=dialog],[aria-modal=true],.layui-layer-dialog,.modal.show,.modal.in,.el-message-box," +
        ".geetest_panel,.geetest_panel_box,[class*='captcha' i],iframe[src*='captcha' i]"
      );
      if ([...overlays].some(isVisible)) throw new Error("请先在官网处理弹窗或验证，任务已停止。");
      if (!choice && !opening && openForms().length) {
        throw new Error("官网已打开志愿框，请先在原卡片上完成或取消，再重新定位。");
      }
      const warnings = document.querySelectorAll("[role=alert],.layui-layer-content,.el-message,.toast,.alert,.error");
      if ([...warnings].some(el => isVisible(el) && /操作频繁|稍后再试|访问受限|登录过期|重新登录|验证码|系统繁忙|请求过多/.test(el.textContent))) {
        throw new Error("官网提示限制或需要验证，任务已停止。");
      }
    }

    function openForms() {
      return [...document.querySelectorAll(".cv-course-card > .cv-operate")].filter(el =>
        isVisible(el) && !el.closest("[hidden],[aria-hidden=true]") && /请选择志愿/.test(actionText(el)));
    }

    // Associate cards with their own course row, never an adjacent row or
    // an arbitrary button elsewhere on the page.
    function groups() {
      const result = [];
      for (const row of document.querySelectorAll(".cv-body > .cv-row")) {
        if (!isVisible(row) || row.closest(".cv-course-table")) continue;
        const course = site.parseStructuredCourseRow(row);
        const trigger = row.querySelector(":scope > .cv-class");
        if (!course.courseNumber || (!trigger && !course.classNumber)) continue;
        result.push({ course, row, trigger });
      }
      return result;
    }

    function entries(list = groups()) {
      const output = [];
      for (const { course, row, trigger } of list) {
        if (!trigger) {
          output.push({ course, node: row });
          continue;
        }
        for (const node of row.querySelectorAll(".cv-course-card")) {
          if (!isVisible(node)) continue;
          const [parsed] = site.extractSzuTeachingClassCards(node, course);
          if (parsed) output.push({ course: parsed, node });
        }
      }
      return output;
    }

    function read(course, cards) {
      const match = EnrollmentMatch.inspect(course, cards, isVisible);
      if (attempted.has(id(course.courseNumber)) && match.state !== "selected") {
        return { state: "pending", text: "本页已点过该课，请核对官网结果" };
      }
      if ((match.state === "ready" || match.state === "full") && cards.some(other =>
        other.node !== match.node && id(other.course.courseNumber) === id(course.courseNumber)
        && EnrollmentMatch.inspect(other.course, [other], isVisible).state === "selected")) {
        return { state: "blocked", text: "同一课程其他班已有志愿，请在官网核对", node: match.node };
      }
      return {
        ...match, actionLabel: match.actionLabel ?? actionText(match.button),
        canWatch: match.state === "full" || match.state === "ready"
      };
    }

    function readAll() {
      const cards = entries();
      return courses.map(course => read(course, cards));
    }

    function highlight(node) {
      if (!node?.isConnected) return;
      node.scrollIntoView?.({ block: "center", inline: "center" });
      node.animate?.([{ outline: "3px solid #008675" }, { outline: "3px solid transparent" }], { duration: 2600 });
    }

    const expanded = row => [...row.querySelectorAll(".cv-course-card")].some(isVisible);
    async function unfold(group, run, refresh = false) {
      const { row, trigger } = group;
      if (!trigger) return;
      const toggle = () => {
        check(run);
        if (!row.isConnected || !site.isTeachingClassTrigger(trigger) || !site.isCourseDetailControl(trigger)
          || !site.clickElementSafely(trigger)) throw new Error("无法安全展开教学班，请在官网手动展开。");
      };
      if (refresh && expanded(row)) {
        toggle();
        await sleep(350);
        check(run);
        if (expanded(row)) throw new Error("教学班列表未能刷新，请在官网核对。");
      }
      if (expanded(row)) return;
      toggle();
      for (let retry = 0; retry < 24; retry++) {
        await sleep(200);
        check(run);
        if (expanded(row)) return;
      }
      throw new Error("教学班列表未加载，已停止，请检查选课页面。");
    }

    async function turn(direction, run) {
      check(run);
      const control = site.findPageControl(direction);
      if (!control) return false;
      const key = site.pageSignature();
      await sleep(800);
      check(run);
      if (!key || key !== site.pageSignature() || !site.dispatchPageClick(control, direction)
        || !await site.waitForPageChange(key)) throw new Error("翻页未完成，请检查当前栏目。");
      check(run);
      return true;
    }

    // Locate one item or collect a read-only summary across the current
    // category. Off-page matches must be located again before any action.
    async function search(index, run) {
      const single = Number.isInteger(index);
      const wanted = (single ? [courses[index]] : courses).filter(EnrollmentMatch.validTarget);
      const includes = group => wanted.some(c => id(c.courseNumber) === id(group.course.courseNumber)
        && (group.trigger || id(c.classNumber) === id(group.course.classNumber)));
      if (!wanted.length) return;
      if (!single || !groups().some(includes)) {
        for (let back = 0; back < 50 && await turn("previous", run); back++) check(run);
      }
      const found = new Map();
      const visited = new Set();
      for (let page = 1; page <= 50; page++) {
        check(run);
        const key = site.pageSignature();
        if (!key || visited.has(key)) break;
        visited.add(key);
        notice = `正在核对本栏目，已查找 ${page} 页…`;
        render();
        for (const group of groups().filter(includes)) {
          check(run);
          if (!expanded(group.row) && group.trigger) await sleep(400);
          await unfold(group, run);
          check(run);
          // Some site versions collapse sibling rows as the next one opens.
          const cards = entries([group]);
          for (const [i, course] of courses.entries()) {
            if (id(course.courseNumber) !== id(group.course.courseNumber)) continue;
            const match = read(course, cards);
            if (match.node || match.state === "ambiguous") found.set(i, { state: "listed", text: match.text + " · 请先定位" });
          }
        }
        if (single && found.has(index)) break;
        if (!single && wanted.every(c => found.has(courses.indexOf(c)))) break;
        if (page === 50 || !await turn("next", run)) break;
      }
      check(run);
      rows = readAll().map((row, i) => row.state === "missing" && found.has(i) ? found.get(i) : row);
      if (single) {
        const item = rows[index];
        highlight(item.node);
        notice = item.state === "missing" ? "本栏目未找到该班，请切到对应栏目再定位。" : item.text;
      } else {
        notice = `已核对 ${visited.size} 页，找到 ${found.size} 项。未找到的课请切换栏目后再查。`;
      }
    }

    // On this site the second step hides the teacher and timetable. Bind
    // the review to the original card, its parent and the exact controls.
    function verifyChoice(target) {
      check(target.run);
      const { node, row, index } = target;
      const course = courses[index];
      const group = groups().find(g => g.row === row);
      const active = EnrollmentMatch.preference(node, isVisible);
      if (!node.isConnected || node.closest(".cv-row") !== row || !group
        || id(group.course.courseNumber) !== id(course.courseNumber)
        || id(group.course.courseName) !== id(course.courseName)
        || id(group.course.courseTotalNumber) !== target.total
        || site.pageSignature() !== target.page || openForms().length !== 1
        || !active || active.form !== target.form || active.selector !== target.selector
        || attempted.has(id(course.courseNumber))) {
        throw new Error("班级或志愿框已变化，请在官网核对。");
      }
      const info = node.querySelector(".cv-info");
      if (info) {
        const [parsed] = site.extractSzuTeachingClassCards(node, group.course);
        if (info !== target.info || !parsed || id(parsed.classNumber) !== id(course.classNumber)
          || !EnrollmentMatch.sameClass(course, parsed)) {
          throw new Error("教学班资料已变化，请在官网核对。");
        }
      }
      if (entries().some(other => other.node !== node && id(other.course.courseNumber) === id(course.courseNumber)
        && (id(other.course.classNumber) === id(course.classNumber)
          || EnrollmentMatch.inspect(other.course, [other], isVisible).state === "selected"))) {
        throw new Error("同一课程已有其他志愿或重复班号，请在官网核对。");
      }
      return active;
    }

    function refreshChoice() {
      if (!choice) return;
      try {
        const live = verifyChoice(choice);
        const canConfirm = Boolean(live.confirm && live.confirm === choice.confirm);
        const canCancel = Boolean(live.cancel && live.cancel === choice.cancel);
        choice.view = {
          index: choice.index, rank: live.rank, canConfirm, canCancel,
          reason: canConfirm ? "" : "志愿或按钮状态无法确认，请在官网处理。"
        };
        notice = "请核对官网志愿顺序。打开志愿框不会提交。";
      } catch (error) {
        cancel(error.message);
        rows = readAll();
      }
      render();
    }

    function finishChoice(index, submitting) {
      const code = id(courses[index].courseNumber);
      if (submitting) attempted.add(code);
      releaseChoice();
      const run = ++generation;
      notice = submitting ? "已点「选择」，请核对官网结果。" : "已点「取消」，可重新选择教学班。";
      rows[index] = { state: "pending", text: notice };
      render();
      // Native clicks are captured before the website's click handler.
      // Read back after it runs, never equate a click with registration.
      queueMicrotask(() => {
        if (closed || generation !== run) return;
        rows = readAll();
        render();
      });
    }

    function completeChoice(index, submitting, rank) {
      if (!choice || choice.index !== index) return;
      const live = verifyChoice(choice);
      const button = submitting ? live.confirm : live.cancel;
      if (!button || button !== (submitting ? choice.confirm : choice.cancel)
        || (submitting && (!rank || rank !== choice.view.rank || live.rank !== rank))) {
        refreshChoice();
        return;
      }
      finishChoice(index, submitting);
      button.click();
    }

    async function openChoice(live, index, run, autoRank) {
      const node = live.node;
      const row = node.closest(".cv-row");
      const direct = live.button !== node;
      const code = id(courses[index].courseNumber);
      const target = {
        index, node, row, run, info: node.querySelector(".cv-info"),
        page: site.pageSignature(), total: id(site.parseStructuredCourseRow(row).courseTotalNumber)
      };
      if (!target.page) throw new Error("无法核对当前课程列表，请重新定位。");
      opening = busy = true;
      notice = direct ? "已点击一次，请在官网确认并核对结果。" : "正在打开该教学班的志愿框…";
      if (direct) {
        // A literal enrolment button may submit immediately, or may open
        // the same inline choice. Keep it locked unless we see the latter.
        attempted.add(code);
        rows[index] = { state: "pending", text: "已点官网入口，请核对结果" };
        panel.minimize();
      }
      render();
      try {
        highlight(node);
        live.button.click();
        // Wait for the site's transition, never click the card twice.
        for (let retry = 0; retry < 12; retry++) {
          await sleep(150);
          check(run);
          const active = EnrollmentMatch.preference(node, isVisible);
          if (!active) {
            if (direct && (!node.isConnected || retry >= 4)) return;
            continue;
          }
          if (autoRank && active.rank === autoRank) {
            // The initial text may just be the site's default while it
            // resolves the available ranks. Recheck before acting on it.
            await sleep(350);
            check(run);
          }
          const observer = new MutationObserver(refreshChoice);
          if (direct) attempted.delete(code);
          choice = { ...target, ...active, observer };
          observer.observe(row, { childList: true, attributes: true, characterData: true, subtree: true });
          opening = busy = false;
          refreshChoice();
          if (choice && autoRank === "第一志愿" && active.rank === autoRank && choice.view.canConfirm) {
            completeChoice(index, true, autoRank);
          }
          if (choice) panel.avoid?.(choice.form);
          return;
        }
        throw new Error("未找到这个班的志愿框，请在官网核对。不会自动重试。");
      } finally {
        if (generation === run) opening = busy = false;
      }
    }

    // Recheck the live action immediately before the one permitted attempt.
    async function select(index, run, automatic, autoRank) {
      check(run);
      const expected = rows[index];
      const live = read(courses[index], entries());
      rows[index] = live;
      if (expected?.state !== "ready" || live.state !== "ready" || expected.button !== live.button
        || expected.actionLabel !== live.actionLabel || !live.button?.isConnected) {
        throw new Error("班级或选课状态已变化，未点击，请重新核对。");
      }
      if (automatic && (!(live.seats > 0) || (live.kind !== "card" && !/^(选课|选择该班|选择该教学班)$/.test(live.actionLabel)))) {
        throw new Error("未确认有可选余位或需选择志愿，仅提醒，请本人核对。");
      }
      if (live.kind === "card") return openChoice(live, index, run, automatic ? autoRank : null);
      if (automatic && autoRank) {
        panel.expand?.();
        throw new Error("该入口没有可核对的志愿顺序，请手动确认。");
      }
      if (live.node.matches(".cv-course-card")) return openChoice(live, index, run, null);
      attempted.add(id(courses[index].courseNumber));
      rows[index] = { state: "pending", text: "已点官网入口，请核对结果" };
      notice = "已点击一次，请在官网确认并核对结果。";
      busy = false;
      panel.minimize();
      render();
      live.button.click();
    }

    function schedule(run) {
      timer = setTimeout(() => tick(run), watch.interval * 1000);
    }

    async function tick(run) {
      if (!watch || generation !== run) return;
      try {
        check(run);
        const { index, auto, page, rank } = watch;
        const course = courses[index];
        if (site.pageSignature() !== page) throw new Error("课程列表已切换，监测已停止。");
        const matches = groups().filter(group => id(group.course.courseNumber) === id(course.courseNumber)
          && (group.trigger || id(group.course.classNumber) === id(course.classNumber)));
        if (matches.length !== 1) throw new Error("目标课程已变化，监测已停止。");
        const before = read(course, entries());
        if (!before.canWatch) throw new Error(before.text + "，监测已停止。");
        await unfold(matches[0], run, true);
        await sleep(400);
        check(run);
        if (site.pageSignature() !== page) throw new Error("栏目已变化，监测已停止。");
        const live = read(course, entries());
        rows[index] = live;
        watch.remaining--;
        if (live.state === "ready" && (live.seats > 0 || (watch.wasFull && live.seats == null))) {
          watch = null;
          timer = null;
          notice = live.seats > 0 ? `${course.courseName} 有余位，请立即核对。` : "满员标记已变化，余量未知，请手动核对。";
          highlight(live.node);
          if (auto && live.seats > 0 && (live.kind === "card" || !live.actionLabel.includes("志愿"))) {
            await select(index, run, true, rank);
          } else panel.expand?.();
        } else if (!live.canWatch || !watch.remaining) {
          cancel(live.text + "，监测已结束。");
        } else {
          if (live.state === "full") watch.wasFull = true;
          notice = live.text + "，等待下次检查。";
          schedule(run);
        }
      } catch (error) {
        if (run !== generation) return;
        cancel(error.message || "监测已停止。");
      }
      render();
    }

    async function onAction(type, index, options = {}) {
      if (type === "close") return close();
      if (type === "stop") {
        cancel("任务已停止。");
        return render();
      }
      if (closed || busy || watch || (type !== "scan" && !courses[index])) return;
      if (choice) {
        try {
          if (type === "submitChoice" || type === "cancelChoice") completeChoice(index, type === "submitChoice", options.rank);
        } catch (error) {
          cancel(error.message);
          rows = readAll();
          render();
        }
        return;
      }
      if (type === "submitChoice" || type === "cancelChoice") return;
      const run = ++generation;
      try {
        check(run);
        if (type === "select") {
          await select(index, run, false);
        } else if (type === "watch") {
          const previous = rows[index];
          const live = read(courses[index], entries());
          rows[index] = live;
          if (!previous?.canWatch || !live.canWatch || previous.node !== live.node || previous.actionLabel !== live.actionLabel) {
            throw new Error("目标已变化，请重新定位后再监测。");
          }
          const page = site.pageSignature();
          if (!page) throw new Error("未识别到课程列表，请重新打开选课页。");
          const interval = [30, 45, 60].includes(options.interval) ? options.interval : 60;
          const rank = options.auto === true && options.rank === "第一志愿" ? options.rank : null;
          watch = { index, page, interval, remaining: 10, auto: options.auto === true, rank, wasFull: live.state === "full" };
          notice = "请保持此页在前台。只检查官网当前显示的余量，不会反复提交。";
          schedule(run);
        } else if (type === "scan" || type === "locate") {
          busy = true;
          render();
          await search(type === "scan" ? undefined : index, run);
        }
      } catch (error) {
        if (run !== generation) return;
        notice = error.message || "请在官网核对课程状态。";
      } finally {
        if (run === generation) {
          busy = false;
          render();
        }
      }
    }

    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("click", manualAction, true);
    window.addEventListener("pagehide", close, { once: true });
    rows = readAll();
    if (openForms().length) notice = "官网已有志愿框，请先在原卡片上完成或取消，再重新定位。";
    render();
    return { close };
  }

  globalThis.PlanEnrollment = { open };
})();
