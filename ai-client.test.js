const test = require("node:test");
const assert = require("node:assert/strict");
const client = require("./ai-client.js");

const baseUrl = "https://api.example.test/v1";
const key = "fake-secret";
const request = { baseUrl, key, model: "test-model", system: "解析排课要求", user: "每周三有课" };
const answer = JSON.stringify({ choices: [{ message: { content: " 周三 " } }] });

// Never send a real request, including when a validation test regresses.
test.beforeEach(t => {
  t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected network request"); });
  globalThis.chrome = { runtime: {} };
  t.after(() => { delete globalThis.chrome; });
});

test("API URL accepts a base path or a full chat endpoint, including loopback", () => {
  assert.equal(globalThis.AiClient, client);
  for (const suffix of ["", "/", "/chat/completions", "/chat/completions/"]) {
    assert.equal(client.endpoint(baseUrl + suffix), baseUrl + "/chat/completions");
  }
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    const url = "http://" + host + ":11434/v1";
    assert.equal(client.endpoint(url), url + "/chat/completions");
  }
  for (const bad of [
    "", null, "data:text/html,abc", "http://api.example.test", "http://localhost.example.test/v1",
    "http://127.1", "http://2130706433", "https://*.example.test", "https://***", "https://＊.example.test",
    "https://user:pass@api.example.test", "https://good.example.test\\@wrong.test", "https:///wrong.test",
    baseUrl + "?key=hidden", baseUrl + "#abc", baseUrl + "?", "https://example.test\n/v1"
  ]) assert.throws(() => client.endpoint(bad), /API|HTTPS/);
});

test("permission request is synchronous with the user click and limited to one hostname", async () => {
  let asked;
  chrome.permissions = { request(options, cb) { asked = options; cb(true); } };
  const pending = client.authorize("https://api.example.test:12345/v1");
  assert.deepEqual(asked, { origins: ["https://api.example.test/*"] });
  await pending;
  chrome.permissions.request = async () => false;
  await assert.rejects(client.authorize(baseUrl), /未授权/);
  chrome.permissions.request = (_, cb) => { chrome.runtime.lastError = { message: key }; cb(); };
  await assert.rejects(client.authorize(baseUrl), /无法申请/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("session keys never cross service, path or port, and clearing them preserves unrelated data", async () => {
  const store = { untouched: "saved" };
  chrome.storage = { session: {
    async set(items) { Object.assign(store, items); },
    async get(name) { return name === null ? { ...store } : { [name]: store[name] }; },
    async remove(names) { for (const name of [names].flat()) delete store[name]; }
  } };
  await client.saveKey(baseUrl, key);
  assert.equal(await client.loadKey(baseUrl + "/chat/completions"), key);
  const alternate = baseUrl + "/team";
  assert.equal(await client.loadKey(alternate), "");
  assert.equal(await client.loadKey("https://api.example.test:1234/v1"), "");
  assert.equal(await client.loadKey("https://other.example.test/v1"), "");
  await client.saveKey(alternate, "another");
  await client.saveKey(baseUrl, "");
  assert.equal(await client.loadKey(baseUrl), "");
  assert.equal(await client.loadKey(alternate), "another");
  await client.clearKey();
  assert.deepEqual(store, { untouched: "saved" });
  delete chrome.storage.session;
  await assert.rejects(client.saveKey(baseUrl, key), /会话/);
});

test("only the explicit model and two prompts are sent, with no cookies, referrer or redirect", async () => {
  fetch.mock.mockImplementation(async () => new Response(answer));
  const result = await client.complete({ ...request, course: "不传课程", url: "secret-url", messages: ["no"] });
  assert.equal(result, "周三");
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, baseUrl + "/chat/completions");
  assert.equal(options.method, "POST");
  assert.equal(options.redirect, "error");
  assert.equal(options.credentials, "omit");
  assert.equal(options.cache, "no-store");
  assert.equal(options.referrerPolicy, "no-referrer");
  assert.equal(options.headers.Authorization, "Bearer " + key);
  assert.deepEqual(JSON.parse(options.body), {
    model: request.model, stream: false,
    messages: [{ role: "system", content: request.system }, { role: "user", content: request.user }]
  });
  await client.complete({ ...request, baseUrl: "http://localhost:11434/v1", key: "" });
  assert.equal(Object.hasOwn(fetch.mock.calls[1].arguments[1].headers, "Authorization"), false);
});

test("malformed inputs and cancellation before a request never reach fetch", async () => {
  for (const patch of [{ key: " " }, { key: "abc\ndef" }, { model: "" }, { system: [] }, { user: {} }]) {
    await assert.rejects(client.complete({ ...request, ...patch }), /密钥|模型|排课/);
  }
  await assert.rejects(client.complete({ ...request, signal: AbortSignal.abort() }), /取消/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("bad replies and transport errors never echo secrets or response bodies", async () => {
  for (const [reply, reason] of [
    [new Response(key, { status: 401 }), /401/],
    [new Response(key + "broken-json"), /格式/],
    [Response.json({ error: { message: key } }), /格式/],
    [Response.json({ choices: [{ finish_reason: "length", message: { content: key } }] }), /截断/],
    [new Response(answer, { headers: { "Content-Length": "999999" } }), /过长/],
    [new Response("大".repeat(200000)), /过长/],
    [new Error(key), /无法连接/]
  ]) {
    fetch.mock.mockImplementation(async () => {
      if (reply instanceof Error) throw reply;
      return reply;
    });
    await assert.rejects(client.complete(request), err => !err.message.includes(key) && reason.test(err.message));
  }
});

test("user cancellation and timeout abort the underlying request and report different errors", async t => {
  let expire;
  t.mock.method(globalThis, "setTimeout", fn => { expire = fn; });
  fetch.mock.mockImplementation((_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error(key)), { once: true });
  }));
  const controller = new AbortController();
  const cancelled = client.complete({ ...request, signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, /取消/);
  const timedOut = client.complete(request);
  expire();
  await assert.rejects(timedOut, /超时/);
});
