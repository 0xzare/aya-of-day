import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/worker.js";

// No credentials, real network, Workers runtime, or remote D1 are used.
const settings = { enabled: "1", send_time: "20:00", tz_offset: "210", selection_mode: "sequential" };
const fixture = { code: 200, data: [
  { edition: { type: "quran" }, text: "نص تجريبي", surah: { number: 1, name: "الفاتحة" }, numberInSurah: 1 },
  { edition: { type: "translation", identifier: "test" }, text: "ترجمهٔ آزمایشی" }
] };
const at = (utc) => Date.parse("2026-12-04T" + utc + ":00Z");

function harness(t, opts = {}) {
  const state = {
    settings: { ...settings, ...opts.settings }, locks: new Set(), sends: [], deliveries: [],
    network: [], unexpected: [], failure: opts.failure === true
  };
  t.mock.method(Date, "now", () => at(opts.utc || "16:30"));
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    state.network.push({ url, init });
    if (url.hostname === "api.alquran.cloud") return Response.json(fixture);
    if (url.hostname === "api.telegram.org" && url.pathname === "/botFAKE/sendMessage") {
      return state.failure
        ? Response.json({ ok: false, description: "Mock failure" }, { status: 503 })
        : Response.json({ ok: true, result: { message_id: 42 } });
    }
    state.unexpected.push(url.hostname);
    throw new Error("Unexpected mocked host");
  });

  const db = {
    async batch(statements) { return Promise.all(statements.map((s) => s.run())); },
    prepare(sql) {
      let args = [];
      return {
        bind(...bound) { args = bound; return this; },
        async all() {
          if (sql === "SELECT key, value FROM settings") {
            return { results: Object.entries(state.settings).map(([key, value]) => ({ key, value })) };
          }
          if (sql === "SELECT id, enabled, config FROM channels") {
            return { results: [
              { id: "telegram", enabled: 1, config: JSON.stringify({ bot_token: "FAKE", chat_id: "LOCAL-ONLY" }) },
              { id: "bale", enabled: Number(opts.badBale), config: "{}" }
            ] };
          }
          assert.fail("Unrecognized query: " + sql);
        },
        async run() {
          if (/^CREATE TABLE|^CREATE INDEX/.test(sql)) return {};
          if (sql.startsWith("INSERT OR IGNORE INTO daily_locks")) {
            if (state.locks.has(args[0])) return { meta: { changes: 0 } };
            state.locks.add(args[0]);
            if (opts.onLock) opts.onLock();
            return { meta: { changes: 1 } };
          }
          if (sql.startsWith("DELETE FROM daily_locks WHERE day_key =")) {
            state.locks.delete(args[0]);
            return {};
          }
          if (sql.startsWith("DELETE FROM daily_locks WHERE day_key <")) return {};
          if (sql.startsWith("INSERT INTO sends")) {
            state.sends.push({ day: args[0], ref: args[1], trigger: args[8], status: args[9] });
            return { meta: { last_row_id: state.sends.length } };
          }
          if (sql.startsWith("INSERT INTO deliveries")) {
            state.deliveries.push({ sendId: args[0], channel: args[1], ok: args[2], detail: args[3] });
            return {};
          }
          if (sql.startsWith("INSERT INTO settings")) { state.settings[args[0]] = args[1]; return {}; }
          if (sql.startsWith("INSERT INTO logs")) return {};
          assert.fail("Unrecognized statement: " + sql);
        }
      };
    }
  };

  return {
    ...state,
    async tick() {
      const tasks = [];
      await worker.scheduled({}, { DB: db }, { waitUntil(task) { tasks.push(task); } });
      assert.equal(tasks.length, 1);
      await Promise.all(tasks);
      assert.deepEqual(state.unexpected, []);
    },
    setFailure(value) { state.failure = value; }
  };
}

test("a tick before the configured Tehran window never sends", async (t) => {
  const h = harness(t, { utc: "16:25" });
  await h.tick();
  assert.equal(h.network.length, 0);
  assert.equal(h.locks.size, 0);
});

test("a disabled schedule does not send at the configured time", async (t) => {
  const h = harness(t, { settings: { enabled: "0" } });
  await h.tick();
  assert.equal(h.network.length, 0);
  assert.equal(h.locks.size, 0);
});

test("simultaneous eligible ticks publish once and log the expected channel", async (t) => {
  const h = harness(t);
  await Promise.all([h.tick(), h.tick()]);
  const sends = h.network.filter((r) => r.init?.method === "POST");
  assert.equal(sends.length, 1);
  const payload = JSON.parse(sends[0].init.body);
  assert.equal(payload.chat_id, "LOCAL-ONLY");
  assert.match(payload.text, /ترجمهٔ آزمایشی/);
  assert.deepEqual(h.sends, [{ day: "2026-12-04", ref: "1:1", trigger: "cron", status: "ok" }]);
  assert.deepEqual(h.deliveries, [{ sendId: 1, channel: "telegram", ok: 1, detail: "message_id=42" }]);
  assert.equal(h.settings.sequential_cursor, "2");
});

test("a total mock failure unlocks the day and the next tick retries the same verse", async (t) => {
  const h = harness(t, { failure: true });
  await h.tick();
  assert.equal(h.sends[0].status, "failed");
  assert.equal(h.locks.size, 0);
  assert.equal(h.settings.sequential_cursor ?? "1", "1");
  h.setFailure(false);
  await h.tick();
  assert.deepEqual(h.sends.map(({ ref, status }) => [ref, status]), [["1:1", "failed"], ["1:1", "ok"]]);
  assert.equal(h.locks.size, 1);
});

test("a partial success keeps the lock and does not send again to the successful channel", async (t) => {
  const h = harness(t, { badBale: true });
  await h.tick();
  await h.tick();
  assert.deepEqual(h.sends.map(({ status }) => status), ["partial"]);
  assert.equal(h.network.filter((r) => r.init?.method === "POST").length, 1);
  assert.equal(h.locks.size, 1);
});

test("if an eligible tick crosses local midnight, the publication keeps the locked day", async (t) => {
  const h = harness(t, { utc: "20:29", settings: { send_time: "23:55" }, onLock() { Date.now.mock.mockImplementation(() => at("20:31")); } });
  await h.tick();
  assert.deepEqual([...h.locks], ["2026-12-04"]);
  assert.equal(h.sends[0].day, "2026-12-04");
});
