(() => {
  const weekdays = " 一二三四五六日";

  // The form contains static markup only. All saved values go through field.value.
  function open({ course, onSave }) {
    const dialog = document.createElement("dialog");
    dialog.id = "manualCourse";
    dialog.setAttribute("aria-labelledby", "manualTitle");
    dialog.setAttribute("aria-describedby", "manualHint");
    dialog.innerHTML = `
      <form novalidate>
        <div>
          <h2 id="manualTitle"></h2>
          <p id="manualHint">手动添加的课程默认必排，仅保存在本地，不提交选课。</p>
        </div>
        <div class="manual-info">
          <label>课程名称<input name="courseName" placeholder="输入课程名称" required autofocus></label>
          <label>学分<input name="credits" type="number" min="0" step="any" placeholder="如 2.5" required></label>
          <label>教师<input name="teacher" placeholder="选填"></label>
          <label>教学班号<input name="classNumber" placeholder="选填"></label>
        </div>
        <div class="line">
          <h2>上课时间</h2>
          <button type="button" class="link" id="manualAddSlot">＋ 添加时段</button>
        </div>
        <div class="manual-slots">
          <div class="manual-columns" aria-hidden="true">
            <span>星期</span><span>节次（1–15）</span><span>教学周（1–30）</span><span>频次</span>
          </div>
        </div>
        <div id="manualError" role="alert" hidden></div>
        <div class="line manual-buttons">
          <button type="button" id="manualCancel">取消</button>
          <button type="submit" class="primary" id="manualSave"></button>
        </div>
      </form>`;
    const form = dialog.querySelector("form");
    const list = dialog.querySelector(".manual-slots");
    const error = dialog.querySelector("#manualError");
    const add = dialog.querySelector("#manualAddSlot");
    dialog.querySelector("#manualTitle").textContent = course ? "编辑手动课程" : "手动添加课程";
    dialog.querySelector("#manualSave").textContent = course ? "保存修改" : "加入排课";
    for (const name of ["courseName", "credits", "teacher", "classNumber"]) {
      form.elements[name].value = course?.[name] ?? "";
    }

    function clearError() {
      error.hidden = true;
      const invalid = form.querySelector("[aria-invalid]");
      invalid?.removeAttribute("aria-invalid");
      invalid?.removeAttribute("aria-describedby");
    }

    function updateSlots() {
      clearError();
      const rows = list.querySelectorAll(".manual-slot");
      rows.forEach((row, i) => {
        row.setAttribute("aria-label", `时段 ${i + 1}`);
        const remove = row.querySelector("button");
        remove.setAttribute("aria-label", `删除时段 ${i + 1}`);
        remove.hidden = rows.length === 1;
      });
    }

    function addSlot(slot = {}) {
      const row = document.createElement("div");
      row.className = "manual-slot manual-columns";
      row.setAttribute("role", "group");
      row.innerHTML = `
        <select name="day" aria-label="星期"></select>
        <div class="manual-range">
          <input name="start" type="number" min="1" max="15" value="1" aria-label="开始节次" required> –
          <input name="end" type="number" min="1" max="15" value="2" aria-label="结束节次" required>
        </div>
        <div class="manual-range">
          <input name="from" type="number" min="1" max="30" value="1" aria-label="开始周" required> –
          <input name="to" type="number" min="1" max="30" value="17" aria-label="结束周" required>
        </div>
        <select name="parity" aria-label="频次">
          <option value="">每周</option><option value="单">单周</option><option value="双">双周</option>
        </select>
        <button type="button" class="link danger" title="删除时段">×</button>
        <input name="room" aria-label="上课地点" placeholder="上课地点（选填）">
      `;
      const day = row.querySelector("[name=day]");
      for (let i = 1; i <= 7; i++) day.add(new Option("周" + weekdays[i], i));
      for (const input of row.querySelectorAll("[name]")) {
        if (slot[input.name] != null) input.value = slot[input.name];
      }
      row.querySelector("button").addEventListener("click", () => {
        row.remove();
        updateSlots();
        add.focus();
      });
      list.append(row);
      updateSlots();
      return day;
    }

    for (const slot of course?.manualSlots?.length ? course.manualSlots : [{}]) addSlot(slot);
    add.addEventListener("click", () => {
      const previous = list.lastElementChild.querySelector("[name=day]");
      addSlot({ day: Number(previous.value) % 7 + 1 }).focus();
      list.scrollTop = list.scrollHeight;
    });
    dialog.querySelector("#manualCancel").addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    form.addEventListener("input", clearError);

    function warn(input, message) {
      clearError();
      error.textContent = message;
      error.hidden = false;
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", "manualError");
      input.focus();
    }

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const { courseName, credits, teacher, classNumber } = form.elements;
      if (!courseName.value.trim()) return warn(courseName, "请填写课程名称。");
      if (!credits.validity.valid || CourseScheduler.creditValue(credits.value) === null) {
        return warn(credits, "请填写不小于 0 的学分，可填小数。");
      }
      const manualSlots = [];
      const sessions = [];
      const times = [];
      const weeks = [];
      const sections = [];
      for (const row of list.querySelectorAll(".manual-slot")) {
        const field = Object.fromEntries([...row.querySelectorAll("[name]")].map((input) => [input.name, input]));
        const slot = Object.fromEntries(Object.entries(field).map(([name, input]) => [
          name, name === "room" || name === "parity" ? input.value.trim() : Number(input.value)
        ]));
        const { day, start, end, from, to, parity, room } = slot;
        const n = manualSlots.length + 1;
        if (!day) return warn(field.day, `请选择时段 ${n} 的星期。`);
        for (const [first, last, max, label] of [["start", "end", 15, "节次"], ["from", "to", 30, "教学周"]]) {
          for (const key of [first, last]) {
            if (!field[key].validity.valid) return warn(field[key], `时段 ${n} 的${label}须为 1 至 ${max} 的整数。`);
          }
          if (slot[first] > slot[last]) return warn(field[last], `时段 ${n} 的${label}范围有误，结束值应不小于开始值。`);
        }
        const week = `${from}-${to}周${parity ? `（${parity}）` : ""}`;
        const section = `${start}-${end}节`;
        const time = `${week} 星期${weekdays[day]} ${section}`;
        const [session] = CourseScheduler.parseSchedule(time);
        if (!session) return warn(field.parity, `时段 ${n} 的教学周范围内没有${parity}周。`);
        const conflict = sessions.findIndex((other) => other.day === day && other.start <= end &&
          start <= other.end && (other.weekMask & session.weekMask));
        if (conflict >= 0) return warn(field.day, `时段 ${n} 与时段 ${conflict + 1} 重叠，请调整上课时间。`);
        // Room names are included in text exports. Keep time-like text from changing the parsed schedule.
        const line = room ? `${time} ${room}` : time;
        if (room && (room.normalize("NFKC").includes(";") ||
          CourseScheduler.courseScheduleSignature({ time: line }) !== CourseScheduler.courseScheduleSignature({ time }))) {
          return warn(field.room, "请在上课地点中只填写教室或楼栋名称。");
        }
        manualSlots.push(slot);
        sessions.push(session);
        times.push(line);
        weeks.push(week);
        sections.push(section);
      }
      const message = onSave({
        courseName: courseName.value.trim(), credits: credits.value,
        teacher: teacher.value.trim(), classNumber: classNumber.value.trim(),
        time: times.join("；"), weeks: [...new Set(weeks)].join("、"), sections: [...new Set(sections)].join("、"),
        source: "手动添加", manualSlots
      });
      if (typeof message === "string" && message) return warn(courseName, message);
      dialog.close();
    });

    document.body.append(dialog);
    dialog.showModal();
  }

  globalThis.ManualCourse = { open };
})();
