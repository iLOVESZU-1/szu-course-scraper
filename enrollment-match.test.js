const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const { validTarget, inspect } = require("./enrollment-match.js");

const target = Object.freeze({
  courseName: "示例课", courseNumber: "1000000012", classNumber: "01", courseTotalNumber: "12345678",
  teacher: "示例教师", credits: "2", time: "1-17单周 周二 3-4节；2-16双周 周四 7-8节"
});
const visible = node => !node.closest(".hidden");

function page(t) {
  const { window } = new JSDOM("<main></main>");
  const document = window.document;
  let clicks = 0;
  document.addEventListener("click", () => { clicks++; });
  t.after(() => {
    window.close();
    assert.equal(clicks, 0, "inspection must be read-only");
  });
  return (html, fields = {}, className = "cv-course-card") => {
    const node = document.createElement("div");
    node.className = className;
    node.innerHTML = html;
    document.querySelector("main").append(node);
    return { node, course: { ...target, ...fields } };
  };
}

function check(entries, state) {
  const result = inspect(target, entries, visible);
  assert.equal(result.state, state, result.text);
  assert.equal(Boolean(result.button), state === "ready");
  return result;
}

test("requires a numbered, scheduled class with a known teacher; manual blocks are not enrollment targets", () => {
  assert.ok(validTarget(target));
  for (const missing of [
    { courseNumber: "" }, { courseName: "" }, { classNumber: "" }, { classNumber: "01-02" },
    { time: "待定" }, { teacher: "" }, { teacher: "待定" },
    { source: "手动添加" }, { manualSlots: [] }, { manualId: "manual-1" }
  ]) {
    const invalid = { ...target, ...missing };
    assert.equal(validTarget(invalid), false);
    assert.equal(inspect(invalid, [], visible).state, "manual");
  }
});

const info = '<div class="cv-info"><h5><span class="cv-info-title">[01]示例教师</span></h5>' +
  '<div title="时间">1-17单周 周二 3-4节；2-16双周 周四 7-8节</div></div>';
const choice = '<div>请选择志愿<select><option>第一志愿</option></select><button>选择</button><button>取消</button></div>';

test("a numbered teaching card can open preferences without a visible enrollment button", t => {
  const add = page(t);
  const entry = add(info + '<a href="#">课程详情</a><span>容量 20 志愿人数 12 第一志愿人数 8</span>' +
    '<div hidden>' + choice + '</div>');
  const result = check([entry], "ready");
  assert.equal(result.kind, "card");
  assert.equal(result.button, entry.node);
  assert.equal(result.actionLabel, "打开志愿框");
  assert.equal(result.seats, undefined);
  entry.node.insertAdjacentHTML("beforeend", "<span>余量 1</span>");
  assert.equal(check([entry], "ready").seats, 1);
  entry.node.insertAdjacentHTML("beforeend", "<button>选课</button>");
  assert.equal(check([entry], "ready").button, entry.node.lastElementChild);
  entry.node.querySelector("[hidden]").hidden = false;
  check([entry], "blocked");
});

test("a card cannot become a fallback action for ambiguous, hidden, changed or second-step controls", t => {
  const add = page(t);
  for (const markup of [
    info + info, info.replace("[01]", "[02]"), info.replace("示例教师", "他人"),
    info.replace('class="cv-info-title"', 'class="cv-info-title" hidden'),
    info + "<div>第一志愿</div>", info + "<button>选择</button>", info + "<span>选择</span>",
    info + "<select><option>第一志愿</option></select>", info + "<button>其他操作</button>",
    info + "<button>取消</button>", info + "<div>换班</div>"
  ]) check([add(markup)], "unknown");
  check([add(info, {}, "cv-row")], "unknown");
  check([add(info + choice)], "blocked");
  check([add(info + "<span>时间冲突</span>")], "blocked");
  check([add(info + "<span>已满</span>")], "full");
  check([add(info + "<span>已加入志愿</span>")], "selected");
  check([add(info + "<span>退选</span>")], "selected");
  check([add(info, {}, "cv-course-card selected")], "selected");
  for (const [key, value] of [["onclick", "withdraw()"], ["data-action", "退课"],
    ["aria-disabled", "true"], ["style", "pointer-events:none"]]) {
    const item = add(info);
    item.node.setAttribute(key, value);
    check([item], "blocked");
  }
});

