function openTimeGrid(initial, onApply) {
  const dialog = document.getElementById("timeGridDialog");
  const days = [1, 2, 3, 4, 5, 6, 7];
  const sections = Array.from({ length: 15 }, (_, i) => i + 1);
  const labels = { free: "必须无课", required: "必须有课", any: "不限" };
  const marks = { free: "×", required: "✓", any: "" };
  const dayName = day => "周" + " 一二三四五六日"[day];
  // Draft rules belong to this opening of the dialog. Closing it never saves.
  const dayRules = new Map();
  const slots = new Map();
  const cells = [];
  let mode = "free";
  for (const day of days) {
    if (initial?.freeDays?.includes(day)) {
      dayRules.set(day, "free");
      continue;
    }
    if (initial?.requiredDays?.includes(day)) dayRules.set(day, "required");
    for (const section of sections) {
      const key = day + ":" + section;
      if (initial?.freeSlots?.includes(key)) slots.set(key, "free");
      else if (initial?.requiredSlots?.includes(key)) slots.set(key, "required");
    }
  }

  dialog.innerHTML = `
    <div class="line time-heading">
      <h2>指定上课时间</h2>
      <div class="line time-modes" role="group" aria-label="选择时间要求">
        <button type="button" data-mode="free" aria-pressed="true" autofocus><span aria-hidden="true">×</span>必须无课</button>
        <button type="button" data-mode="required" aria-pressed="false"><span aria-hidden="true">✓</span>必须有课</button>
        <button type="button" data-mode="any" aria-pressed="false">不限</button>
      </div>
    </div>
    <p id="timeGridHint">点星期设整天，点节次设整行，也可逐格点选或拖选。再点一次取消。<br>
      有课指本学期至少上一次，整天有课只需一节。无课指整个学期都空出。</p>
    <div class="time-matrix" role="group" aria-label="每周课程时间" aria-describedby="timeGridHint"></div>
    <div class="line time-actions">
      <button type="button" id="timeGridClear" class="link danger">全部清除</button>
      <span role="status"></span>
      <button type="button" id="timeGridCancel">取消</button>
      <button type="button" id="timeGridApply" class="primary">应用要求</button>
    </div>`;
  const matrix = dialog.querySelector(".time-matrix");
  const count = dialog.querySelector('[role="status"]');
  const tools = dialog.querySelectorAll("[data-mode]");
  for (const tool of tools) {
    tool.onclick = () => {
      mode = tool.dataset.mode;
      for (const button of tools) button.setAttribute("aria-pressed", String(button === tool));
    };
  }

  function setDay(day, value) {
    if (value === "any") dayRules.delete(day);
    else dayRules.set(day, value);
    // Requiring one class on this day still allows individual blocked periods.
    if (value !== "required" || sections.every(s => slots.get(day + ":" + s) === "free")) {
      for (const section of sections) slots.delete(day + ":" + section);
    }
  }

  function setSlot(day, section, value) {
    if (dayRules.get(day) === "free") {
      // Make an exception to a free day without losing its other exclusions.
      dayRules.delete(day);
      for (const s of sections) slots.set(day + ":" + s, "free");
    }
    const key = day + ":" + section;
    if (value === "any") slots.delete(key);
    else slots.set(key, value);
    if (sections.every(s => slots.get(day + ":" + s) === "free")) setDay(day, "free");
  }

  function refresh() {
    for (const day of days) {
      const rule = dayRules.get(day) || "any";
      const name = dayName(day);
      const heading = cells[0][day];
      heading.dataset.state = rule;
      heading.textContent = (name + " " + marks[rule]).trim();
      heading.title = name + "整天 · " + (rule === "required" ? "至少一节有课" : labels[rule]);
      heading.setAttribute("aria-label", heading.title);
      for (const section of sections) {
        const cell = cells[section][day];
        const value = rule === "free" ? "free" : slots.get(cell.dataset.slot) || "any";
        if (cell.dataset.state === value) continue;
        cell.dataset.state = value;
        cell.textContent = marks[value];
        cell.title = name + "第 " + section + " 节 · " + labels[value];
        cell.setAttribute("aria-label", cell.title);
      }
    }
    count.textContent = dayRules.size || slots.size
      ? "整天 " + dayRules.size + " 项 · 单节 " + slots.size + " 项" : "时间不限";
  }

  // A single tab stop for the whole matrix. Use the arrow keys to move
  // between adjacent periods, weekday headings and whole-row controls.
  let current;
  let stroke;
  for (const section of [0, ...sections]) {
    const row = document.createElement("div");
    row.className = "time-row";
    matrix.append(row);
    cells[section] = [];
    for (const day of [0, ...days]) {
      if (!day && !section) {
        const corner = document.createElement("span");
        corner.textContent = "整天";
        row.append(corner);
        continue;
      }
      const button = document.createElement("button");
      button.type = "button";
      cells[section][day] = button;
      row.append(button);
      current ??= button;
      button.tabIndex = current === button ? 0 : -1;
      button.onfocus = () => {
        current.tabIndex = -1;
        current = button;
        current.tabIndex = 0;
      };
      button.onkeydown = event => {
        const target = {
          ArrowUp: cells[section - 1]?.[day], ArrowDown: cells[section + 1]?.[day],
          ArrowLeft: cells[section][day - 1], ArrowRight: cells[section][day + 1]
        }[event.key];
        if (target) {
          event.preventDefault();
          target.focus();
        }
      };

      const toggle = () => button.dataset.state === mode ? "any" : mode;
      if (!section) {
        button.dataset.day = day;
        button.onclick = () => {
          // Toggling a required day off should not erase separate slot rules.
          if (mode === "required" && dayRules.get(day) === mode) dayRules.delete(day);
          else setDay(day, toggle());
          refresh();
        };
      } else if (!day) {
        button.dataset.section = section;
        button.textContent = "第 " + section + " 节";
        button.title = button.textContent + " · 设置整周";
        button.setAttribute("aria-label", button.title);
        button.onclick = () => {
          const value = days.every(d => cells[section][d].dataset.state === mode) ? "any" : mode;
          for (const d of days) setSlot(d, section, value);
          refresh();
        };
      } else {
        button.dataset.slot = day + ":" + section;
        button.onpointerdown = event => {
          if (event.button === 0 && event.pointerType === "mouse") stroke = { day, section, value: toggle() };
        };
        button.onpointerenter = event => {
          if (!stroke || !(event.buttons & 1)) return;
          if (!stroke.drawn) setSlot(stroke.day, stroke.section, stroke.value);
          stroke.drawn = true;
          setSlot(day, section, stroke.value);
          refresh();
        };
        button.onclick = event => {
          if (!event.detail || !stroke?.drawn) {
            setSlot(day, section, toggle());
            refresh();
          }
          stroke = null;
        };
      }
    }
  }
  matrix.onpointerleave = matrix.onpointercancel = () => { stroke = null; };
  dialog.querySelector("#timeGridClear").onclick = () => {
    dayRules.clear();
    slots.clear();
    refresh();
  };
  dialog.querySelector("#timeGridCancel").onclick = () => dialog.close();
  dialog.querySelector("#timeGridApply").onclick = () => {
    const result = { requiredDays: [], freeDays: [], requiredSlots: [], freeSlots: [] };
    for (const day of days) {
      const rule = dayRules.get(day);
      if (rule) result[rule + "Days"].push(day);
      for (const section of sections) {
        const key = day + ":" + section;
        if (slots.has(key)) result[slots.get(key) + "Slots"].push(key);
      }
    }
    dialog.close();
    onApply(result);
  };
  refresh();
  dialog.showModal();
  matrix.scrollTop = 0;
}
