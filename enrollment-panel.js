(() => {
  const css = `
    * {box-sizing:border-box}
    [hidden] {display:none!important}
    header,.bar,.line,.actions,footer,label {display:flex;align-items:center;gap:7px}
    header {padding:12px 13px;cursor:move;touch-action:none;user-select:none;border-bottom:1px solid #dce8e5}
    header::before {content:"";height:22px;width:9px;flex:none;background:radial-gradient(#789c95 1px,transparent 1.4px) 0 1px/5px 5px}
    h2,h3,p,ol {margin:0}
    h2 {font-size:16px;letter-spacing:.02em}
    h3 {font-size:14px;font-weight:650}
    .grow {min-width:0;flex:1}
    .muted,.status,.notice,footer,.count {color:#516b69;font-size:12px}
    .muted {margin-top:2px}
    .truncate {overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    button,select {font:inherit;font-size:12px;border:1px solid #c8dcd7;color:#24544f;background:#fff;border-radius:7px;
      padding:0 9px;cursor:pointer;height:29px;white-space:nowrap}
    button {font-weight:600}
    button:hover:enabled {background:#e9f6f2;border-color:#79b2a5}
    button.icon {width:29px;padding:0;font-size:18px;line-height:1}
    button.main {background:#087768;border-color:#087768;color:#fff}
    button.main:hover:enabled {background:#075e55}
    button.stop,button.stop:hover {background:#a4362a;color:white;border-color:#a4362a}
    button:disabled {cursor:default;color:#788d8a;border-color:#dfebe8;background:#f5f8f7}
    :focus-visible {outline:2px solid #087768;outline-offset:1px}
    .bar {justify-content:space-between;padding:9px 14px;background:#f5f9f8}
    .count {font-weight:600;color:#17685e}
    ol,.review {min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:#b1c9c3 transparent}
    ol {padding:0;list-style:none}
    li {padding:11px 14px;border-top:1px solid #e5eeec}
    details {min-width:0}
    summary {cursor:pointer;font-weight:650;line-height:1.5}
    .line {justify-content:space-between;margin-top:7px}
    .status {padding:2px 0}
    [data-state=ready] .status,[data-state=selected] .status {color:#067060;font-weight:650}
    [data-state=blocked] .status,[data-state=full] .status,[data-state=changed] .status {color:#934a15}
    .notice {padding:10px 14px;color:#0e6257;background:#eaf8f4;max-height:86px;overflow:auto}
    .review {padding:14px}
    .target {margin:10px 0;padding:10px 12px;border-radius:9px;background:#f0f7f5}
    .review label {margin:10px 0;cursor:pointer}
    .review select {margin-left:auto;min-width:0}
    .rank {display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:5px}
    .rank strong {font-size:16px;color:#087768}
    input {accent-color:#087768;height:16px;width:16px;margin:0}
    .warning {font-size:12px;color:#8c3a24;margin-top:8px}
    footer {justify-content:flex-end;padding:10px 14px;border-top:1px solid #dce8e5}
    header,.bar,footer,.notice {flex-shrink:0}
    @media (max-width:360px) {
      .line {align-items:flex-start;flex-direction:column}
      header {gap:4px;padding:8px}
    }
  `;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function button(type, label, callback, className) {
    const node = element("button", className, label);
    node.type = "button";
    node.dataset.action = type;
    node.addEventListener("click", callback);
    return node;
  }

  function teacher(course) {
    return [course.classNumber ? "[" + course.classNumber + "]" : "", course.teacher].filter(Boolean).join(" ");
  }

  function timetable(course) {
    return [course.courseNumber, course.time || "时间待定", course.weeks && !course.time?.includes(course.weeks) ? course.weeks : ""]
      .filter(Boolean).join(" · ");
  }

  function mount({ label, courses, onAction }) {
    const host = element("aside");
    host.id = "szu-enrollment-panel";
    host.setAttribute("aria-label", "按表选课");
    host.style.cssText = `
      all:initial;position:fixed;z-index:2147483647;left:12px;top:12px;display:flex;flex-direction:column;
      width:min(374px,calc(100vw - 24px));max-height:calc(100vh - 24px);box-sizing:border-box;
      overflow:hidden;overflow-wrap:anywhere;color-scheme:light;color:#152f31;background:white;
      border:1px solid #cddeda;border-radius:15px;box-shadow:0 16px 46px #14382e30,0 3px 10px #142e3915;
      font:13px/1.55 "Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;`;
    const root = host.attachShadow({ mode: "closed" });
    const header = element("header");
    const heading = element("div", "grow");
    const title = element("h2", "truncate", "按表选课");
    const subtitle = element("p", "muted truncate", label);
    heading.append(title, subtitle);
    const stop = button("stop", "停止", () => onAction("stop"), "stop");
    const fold = button("minimize", "−", () => foldPanel(!minimized), "icon");
    const dismiss = button("close", "×", () => onAction("close"), "icon");
    dismiss.title = "关闭按表选课并停止监测";
    dismiss.setAttribute("aria-label", dismiss.title);
    header.append(heading, stop, fold, dismiss);
    const bar = element("div", "bar");
    const count = element("span", "count");
    const scan = button("scan", "核对本栏目", () => onAction("scan"));
    bar.append(count, scan);
    const list = element("ol");
    const review = element("section", "review");
    const footer = element("footer");
    const banner = element("div", "notice");
    banner.setAttribute("role", "status");
    root.append(element("style", "", css), header, bar, list, review, footer, banner);

    let data = { rows: [] };
    let minimized = false;
    let draft = null;
    const items = courses.map((course, index) => {
      const li = element("li");
      li.dataset.index = index;
      const details = element("details");
      const summary = element("summary", "", course.courseName);
      details.append(summary, element("p", "muted", timetable(course)));
      const status = element("div", "status");
      const actions = element("div", "actions");
      const locate = button("locate", "定位", () => onAction("locate", index));
      const watch = button("watch", "盯余位", () => showReview("watch", index));
      const select = button("select", "选课", () => showReview("select", index), "main");
      actions.append(locate, watch, select);
      const line = element("div", "line");
      line.append(status, actions);
      li.append(details, element("p", "muted", teacher(course)), line);
      list.append(li);
      return { li, status, locate, watch, select };
    });

    function trusted(event) {
      if (!event.isTrusted || !host.isConnected || minimized) return false;
      return true;
    }

    function canRequest(type, row) {
      if (!row || data.busy || data.watch || data.choice) return false;
      return type === "select" ? row.state === "ready" : Boolean(row.canWatch);
    }

    function targetBox(course) {
      const target = element("div", "target");
      target.append(element("strong", "", course.courseName), element("p", "", teacher(course)),
        element("p", "muted", timetable(course)));
      return target;
    }

    function showReview(type, index) {
      const row = data.rows[index];
      if (draft || !canRequest(type, row)) return;
      const monitor = type === "watch";
      const card = row.kind === "card";
      const target = targetBox(courses[index]);
      if (row.actionLabel && !card) target.append(element("p", "muted", "官网按钮「" + row.actionLabel + "」"));
      const heading = element("h3", "", monitor ? "只监测这个班" : card ? "第 1 步 · 核对教学班" : "确认目标教学班");
      review.replaceChildren(heading, target);
      const interval = element("select");
      const auto = element("input");
      const rank = element("select");
      const policy = element("label", "", "遇到志愿框");
      let requestedRank = "";
      auto.type = "checkbox";
      if (monitor) {
        for (const seconds of [30, 45, 60]) interval.add(new Option(seconds + " 秒", String(seconds)));
        const frequency = element("label", "", "检查间隔 · 最多 10 次");
        frequency.append(interval);
        const attempt = element("label");
        attempt.append(auto, "明确有余位时点一次选课");
        rank.add(new Option("手动确认", ""));
        rank.add(new Option("仅在官网显示第一志愿时提交", "第一志愿"));
        rank.disabled = policy.hidden = true;
        policy.append(rank);
        review.append(frequency, attempt, policy, element("p", "muted",
          "默认只提醒，请保持选课页在前台。开启抢课后可能直接提交。遇到志愿框时，默认等你确认。"));
      } else if (card) {
        review.append(element("p", "", "下一步会打开该班的志愿框，请核对志愿顺序后再提交。"));
      } else {
        review.append(element("p", "", "确认后会点击一次该班官网选课入口，可能直接提交选课。"));
      }
      review.append(element("p", "muted", "官网验证由你本人完成，结果以官网为准。"));
      const warning = element("p", "warning");
      review.append(warning);
      const cancel = button("cancel", "取消", cancelReview);
      const confirm = button("confirm", monitor ? "开始提醒" : card ? "打开志愿框" : "确认选课", event => {
        if (!trusted(event) || draft?.confirm !== confirm || confirm.disabled) return;
        const current = data.rows[index];
        if (!canRequest(type, current) || current.actionLabel !== draft.actionLabel || current.kind !== draft.kind) return;
        const options = monitor ? { interval: Number(interval.value), auto: auto.checked } : undefined;
        if (options?.auto && requestedRank && requestedRank === rank.value) options.rank = requestedRank;
        cancelReview();
        onAction(type, index, options);
      }, "main");
      auto.addEventListener("change", () => {
        requestedRank = rank.value = "";
        rank.disabled = policy.hidden = !auto.checked;
        confirm.textContent = auto.checked ? "确认并启动抢课" : "开始提醒";
      });
      rank.addEventListener("change", event => {
        requestedRank = trusted(event) && auto.checked && rank.value === "第一志愿" ? rank.value : "";
        rank.value = requestedRank;
        confirm.textContent = requestedRank ? "确认抢课并提交第一志愿" : auto.checked ? "确认并启动抢课" : "开始提醒";
      });
      footer.replaceChildren(cancel, confirm);
      draft = { index, type, actionLabel: row.actionLabel, kind: row.kind, confirm, warning };
      refresh();
      review.scrollTop = 0;
      cancel.focus({ preventScroll: true });
    }

    function cancelReview() {
      if (!draft || draft.type === "choice") return;
      const { index, type } = draft;
      draft = null;
      review.replaceChildren();
      footer.replaceChildren();
      refresh();
      items[index][type].focus({ preventScroll: true });
    }

    // Bind both buttons to a snapshot of the displayed rank. A change in
    // the website's dropdown invalidates even a queued click on the old one.
    function showChoice(choice) {
      const { index, rank } = choice;
      const validRank = /^第[一二三]志愿$/.test(rank);
      if (draft?.type !== "choice" || draft.index !== index || draft.rank !== rank) {
        if (draft?.type !== "choice" || draft.index !== index) minimized = false;
        const status = element("p", "rank", "官网当前志愿");
        status.setAttribute("role", "status");
        status.append(element("strong", "", validRank ? rank : "请核对"));
        const warning = element("p", "warning");
        review.replaceChildren(element("h3", "", "第 2 步 · 确认志愿"), targetBox(courses[index]), status,
          element("p", "muted", "如需修改，请在官网志愿框的下拉菜单中选择。提交会点击官网的「选择」，请核对结果。"), warning);
        const act = event => {
          const current = data.choice;
          if (!trusted(event) || draft?.confirm !== confirm || current?.index !== index || current.rank !== rank
            || event.currentTarget.disabled || data.busy || data.watch) return;
          const submit = event.currentTarget === confirm;
          if (submit ? !validRank || !current.canConfirm : !current.canCancel) return;
          confirm.disabled = cancel.disabled = true;
          if (submit) onAction("submitChoice", index, { rank });
          else onAction("cancelChoice", index);
        };
        const cancel = button("cancelChoice", "取消", act);
        const confirm = button("submitChoice", validRank ? "提交" + rank : "提交志愿", act, "main");
        footer.replaceChildren(cancel, confirm);
        draft = { type: "choice", index, rank, cancel, confirm, warning };
        review.scrollTop = 0;
      }
      const blocked = Boolean(data.busy || data.watch);
      draft.cancel.disabled = blocked || !choice.canCancel;
      draft.confirm.disabled = blocked || !validRank || !choice.canConfirm;
      draft.warning.textContent = choice.reason || (validRank ? "" : "请在官网确认志愿顺序。");
    }

    function foldPanel(value) {
      minimized = value;
      refresh();
    }

    function refresh() {
      const { rows, busy, notice, watch, choice } = data;
      const watching = watch && courses[watch.index];
      const locked = Boolean(busy || watch || choice);
      if (choice && courses[choice.index]) showChoice(choice);
      else if (draft?.type === "choice") {
        draft = null;
        review.replaceChildren();
        footer.replaceChildren();
      }
      fold.textContent = minimized ? "+" : "−";
      fold.title = minimized ? "展开按表选课" : "收起按表选课";
      fold.setAttribute("aria-label", fold.title);
      fold.setAttribute("aria-expanded", String(!minimized));
      stop.hidden = Boolean(choice) || (!watch && !busy);
      bar.hidden = list.hidden = minimized || Boolean(draft);
      review.hidden = footer.hidden = minimized || !draft;
      scan.disabled = locked;
      banner.hidden = minimized || Boolean(draft) || !notice;
      banner.textContent = notice || "";
      title.textContent = watching
        ? (watch.auto ? "抢课监测中" : "余位提醒中") + " · 剩 " + watch.remaining + " 次"
        : choice ? "待确认志愿" : "按表选课";
      subtitle.textContent = watching
        ? `每 ${watch.interval} 秒 · ${watching.courseName} ${teacher(watching)}`
        : choice && minimized ? courses[choice.index]?.courseName : minimized && notice ? notice : label;
      subtitle.title = subtitle.textContent;
      count.textContent = `共 ${courses.length} 项 · 可选 ${rows.filter(row => row?.state === "ready").length} · 已选或有志愿 ${rows.filter(row => row?.state === "selected").length}`;
      items.forEach(({ li, status, locate, watch, select }, index) => {
        const row = rows[index] || { state: "unknown", text: "待核对" };
        li.dataset.state = row.state;
        status.textContent = row.text + (Number.isInteger(row.seats) && !row.text.includes("余 " + row.seats) ? " · 余 " + row.seats : "");
        locate.hidden = row.state === "manual" || row.state === "pending";
        watch.hidden = !row.canWatch;
        select.hidden = row.state !== "ready";
        select.textContent = row.kind === "card" ? "选志愿" : "选课";
        select.title = row.actionLabel || "选课";
        locate.disabled = watch.disabled = select.disabled = locked;
      });
      if (draft && draft.type !== "choice") {
        const target = rows[draft.index];
        const changed = !canRequest(draft.type, target) || target.actionLabel !== draft.actionLabel || target.kind !== draft.kind;
        if (changed) {
          draft.confirm.disabled = true;
          draft.warning.textContent = "目标班级状态已改变，请取消后重新核对。";
        }
      }
      clamp();
    }

    function clamp(x = parseFloat(host.style.left), y = parseFloat(host.style.top)) {
      const bound = (v, max) => Math.max(0, Math.min(v, max));
      host.style.left = bound(x, window.innerWidth - host.offsetWidth) + "px";
      host.style.top = bound(y, window.innerHeight - host.offsetHeight) + "px";
    }

    function avoid(form) {
      if (!host.isConnected || !form?.isConnected || minimized || drag) return;
      const box = host.getBoundingClientRect();
      const target = form.getBoundingClientRect();
      if (!target.width || !target.height || box.right <= target.left || box.left >= target.right ||
          box.bottom <= target.top || box.top >= target.bottom) return;
      // Keep the space above and below the site's dropdown free if possible.
      const right = window.innerWidth - box.width - 12;
      const bottom = window.innerHeight - box.height - 12;
      if (target.right + 12 <= right) clamp(right, box.top);
      else if (target.left >= box.width + 24) clamp(12, box.top);
      else if (target.top >= box.height + 24) clamp(box.left, 12);
      else if (target.bottom + 12 <= bottom) clamp(box.left, bottom);
    }

    let drag;
    header.addEventListener("pointerdown", event => {
      if (event.button !== 0 || event.target.closest("button")) return;
      drag = { dx: event.clientX - parseFloat(host.style.left), dy: event.clientY - parseFloat(host.style.top), id: event.pointerId };
      header.setPointerCapture(event.pointerId);
    });
    header.addEventListener("pointermove", event => {
      if (drag && drag.id === event.pointerId) clamp(event.clientX - drag.dx, event.clientY - drag.dy);
    });
    header.addEventListener("lostpointercapture", () => { drag = null; });
    root.addEventListener("keydown", event => {
      event.stopPropagation();
      if (event.key === "Escape" && draft) cancelReview();
    });
    root.addEventListener("click", event => event.stopPropagation());
    const resize = () => clamp();
    window.addEventListener("resize", resize);
    document.body.append(host);
    refresh();
    return {
      render(next) { data = next; refresh(); },
      avoid,
      minimize() { foldPanel(true); },
      expand() { foldPanel(false); },
      connected() { return host.isConnected; },
      close() {
        window.removeEventListener("resize", resize);
        host.remove();
      }
    };
  }

  globalThis.EnrollmentPanel = { mount };
})();