test("matches only one live numbered class and rejects changed details even if another row looks identical", t => {
  const add = page(t);
  const action = "<button>选课</button>";
  const matching = add(action, { time: "2-16周（双） 星期四 7–8节；1-17周（单） 星期二 3、4节" });
  const other = [add(action, { classNumber: "1" }), add(action, { courseNumber: "1000000013" })];
  check(other, "missing");
  assert.equal(check([...other, matching], "ready").node, matching.node);
  check([matching, add(action)], "ambiguous");
  for (const replacement of [
    { courseName: "同号其他课" }, { teacher: "不同教师" }, { teacher: "" },
    { courseTotalNumber: "98765432" }, { credits: "3" },
    { time: "1-17双周 周二 3-4节；2-16双周 周四 7-8节" }, { time: "1-17单周 周二 3-4节" }
  ]) check([...other, add(action, replacement)], "changed");
  matching.node.remove();
  check([...other, matching], "missing");
});

test("rechecks positive controls on cards and public course rows without consulting stale cached notices", t => {
  const add = page(t);
  for (const markup of [
    "<button type='button'>选 课</button>", "<input type='button' value='选择该班'>",
    "<a href='javascript:void(0)'>加入志愿</a>", "<div role='button'>选择该教学班</div>"
  ]) {
    const row = add("<span>剩余名额：</span><b>２</b><span>已选人数 36</span>" + markup,
      { rawText: "已满 [冲突] 退选" }, "cv-row");
    const current = check([row], "ready");
    assert.equal(current.seats, 2);
    assert.equal(current.button, row.node.lastElementChild);
    row.node.querySelector("b").textContent = "0";
    assert.equal(check([row], "full").seats, 0);
  }
});

test("full and uncertain seat counts are never inferred from capacity or preference counts", t => {
  const add = page(t);
  for (const counts of ["容量 50 已选人数 50 第一志愿人数 1", "容量：60 选中人数：38", "剩余 5 分钟", "剩余人数未知", "余量 1/30",
    "剩余 2 学分", "剩余 2 次", "志愿剩余：1", "学分余量：2 学分"]) {
    assert.equal(check([add(counts + "<button>选课</button>")], "ready").seats, undefined);
  }
  for (const signal of ["余量 0", "剩余容量：0", "已满", "人数已满", "无余位"]) {
    check([add(signal + "<button disabled>选课</button>")], "full");
  }
  const note = add("<div class='cv-caption-text'>选课说明：剩余名额 2</div><button title='余位 2'>选课</button>");
  assert.equal(check([note], "ready").seats, undefined);
  check([add("已满 余量 2 <button>选课</button>")], "unknown");
  check([add("余量 2 余量 0 <button>选课</button>")], "unknown");
  check([add("余量：0/30 <button>选课</button>")], "unknown");
  check([add("<button title='已满'>选课</button>")], "full");
});

test("never returns a control for a disabled, ambiguous, ranked or contradictory action", t => {
  const add = page(t);
  for (const markup of [
    "<button disabled>选课</button>", "<div aria-disabled='true'><button>选课</button></div>",
    "<button style='pointer-events:none'>选课</button>", "<div class='disabled'><button>选课</button></div>",
    "<form><button>选课</button></form>", "<button aria-label='退课'>选课</button>",
    "<button type='submit'>选课</button>", "<form id='other'></form><button form='other'>选课</button>",
    "<button onclick='withdraw()'>选课</button>", "<a href='/other'>选课</a>",
    "<button title='选为第一志愿'>加入志愿</button>",
    "<button title='未开放'>选课</button>",
    "时间冲突 <button>选课</button>", "未开放 <button>选课</button>", "不可选 <button>选课</button>"
  ]) check([add(markup)], "blocked");
  for (const status of ["已选", "已选中", "退选", "已提交志愿", "取消志愿"]) {
    check([add(status + " <button>选课</button>")], "selected");
  }
  for (const markup of [
    "<button>选为第一志愿</button>", "<button>确认选课</button>", "<button>取消</button>",
    "<button hidden>选课</button>", "<button class='hidden'>加入志愿</button>",
    "<div class='cv-course-card'><button>选课</button></div>"
  ]) check([add(markup)], "unknown");
  check([add("<button>选课</button><button>加入志愿</button>")], "ambiguous");
  check([add("<div hidden>已满</div><button hidden>退选</button><button>选课</button>")], "ready");
});
