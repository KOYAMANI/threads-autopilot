import { env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { api, registerUser, testDb, insertAccount, mockToken } from "./helpers";
import { createApp } from "../src/app";
import { encrypt, sha256Hex } from "../src/lib/crypto";
import { signToken } from "../src/lib/session";
import {
  enqueueForCron,
  enqueueJob,
  makeJobContext,
  runJobs,
  dispatchJobs,
  DISPATCH_LEASE_MIN,
  runDuePublishes,
} from "../src/lib/jobs";

beforeEach(async () => {
  await testDb().run("DELETE FROM jobs");
  await testDb().run("DELETE FROM cron_sweeps");
  await testDb().run("DELETE FROM accounts");
});
it("1000 connected accounts all receive hourly and daily jobs through durable pages", async () => {
  const u = await registerUser(),
    db = testDb(),
    now = new Date("2026-09-07T18:00:00Z");
  for (let i = 0; i < 1000; i++)
    await db.run(
      `INSERT INTO accounts(id,user_id,threads_user_id,username,color,token_enc,token_obtained_at,created_at) VALUES (?,?,?,?,?,?,?,?)`,
      `capacity-${String(i).padStart(4, "0")}`,
      u.userId,
      String(i),
      "test",
      "#000",
      "unread-test-token",
      now.toISOString(),
      now.toISOString(),
    );
  await enqueueForCron(makeJobContext(env, { now }), "0 * * * *");
  await enqueueForCron(makeJobContext(env, { now }), "0 18 * * *");
  for (let i = 0; i < 7; i++)
    await enqueueForCron(makeJobContext(env, { now }), "* * * * *");
  expect(
    (
      await db.first<{ n: number }>(
        "SELECT COUNT(*) n FROM cron_sweeps WHERE done=0",
      )
    )?.n,
  ).toBe(0);
  expect(
    (
      await db.first<{ n: number }>(
        "SELECT COUNT(*) n FROM jobs WHERE account_id IS NOT NULL",
      )
    )?.n,
  ).toBe(9000);
  expect(
    (
      await db.first<{ n: number }>(
        "SELECT COUNT(*) n FROM jobs WHERE account_id='capacity-0999'",
      )
    )?.n,
  ).toBe(9);
  const before = (await db.first<{ n: number }>("SELECT COUNT(*) n FROM jobs"))!
    .n;
  await db.run("UPDATE jobs SET status='done'");
  await enqueueForCron(makeJobContext(env, { now }), "0 * * * *");
  expect(
    (await db.first<{ n: number }>("SELECT COUNT(*) n FROM jobs"))!.n,
  ).toBe(before);
});
it("concurrent enqueue is atomic and queue redelivery cannot execute a completed job again", async () => {
  const u = await registerUser(),
    accountId = await insertAccount({ userId: u.userId });
  const ids = await Promise.all(
    Array.from({ length: 8 }, () =>
      enqueueJob(makeJobContext(env), "clicks", { accountId }),
    ),
  );
  expect(ids.filter(Boolean)).toHaveLength(1);
  let calls = 0;
  const handlers = {
    clicks: async () => {
      calls++;
    },
  };
  await runJobs(makeJobContext(env), handlers, ids.find(Boolean)!);
  await runJobs(makeJobContext(env), handlers, ids.find(Boolean)!);
  expect(calls).toBe(1);
});
it("queue dispatch leases prevent repeated dispatch and respect D1 binding limits", async () => {
  const ctx = makeJobContext(env);
  for (let i = 0; i < 1005; i++)
    await enqueueJob(makeJobContext(env, {now:ctx.now}), "cleanup", { force: true });
  const messages: unknown[][] = [];
  ctx.env = {
    ...env,
    JOB_QUEUE: {
      sendBatch: async (items: unknown[]) => {
        messages.push(items);
      },
    } as unknown as Queue<{ jobId: string }>,
  };
  await dispatchJobs(ctx);
  expect(messages).toHaveLength(10);
  expect(messages.every((batch) => batch.length === 98)).toBe(true);
  await dispatchJobs(makeJobContext(ctx.env));
  expect(messages[10]).toHaveLength(25);
  await dispatchJobs(makeJobContext(ctx.env));
  expect(messages).toHaveLength(11);
});
it("publish jobs skip the shared queue and run from the minutely cron (DECISIONS 2026-12-10)", async () => {
  const ctx = makeJobContext(env);
  const publishId = (await enqueueJob(makeJobContext(env, { now: ctx.now }), "publish", { force: true }))!;
  const cleanupId = (await enqueueJob(makeJobContext(env, { now: ctx.now }), "cleanup", { force: true }))!;
  const sent: string[] = [];
  ctx.env = {
    ...env,
    JOB_QUEUE: {
      sendBatch: async (items: { body: { jobId: string } }[]) => {
        sent.push(...items.map((m) => m.body.jobId));
      },
    } as unknown as Queue<{ jobId: string }>,
  };
  await dispatchJobs(ctx);
  // 分析などは Queue へ、投稿は送らない（毎分の cron がその場で出す）
  expect(sent).toEqual([cleanupId]);
  const leased = await testDb().first<{ dispatched_until: string }>("SELECT dispatched_until FROM jobs WHERE id=?", cleanupId);
  expect(leased?.dispatched_until).toBe(new Date(ctx.now.getTime() + DISPATCH_LEASE_MIN * 60_000).toISOString());

  // その場で出す側は publish だけを拾う
  const ran: string[] = [];
  const handler = async (_c: unknown, job: { id: string }) => { ran.push(job.id); };
  await runJobs(makeJobContext(env), { publish: handler, cleanup: handler }, undefined, ["publish"]);
  expect(ran).toEqual([publishId]);
});
it("the minutely cron waits inside its minute for the next thread step instead of the next cron", async () => {
  let now = Date.parse("2026-12-10T00:00:00.000Z");
  const first = (await enqueueJob(makeJobContext(env, { now: new Date(now) }), "publish", { force: true }))!;
  const second = (await enqueueJob(makeJobContext(env, { now: new Date(now + 20_000) }), "publish", { force: true, nextRunAt: new Date(now + 20_000) }))!;
  const late = (await enqueueJob(makeJobContext(env, { now: new Date(now) }), "publish", { force: true, nextRunAt: new Date(now + 70_000) }))!;
  const waits: number[] = [];
  await runDuePublishes(env, { start: now, clock: () => now, sleep: async (ms) => { waits.push(ms); now += ms; } });
  const status = async (id: string) => (await testDb().first<{ status: string }>("SELECT status FROM jobs WHERE id=?", id))?.status;
  expect(await status(first)).toBe("done");
  expect(await status(second)).toBe("done");
  // 次の cron の分は、その cron に任せる
  expect(await status(late)).toBe("pending");
  // 次の時刻まで待つ（4つの係がそれぞれ待つので、最初の待ちだけを見る）
  expect(waits[0]).toBe(20_300);
});
it("the minutely cron sends a post that comes due during its minute at that time, not at the next cron", async () => {
  // 本番の cron は毎分 50 秒台に起きる。9:00:00 の予約を 8:59:53 の cron が 9:00:00 に出す
  let now = Date.parse("2026-12-10T23:59:53.000Z");
  const user = await registerUser();
  const accountId = await insertAccount({ userId: user.userId, token: mockToken(crypto.randomUUID()) });
  await testDb().run("UPDATE accounts SET settings_json=? WHERE id=?", JSON.stringify({ minGapMin: 0 }), accountId);
  const id = crypto.randomUUID();
  const due = "2026-12-11T00:00:00.000Z";
  await testDb().run(
    "INSERT INTO queue(id,account_id,body,status,source,scheduled_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
    id, accountId, "定刻に出す投稿", "scheduled", "manual", due, due, due,
  );
  const waits: number[] = [];
  // 偽の時計では待ちが一瞬で終わり、ほかの係の待ちが時計を進めてしまうので、係は1つで見る
  await runDuePublishes(env, { start: now, clock: () => now, sleep: async (ms) => { waits.push(ms); now += ms; }, concurrency: 1 });
  const row = await testDb().first<{ status: string; root_published_at: string }>("SELECT status, root_published_at FROM queue WHERE id=?", id);
  expect(waits).toEqual([7_300]);
  expect(row?.status).toBe("done");
  expect(Date.parse(row!.root_published_at) - Date.parse(due)).toBeLessThan(2_000);
});
it("logout removes only the current device push registration; AI deletion clears server key", async () => {
  const a = await registerUser(),
    db = testDb();
  await db.run(
    "INSERT INTO push_subscriptions(id,user_id,json,created_at,session_id) VALUES (?,?,?,?,?)",
    "own",
    a.userId,
    await encrypt("{}", env.ENC_KEY),
    new Date().toISOString(),
    await sha256Hex(a.cookie.slice(4)),
  );
  await db.run(
    "INSERT INTO push_subscriptions(id,user_id,json,created_at,session_id) VALUES (?,?,?,?,?)",
    "other",
    a.userId,
    "dummy",
    new Date().toISOString(),
    "other-session",
  );
  expect(
    (
      await api("PUT", "/api/ai/settings", {
        cookie: a.cookie,
        body: { provider: "gemini", key: "test-only-key", storeOnServer: true },
      })
    ).status,
  ).toBe(200);
  expect(
    (await api("DELETE", "/api/ai/settings/key", { cookie: a.cookie })).status,
  ).toBe(200);
  expect(
    (await api("GET", "/api/ai/settings", { cookie: a.cookie })).body.data
      .hasKey,
  ).toBe(false);
  expect(
    (await api("POST", "/api/auth/logout", { cookie: a.cookie })).status,
  ).toBe(200);
  expect(
    await db.first("SELECT id FROM push_subscriptions WHERE id='own'"),
  ).toBeNull();
  expect(
    await db.first("SELECT id FROM push_subscriptions WHERE id='other'"),
  ).not.toBeNull();
});
it("a raced reset rejected with 400 never changes the accepted password", async () => {
  const u = await registerUser(),
    db = testDb(),
    id = crypto.randomUUID(),
    expires = Math.floor(Date.now() / 1000) + 1800;
  const token = await signToken(env.SESSION_SECRET, {
    purpose: "pwreset",
    sub: id,
    extra: "",
    expires,
  });
  await db.run(
    "INSERT INTO password_resets(id,user_id,token_hash,expires_at,used_at,created_at) VALUES (?,?,?,?,NULL,?)",
    id,
    u.userId,
    await sha256Hex(token),
    new Date(expires * 1000).toISOString(),
    new Date().toISOString(),
  );
  let signal!: () => void, release!: () => void;
  const read = new Promise<void>((r) => {
      signal = r;
    }),
    gate = new Promise<void>((r) => {
      release = r;
    });
  const delayed = new Proxy(env.DB, {
    get(target, p) {
      if (p === "prepare")
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (
            !sql.includes("FROM password_resets WHERE id=?") ||
            !sql.startsWith("SELECT id,")
          )
            return stmt;
          const wrap = (s: D1PreparedStatement): D1PreparedStatement =>
            new Proxy(s, {
              get(t, k) {
                if (k === "bind")
                  return (...args: unknown[]) => wrap(t.bind(...args));
                if (k === "first")
                  return async () => {
                    const row = await t.first();
                    signal();
                    await gate;
                    return row;
                  };
                const v = Reflect.get(t, k, t);
                return typeof v === "function" ? v.bind(t) : v;
              },
            });
          return wrap(stmt);
        };
      const v = Reflect.get(target, p, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const pending = createApp().fetch(
    new Request("https://test.local/api/auth/reset", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify({ token, password: "rejected-password" }),
    }),
    { ...env, DB: delayed },
  );
  await read;
  const accepted = await api("POST", "/api/auth/reset", {
    body: { token, password: "accepted-password" },
  });
  release();
  expect(accepted.status).toBe(200);
  expect((await pending).status).toBe(400);
  expect(
    (
      await api("POST", "/api/auth/login", {
        body: { email: u.email, password: "accepted-password" },
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await api("POST", "/api/auth/login", {
        body: { email: u.email, password: "rejected-password" },
      })
    ).status,
  ).toBe(401);
});
it("source quota rejects excess inserts without changing other users data", async () => {
  const a = await registerUser(),
    b = await registerUser(),
    db = testDb();
  for (let i = 0; i < 200; i++)
    await db.run(
      "INSERT INTO sources(id,user_id,type,title,content,created_at) VALUES (?,?,'text','test','test',?)",
      crypto.randomUUID(),
      a.userId,
      new Date().toISOString(),
    );
  expect(
    (
      await api("POST", "/api/sources", {
        cookie: a.cookie,
        body: { type: "text", content: "excess" },
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await api("POST", "/api/sources", {
        cookie: b.cookie,
        body: { type: "text", content: "allowed" },
      })
    ).status,
  ).toBe(201);
});

it("maintenance stops API writes before user data changes", async () => {
  const a = await registerUser();
  const request = new Request("https://test.local/api/sources", {
    method: "POST",
    headers: {
      Cookie: a.cookie,
      "Content-Type": "application/json",
      "X-Requested-With": "fetch",
    },
    body: JSON.stringify({ type: "text", content: "blocked" }),
  });
  expect(
    (await createApp().fetch(request, { ...env, MAINTENANCE_MODE: "1" }))
      .status,
  ).toBe(503);
  expect(
    await testDb().first("SELECT id FROM sources WHERE user_id=?", a.userId),
  ).toBeNull();
});
it("parallel publish workers take different accounts at once, and never two jobs of one account", async () => {
  const now = new Date("2026-12-10T00:00:00.000Z");
  const u = await registerUser();
  const a = await insertAccount({ userId: u.userId });
  const b = await insertAccount({ userId: u.userId });
  for (const accountId of [a, a, b]) await enqueueJob(makeJobContext(env, { now }), "publish", { accountId, force: true });
  let active = 0, peak = 0;
  const seen: string[] = [];
  const slow = async (_ctx: unknown, job: { accountId: string | null }) => {
    active++; peak = Math.max(peak, active); seen.push(job.accountId!);
    await new Promise((r) => setTimeout(r, 30));
    active--;
  };
  const one = () => runJobs(makeJobContext(env, { now }), { publish: slow }, undefined, ["publish"], 1);
  const results = await Promise.all([one(), one(), one()]);
  expect(peak).toBe(2);
  expect(results.filter((r) => r.processed === 1)).toHaveLength(2);
  expect(new Set(seen)).toEqual(new Set([a, b]));
});
it("the minutely cron stops taking new publish jobs before the D1 per-invocation query limit", async () => {
  const now = Date.parse("2026-12-10T00:00:00.000Z");
  const u = await registerUser();
  const a = await insertAccount({ userId: u.userId });
  const id = (await enqueueJob(makeJobContext(env, { now: new Date(now) }), "publish", { accountId: a, force: true }))!;
  // 前半ですでに上限近くまで使っていたら、新しいジョブは取らずに次の cron に回す
  await runDuePublishes(env, { start: now, clock: () => now, sleep: async () => {}, usedQueries: 990 });
  expect((await testDb().first<{ status: string }>("SELECT status FROM jobs WHERE id=?", id))?.status).toBe("pending");
});
