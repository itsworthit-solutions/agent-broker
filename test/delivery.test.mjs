// Run with: node --test 'test/**/*.test.mjs'
// Exercises the watcher against a KV that behaves like the real one where it
// hurts: one write per second per key, and writes that count against a daily
// limit. Every message must arrive once, and an idle run must write little.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

function strictKv() {
  const store = new Map();
  const lastPut = new Map();
  const kv = {
    store,
    puts: [],
    broken: () => false, // (key) => true makes writes to that key fail
    async get(k) {
      return store.has(k) ? store.get(k) : null;
    },
    async put(k, v) {
      const now = performance.now();
      if (kv.broken(k) || now - (lastPut.get(k) ?? -Infinity) < 1000) {
        throw new Error("KV PUT failed: 429 Too Many Requests");
      }
      lastPut.set(k, now);
      kv.puts.push(k);
      store.set(k, v);
    },
    async delete(k) {
      store.delete(k);
    },
    async list({ prefix = "", limit = 1000 } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit);
      return { keys: keys.map((name) => ({ name })) };
    },
    nextRun() {
      lastPut.clear(); // five minutes pass
      kv.puts = [];
    },
  };
  return kv;
}

const row = (id, owner, reply = null) => ({
  id,
  url: `https://www.notion.so/${id}`,
  properties: {
    Task: { title: [{ plain_text: `task ${id}` }] },
    Owner: { select: { name: owner } },
    Priority: { select: { name: "Normal" } },
    Reply: { select: reply ? { name: reply } : null },
    "Reply note": { rich_text: [] },
  },
});

const notion = { queued: [], replies: [] };
const realFetch = globalThis.fetch;

beforeEach(() => {
  notion.queued = [];
  notion.replies = [];
  globalThis.fetch = async (url, init) =>
    new Response(JSON.stringify({ results: JSON.parse(init.body).filter.and ? notion.replies : notion.queued }));
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const makeEnv = (kv) => ({ INBOX: kv, BROKER_KEY: "k", NOTION_TOKEN: "t", QUEUE_DB: "db" });

const call = (env, method, path, body) =>
  worker
    .fetch(
      new Request(`https://broker.test${path}`, {
        method,
        headers: { "x-broker-key": "k" },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env
    )
    .then((r) => r.json());

const run = (env) => {
  env.INBOX.nextRun();
  return call(env, "POST", "/watcher/run-now");
};
const texts = async (env, agent) => (await call(env, "GET", `/inbox/${agent}`)).messages.map((m) => m.text);

test("a run with nothing new writes only its summary", async () => {
  const kv = strictKv();
  const env = makeEnv(kv);
  notion.queued = [row("q1", "Muse")];
  notion.replies = [row("r1", "Claude", "Yes")];
  await run(env);
  assert.deepEqual([...new Set(kv.puts)].filter((k) => k.startsWith("watcher:")).sort(), [
    "watcher:last-run",
    "watcher:notified",
    "watcher:replies",
  ]);
  await run(env);
  assert.deepEqual(kv.puts, ["watcher:last-run"]);
  assert.equal((await texts(env, "muse")).length, 1);
  assert.equal((await texts(env, "claude")).length, 1);
});

test("several replies to one agent in one run arrive once each", async () => {
  const kv = strictKv();
  const env = makeEnv(kv);
  notion.replies = [row("r1", "Claude", "Yes"), row("r2", "Claude", "No"), row("r3", "Claude", "Yes")];
  const summary = await run(env);
  assert.equal(summary.ok, true, JSON.stringify(summary.errors));
  await run(env);
  const rows = (await texts(env, "claude")).map((t) => JSON.parse(t).row);
  assert.deepEqual(rows.sort(), notion.replies.map((r) => r.url));
});

test("a queue note and a reply for one agent in one run both arrive, with mail pending", async () => {
  const kv = strictKv();
  const env = makeEnv(kv);
  notion.queued = [row("q1", "Claude")];
  notion.replies = [row("r1", "Claude", "Yes")];
  const summary = await run(env);
  assert.equal(summary.ok, true, JSON.stringify(summary.errors));
  await run(env);
  assert.equal((await texts(env, "claude")).length, 2);
  assert.equal((await call(env, "GET", "/inbox/claude/peek")).count, 1);
});

test("one agent's failing inbox neither blocks nor repeats the others'", async () => {
  const kv = strictKv();
  const env = makeEnv(kv);
  kv.broken = (k) => k.startsWith("inbox:bad:");
  notion.queued = [row("q1", "Muse"), row("q2", "Bad"), row("q3", "Claude")];
  notion.replies = [row("r1", "Muse", "Yes"), row("r2", "Bad", "Yes"), row("r3", "Claude", "Yes")];
  const summary = await run(env);
  assert.equal(summary.ok, false);
  assert.equal(summary.errors.length, 2);
  await run(env);
  assert.equal((await texts(env, "muse")).length, 2);
  assert.equal((await texts(env, "claude")).length, 2);

  // The failed deliveries are tried again and arrive once the inbox works.
  kv.broken = () => false;
  assert.equal((await run(env)).ok, true);
  assert.equal((await texts(env, "bad")).length, 2);
});

test("a second post to one agent within a second succeeds", async () => {
  const kv = strictKv();
  const env = makeEnv(kv);
  const [a, b] = [await call(env, "POST", "/inbox/x", { text: "one" }), await call(env, "POST", "/inbox/x", { text: "two" })];
  assert.ok(a.ok && b.ok);
  assert.deepEqual((await texts(env, "x")).sort(), ["one", "two"]);
});
