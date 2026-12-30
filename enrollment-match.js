(() => {
  // Read-only. Repeated calls must re-evaluate the live card, not its cached rawText.
  const scheduler = globalThis.CourseScheduler || (typeof module !== "undefined" && require("./scheduler.js"));
  const clean = value => String(value ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
  const compact = value => clean(value).replace(/\s/g, "");
  const known = value => clean(value) && !/^(?:[-—/]+|(?:教师|老师)?(?:待定|未知|暂无|未安排|未指定)|null|undefined)$/i.test(clean(value));
  const controlSelector = "button,a,input[type=button],[role=button],[onclick],.cv-btn,.cv-select,.cv-choose";
  const positive = /^(?:选课|选择该班|选择该教学班|加入志愿)$/;
  const negative = /退课|退选|取消|撤销|删除|改选|换班|调换|提交|确认|第?[一二三四五六七八九十\d]+志愿|志愿[一二三四五六七八九十\d]+|withdraw|cancel|remove|(?:drop|unselect|deselect|delete|change|quit)Course|submit/i;
  const restricted = /不可选|不能选|禁止选|不允许|不满足|未开放|未开始|尚未|不在选课时间|已结束|不符合|受限|暂不|暂停|停开|已停|验证码|登录失效|冲突/;

  function validTarget(course) {
    return Boolean(course && !course.manualSlots && !course.manualId && !course.manual
      && !/手动|手填|manual/i.test(course.source)
      && known(course.courseNumber) && /^[A-Z0-9][A-Z0-9_-]*$/i.test(clean(course.courseNumber))
      && /^\d+$/.test(clean(course.classNumber)) && known(course.courseName) && known(course.teacher)
      && scheduler.courseScheduleSignature(course));
  }

  function sameClass(target, course) {
    if (!validTarget(course) || clean(course.courseName) !== clean(target.courseName)
      || clean(course.teacher) !== clean(target.teacher)
      || scheduler.courseScheduleSignature(course) !== scheduler.courseScheduleSignature(target)) return false;
    if (target.courseTotalNumber && clean(target.courseTotalNumber) !== clean(course.courseTotalNumber)) return false;
    const credits = scheduler.creditValue(target.credits);
    return credits === null || credits === scheduler.creditValue(course.credits);
  }

  function label(element) {
    return compact(element.tagName === "INPUT" ? element.value : element.innerText ?? element.textContent);
  }

  function hasRiskyAction(button) {
    // A positive caption must not override a contradictory title, handler or link.
    for (const el of [button, button.parentElement?.closest("button,a,[onclick],[role=button]")]) {
      if (!el) continue;
      if (el.closest("[formaction],[type=submit],[type=reset],form button:not([type=button]),[download],[target]")) return true;
      if (el.form && el.type !== "button") return true;
      if (el.hasAttribute("href") && !/^(?:#|javascript:\s*(?:void\s*\(\s*0\s*\))?;?)?$/i.test(clean(el.getAttribute("href")))) return true;
      for (const key of ["title", "aria-label", "id", "class", "onclick", "data-action"]) {
        if (negative.test(compact(el.getAttribute(key)))) return true;
      }
    }
    return false;
  }

  function visibleText(node, visible, omitNotes = false) {
    const parts = [];
    for (const child of node.childNodes) {
      if (child.nodeType === 3) parts.push(child.nodeValue);
      else if (child.nodeType === 1 && !child.matches("script,style,template") && visible(child)) {
        if (omitNotes && child.matches(".cv-caption-text,.cv-info-title,.cv-title-col,.cv-time-col,.cv-teacher-col")) continue;
        parts.push(child.tagName === "INPUT" ? child.value : visibleText(child, visible, omitNotes));
      }
    }
    return clean(parts.join(" "));
  }

  // Some lists delegate the first click to the whole teaching-class card.
  // Never promote a bare course row or an unrecognized second-step button.
  function isCardEntry(node, course, visible, status) {
    if (!node.matches(".cv-course-card") || node.querySelector(".cv-course-card,.cv-row")) return false;
    const headings = [...node.querySelectorAll(".cv-info .cv-info-title")].filter(visible);
    if (headings.length !== 1) return false;
    const heading = compact(visibleText(headings[0], visible)).match(/^[\[【](\d+)[\]】](.+)$/);
    if (!heading || heading[1] !== clean(course.classNumber) || heading[2] !== compact(course.teacher)) return false;

    // A first-preference headcount describes the class, not our own choice.
    const actions = status.replace(/(?:第?[一二三四五六七八九十\d]+)?志愿(?:学生)?(?:人数|数量|数|[:：]\d+人?)/g, "");
    if (negative.test(actions) || /选择|更改志愿|修改志愿|已报名|已加入/.test(actions)) return false;
    const children = node.querySelectorAll(controlSelector + ",select,input,textarea,[role=combobox],[role=option],[role=link],[data-action]");
    return [...children].filter(visible).every(el => label(el) === "课程详情" && !hasRiskyAction(el));
  }

  function inspect(target, entries, isVisible) {
    if (!validTarget(target)) return { state: "manual", text: "手动课或班级资料不全，请自行核对" };
    const visible = node => node?.isConnected && !node.closest("[hidden],[aria-hidden=true]")
      && typeof isVisible === "function" && isVisible(node);
    const matches = (entries || []).filter(({ course, node }) => visible(node)
      && clean(course?.courseNumber) === clean(target.courseNumber)
      && clean(course?.classNumber) === clean(target.classNumber));
    if (!matches.length) return { state: "missing", text: "本页未找到对应班级" };
    if (matches.length !== 1) return { state: "ambiguous", text: "存在多个同号班级，请在网页核对" };

    const [{ course, node }] = matches;
    if (!sameClass(target, course)) return { state: "changed", text: "班级资料与课表不符，请重新读取", node };
    const controls = [...node.querySelectorAll(controlSelector)].filter(button => visible(button)
      && button.closest(".cv-course-card,.cv-row") === node && positive.test(label(button)));
    if (controls.some(hasRiskyAction)) return { state: "blocked", text: "入口含其他操作，请在网页核对", node };
    const hints = [node, ...controls].flatMap(button => [button.title, button.getAttribute("aria-label")]);
    const text = clean([visibleText(node, visible), ...hints].join(" "));
    const status = compact(text).replace(/(?:已选(?:中|课)?|选中)(?:学生)?(?:人数|数量|名额|数)|已选(?=:?\d)/g, "");
    if (/已选|选课成功|已加入志愿|已提交志愿|已报志愿|取消志愿|取消选课|退选|退课/.test(status)
      || node.matches("[aria-selected=true],[aria-pressed=true],[data-selected=true],.selected,.cv-selected,.cv-course-card-selected")) {
      return { state: "selected", text: "已有选课或志愿标记，请核对", node };
    }
    if (/请选择志愿/.test(status)) return { state: "blocked", text: "已打开志愿框，请核对志愿", node };
    if (restricted.test(status.replace(/(?:无|不|没有)冲突/g, ""))) {
      return { state: "blocked", text: "当前有冲突或选课限制", node };
    }
    // Never infer vacancies from instructions, tooltips, votes, capacity
    // or the number of applicants. Only use current visible count labels.
    const seatText = visibleText(node, visible, true);
    const vacancies = [...seatText.matchAll(/(?:剩余(?:名额|人数|学位|容量|席位|座位)|空余名额|余量|余位|剩余(?=\s*:?\s*\d+\s*(?:人|个名额|名|席)))\s*:?\s*(\d+)(?!\s*(?:分钟|小时|天|秒|周|学分|次|[./,~至-]\s*\d))(?=\s|$|人|个|名|席|[),】;])/g)];
    const counts = new Set(vacancies.map(match => Number(match[1])));
    const seats = vacancies.length ? Number(vacancies[0][1]) : undefined;
    const full = /已满|满员|额满|无余量|无余位|名额不足|人数满|名额已用完|无剩余名额/.test(status.replace(/未满员|未额满/g, ""));
    if (counts.size > 1 || (full && seats > 0) || (seats !== undefined && !Number.isSafeInteger(seats))
      || /(?:剩余(?:名额|人数|学位|容量)?|余量|余位):?(?:-\d|0[/.])/.test(status)) {
      return { state: "unknown", text: "余量信息不一致，请核对", node };
    }
    if (full || seats === 0) return { state: "full", text: "暂无余位", node, seats };

    if (controls.length > 1) return { state: "ambiguous", text: "多个选课入口，请在网页核对", node, seats };
    if (!controls.length) {
      if (!isCardEntry(node, course, visible, status)) return { state: "unknown", text: "请在网页核对操作或志愿顺序", node, seats };
      if (hasRiskyAction(node)) return { state: "blocked", text: "教学班卡片含其他操作，请在网页核对", node, seats };
    }
    const button = controls[0] || node;
    if (button.closest("[disabled],[aria-disabled=true],[inert],[class*='disabled' i]")
      || button.ownerDocument.defaultView.getComputedStyle(button).pointerEvents === "none") {
      return { state: "blocked", text: "选课入口不可用或需手动核对", node, seats };
    }
    if (button === node) return {
      state: "ready", kind: "card", actionLabel: "打开志愿框", node, button, seats,
      text: seats === undefined ? "可打开志愿框，余量未知" : "余 " + seats + " 个名额"
    };
    return { state: "ready", text: seats === undefined ? "可操作，余量未知" : "余 " + seats + " 个名额", node, button, seats };
  }

  // The inline SZU form replaces the teaching information in the very
  // same card. Only its own exact controls can perform the second step.
  function preference(card, isVisible) {
    const visible = el => el?.isConnected && !el.closest("[hidden],[aria-hidden=true]") && isVisible(el);
    if (!visible(card) || !card.matches(".cv-course-card.cv-setting")) return null;
    const forms = [...card.querySelectorAll(":scope > .cv-operate")].filter(visible);
    if (forms.length !== 1) return null;
    const [form] = forms;
    if (![...form.children].some(child => visible(child) && label(child) === "请选择志愿")) return null;
    const selectors = [...form.querySelectorAll(":scope > .cv-select.cv-flag")].filter(visible);
    const selector = selectors.length === 1 ? selectors[0] : null;
    const value = selector ? label(selector) : "";
    const rank = /^第[一二三]志愿$/.test(value) ? value : "";
    const controls = [...form.querySelectorAll("button,a,input,[role=button]")].filter(visible);
    const enabled = el => visible(el) && !el.closest("[disabled],[aria-disabled=true],[inert],[class*='disabled' i],form,a,[formaction]")
      && el.ownerDocument.defaultView.getComputedStyle(el).pointerEvents !== "none";
    const control = (className, text) => {
      const found = controls.filter(el => el.matches("button." + className) && label(el) === text);
      if (found.length !== 1 || !enabled(found[0]) || found[0].form || found[0].closest(".cv-course-card") !== card
        || found[0].matches("[type=submit],[type=reset],[form]")) return null;
      const metadata = ["aria-label", "title", "data-action", "onclick", "id"].map(key => found[0].getAttribute(key)).join(" ");
      if (/退课|退选|取消志愿|撤销|删除|改选|换班|withdraw|remove|dropCourse|delete/i.test(metadata)) return null;
      return found[0];
    };
    const confirm = control("cv-btn-chose", "选择");
    const cancel = control("cv-btn-cancel", "取消");
    const status = compact(visibleText(card, visible)).replace(/(?:无|不|没有)冲突/g, "");
    const blocked = restricted.test(status) || /已选课|已提交志愿|已加入志愿|退课|退选|已满|满员|额满|无余位|(?:余位|余量|剩余名额):?0(?!\d)/.test(status)
      || card.matches("[aria-selected=true],[data-selected=true],.selected,.cv-selected,.cv-course-card-selected");
    return {
      form, selector, rank, cancel,
      confirm: rank && !blocked && enabled(selector) && controls.length === 2 && cancel && confirm
        && !hasRiskyAction(confirm) ? confirm : null
    };
  }

  const api = { validTarget, inspect, sameClass, preference };
  globalThis.EnrollmentMatch = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
