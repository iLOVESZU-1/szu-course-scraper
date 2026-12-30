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
    .review select {margin-left:auto}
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

    function canRequest(type, row) {
      if (!row || data.busy || data.watch) return false;
      return type === "select" ? row.state === "ready" : Boolean(row.canWatch);
    }

    function showReview(type, index) {
      const row = data.rows[index];
      if (draft || !canRequest(type, row)) return;
      const course = courses[index];
      const monitor = type === "watch";
      const target = element("div", "target");
      target.append(element("strong", "", course.courseName), element("p", "", teacher(course)),
        element("p", "muted", timetable(course)));
      if (row.actionLabel) target.append(element("p", "muted", "官网按钮「" + row.actionLabel + "」"));
      const heading = element("h3", "", monitor ? "只监测这个班" : "确认目标教学班");
      review.replaceChildren(heading, target);
      const interval = element("select");
      const auto = element("input");
      auto.type = "checkbox";
      if (monitor) {
        for (const seconds of [30, 45, 60]) interval.add(new Option(seconds + " 秒", String(seconds)));
        const frequency = element("label", "", "检查间隔 · 最多 10 次");
        frequency.append(interval);
        const choice = element("label");
        choice.append(auto, "明确有余位时点一次选课");
        review.append(frequency, choice, element("p", "muted", "默认只提醒。勾选后，有明确余位时仅点一次该班选课入口，可能直接提交。请保持选课页在前台。"));
      } else {
        review.append(element("p", "", "确认后会点击一次该班官网选课入口，可能直接提交选课。"));
      }
      review.append(element("p", "muted", "请本人处理官网确认、志愿顺序和验证码。选课结果以官网为准。"));
      const warning = element("p", "warning");
      review.append(warning);
      const cancel = button("cancel", "取消", cancelReview);
      const confirm = button("confirm", monitor ? "开始提醒" : "确认选课", event => {
        if (!event.isTrusted || !host.isConnected || draft?.confirm !== confirm || confirm.disabled) return;
        const current = data.rows[index];
        if (!canRequest(type, current) || current.actionLabel !== draft.actionLabel) return;
        const options = monitor ? { interval: Number(interval.value), auto: auto.checked } : undefined;
        cancelReview();
        onAction(type, index, options);
      }, "main");
      auto.addEventListener("change", () => {
        confirm.textContent = auto.checked ? "确认并启动抢课" : "开始提醒";
      });
      footer.replaceChildren(cancel, confirm);
      draft = { index, type, actionLabel: row.actionLabel, confirm, warning };
      refresh();
      review.scrollTop = 0;
      cancel.focus({ preventScroll: true });
    }

    function cancelReview() {
      if (!draft) return;
      const { index, type } = draft;
      draft = null;
      review.replaceChildren();
      footer.replaceChildren();
      refresh();
      items[index][type].focus({ preventScroll: true });
    }

    function foldPanel(value) {
      minimized = value;
      refresh();
    }

    function refresh() {
      const { rows, busy, notice, watch } = data;
      const watching = watch && courses[watch.index];
      const locked = Boolean(busy || watch);
      fold.textContent = minimized ? "+" : "−";
      fold.title = minimized ? "展开按表选课" : "收起按表选课";
      fold.setAttribute("aria-label", fold.title);
      fold.setAttribute("aria-expanded", String(!minimized));
      stop.hidden = !watch && !busy;
      bar.hidden = list.hidden = minimized || Boolean(draft);
      review.hidden = footer.hidden = minimized || !draft;
      scan.disabled = locked;
      banner.hidden = minimized || Boolean(draft) || !notice;
      banner.textContent = notice || "";
      title.textContent = watching
        ? (watch.auto ? "抢课监测中" : "余位提醒中") + " · 剩 " + watch.remaining + " 次"
        : "按表选课";
      subtitle.textContent = watching
        ? `每 ${watch.interval} 秒 · ${watching.courseName} ${teacher(watching)}`
        : minimized && notice ? notice : label;
      subtitle.title = subtitle.textContent;
      count.textContent = `共 ${courses.length} 项 · 可选 ${rows.filter(row => row?.state === "ready").length} · 已选或有志愿 ${rows.filter(row => row?.state === "selected").length}`;
      items.forEach(({ li, status, locate, watch, select }, index) => {
        const row = rows[index] || { state: "unknown", text: "待核对" };
        li.dataset.state = row.state;
        status.textContent = row.text + (Number.isInteger(row.seats) && !row.text.includes("余 " + row.seats) ? " · 余 " + row.seats : "");
        locate.hidden = row.state === "manual" || row.state === "pending";
        watch.hidden = !row.canWatch;
        select.hidden = row.state !== "ready";
        select.title = row.actionLabel || "选课";
        locate.disabled = watch.disabled = select.disabled = locked;
      });
      if (draft) {
        const target = rows[draft.index];
        const changed = !canRequest(draft.type, target) || target.actionLabel !== draft.actionLabel;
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
