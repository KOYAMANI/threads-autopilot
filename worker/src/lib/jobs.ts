/**
 * ジョブ実行の入口（SPEC §8.1 / §8.2）。
 *
 * - `jobs` テーブルがキュー。`scheduled()` が cron に応じて投入し、`runJobs()` が
 *   期限到来分を優先度順に処理する
 * - 1回の `runJobs()` は3つの予算（時間 / 外部fetch / D1クエリ）の範囲で動く。
 *   どれかが尽きたら `BudgetExceeded` を投げ、`state_json` を保存して
 *   `next_run_at=now` の pending に戻す（続きは次の5分）
 * - 同じ `type+account_id` の pending|running は重複投入しない
 * - `running` のまま10分以上経ったジョブは pending に戻す
 * - 失敗は `attempts` を増やし、指数バックオフ（1,2,4,8分）で5回まで。以後 `failed`
 */
import { envInt, type Env } from "../env";
import { budgetFromEnv, createBudget, isBudgetExceeded, type Budget, type CountBudget } from "./budget";
import { createDb, type Db } from "./db";
import { markNeedsReauth, isReauthError } from "./accounts";
import { redact } from "./redact";
import { autopilotRunning } from "./autopilot-pause";
import { ThreadsApiError } from "./threads-error";
import { HANDLERS } from "../jobs/registry";

/* ── ジョブの種類と優先度（SPEC §8.2） ─────────────── */

export const JOB_TYPES = [
  "publish",
  "full_sync",
  "insights_recent",
  "insights_daily",
  "insights_old",
  "daily_views",
  "followers",
  "demographics",
  "clicks",
  "token_refresh",
  "cleanup",
  "ap_plan",
  "ap_notify",
  "ap_score",
  "daily_digest",
  "sheets_sync",
  "note_write",
] as const;

export type JobType = (typeof JOB_TYPES)[number];

/** 小さいほど先に走る。publish 系は常に最優先（SPEC §8.2）。 */
export const JOB_PRIORITY: Record<JobType, number> = {
  publish: 1,
  insights_recent: 3,
  // ap_notify は「もう出る」と伝えるものなので、計画より先に届かせる
  ap_notify: 3,
  ap_plan: 4,
  full_sync: 4,
  token_refresh: 4,
  followers: 5,
  daily_views: 5,
  clicks: 6,
  insights_daily: 6,
  insights_old: 8,
  demographics: 8,
  ap_score: 7,
  // 日次ダイジェスト（M7）。急がないので採点のあと
  daily_digest: 8,
  cleanup: 9,
  sheets_sync: 8,
  // note の章を書く。利用者が画面で待っているので同期系と同じ早さ
  note_write: 4,
};

/* ── 実行文脈 ──────────────────────────────────────── */

export type JobState = Record<string, unknown>;

export type RunningJob = {
  id: string;
  type: JobType;
  accountId: string | null;
  attempts: number;
  /** ハンドラが直接書き換える。予算切れのときはこの中身がそのまま保存される */
  state: JobState;
};

export type JobContext = {
  env: Env;
  /** 作業用の Db。MAX_DB_QUERIES を消費する */
  db: Db;
  /** ジョブ台帳（jobs テーブル）専用の Db。作業予算とは別枠（下のコメント参照） */
  sys: Db;
  budget: Budget;
  now: Date;
};

export type JobHandler = (ctx: JobContext, job: RunningJob) => Promise<void>;

/** Bookkeeping reserves 190 queries alongside the 800-query work budget. Cron pages use batched INSERT SELECT. */
export const JOB_BOOKKEEPING_QUERIES = 190;

function systemDb(env: Env, scheduler = false): Db {
  return createDb(
    env.DB,
    createBudget({
      dbQueries: env.WORKERS_PLAN === "free" ? (scheduler ? 37 : 16) : JOB_BOOKKEEPING_QUERIES,
      subrequests: 0,
      timeMs: Number.MAX_SAFE_INTEGER,
    }),
  );
}

/** 本番（`scheduled()` とルート）用。時間予算は実時間で数える。 */
export function createJobContext(env: Env, now = new Date()): JobContext {
  const budget = budgetFromEnv(env);
  return { env, db: createDb(env.DB, budget), sys: systemDb(env), budget, now };
}

/** Cron only enqueues/dispatches. Its total free DB allowance is 8 work + 37 bookkeeping + 3 cron telemetry = 48. */
export function createSchedulerContext(env: Env, now = new Date()): JobContext {
  if (env.WORKERS_PLAN !== "free") return createJobContext(env, now);
  const budget = createBudget({ dbQueries: 8, subrequests: 20, timeMs: 20000 });
  return { env, db: createDb(env.DB, budget), sys: systemDb(env, true), budget, now };
}

/** リクエスト経路（routes/*.ts）から使う。作業用 Db と予算は Hono の文脈のものを流用する。 */
export function jobContextFrom(env: Env, db: Db, budget: Budget, now = new Date()): JobContext {
  return { env, db, sys: systemDb(env), budget, now };
}

/**
 * テスト用。予算と論理時刻を明示して文脈を作る。
 * `now` を進めることで「48h 経過後の取得」などを再現できる（SPEC §14）。
 */
export function makeJobContext(
  env: Env,
  options: {
    now?: Date;
    subrequests?: number;
    dbQueries?: number;
    timeMs?: number;
    clock?: () => number;
  } = {},
): JobContext {
  const budget = createBudget({
    subrequests: options.subrequests ?? Math.min(envInt(env.MAX_SUBREQUESTS, 300), env.WORKERS_PLAN === "free" ? 20 : 300),
    dbQueries: options.dbQueries ?? Math.min(envInt(env.MAX_DB_QUERIES, 800), env.WORKERS_PLAN === "free" ? 32 : 800),
    timeMs: options.timeMs ?? envInt(env.JOB_TIME_BUDGET_MS, 20000),
    ...(options.clock ? { now: options.clock } : {}),
  });
  return {
    env,
    db: createDb(env.DB, budget),
    sys: systemDb(env),
    budget,
    now: options.now ?? new Date(),
  };
}

/* ── 投入 ──────────────────────────────────────────── */

export type EnqueueOptions = {
  accountId?: string | null;
  nextRunAt?: Date;
  priority?: number;
  state?: JobState;
  /** 同種の pending|running があっても投入する（既定 false） */
  force?: boolean;
};

/**
 * ジョブを1件投入する。同じ `type + account_id` の `pending|running` があれば何もしない。
 * @returns 投入したジョブID。重複で見送ったときは null
 */
export async function enqueueJob(
  ctx: JobContext,
  type: JobType,
  options: EnqueueOptions = {},
): Promise<string | null> {
  const accountId = options.accountId ?? null;
  const id = crypto.randomUUID();
  const nowIso = ctx.now.toISOString();
  const inserted = await ctx.sys.run(
    `INSERT INTO jobs (id,type,account_id,state_json,status,priority,next_run_at,attempts,last_error,created_at,updated_at)
     SELECT ?,?,?,?,'pending',?,?,0,NULL,?,?
     WHERE ?=1 OR NOT EXISTS (SELECT 1 FROM jobs WHERE type=? AND account_id IS ? AND status IN ('pending','running'))`,
    id, type, accountId, JSON.stringify(options.state ?? {}), options.priority ?? JOB_PRIORITY[type] ?? 5,
    (options.nextRunAt ?? ctx.now).toISOString(), nowIso, nowIso, options.force ? 1 : 0, type, accountId,
  );
  if (!inserted.changes) return null;
  return id;
}

/* ── cron（SPEC §8.2） ─────────────────────────────── */

const CRON_5MIN = "*/5 * * * *";
const CRON_HOURLY = "0 * * * *";
const CRON_DAILY = "0 18 * * *";

/** 週1のジョブを回す曜日（UTC 日曜）。SPEC §8.2 が「週1」としか書いていないので固定する。 */
export const WEEKLY_UTC_DAY = 0;

/**
 * cron に応じてジョブを投入する（SPEC §8.2）。
 * 5分ごとの cron は投入せず `runJobs()` だけを回す。
 */
export async function enqueueForCron(ctx: JobContext, cron: string): Promise<void> {
  try {
    await enqueueForCronInner(ctx, cron);
  } catch (e) {
    // 台帳の予算切れで投入しきれなかっただけ。積めたぶんは `runJobs` に回し、
    // 残りは次の cron が積む（同じ `type+account_id` は重複投入されない）
    if (!isBudgetExceeded(e)) throw e;
  }
}

/** Each sweep is durable. A page and its cursor commit together; every minute continues old sweeps. */
async function enqueueForCronInner(ctx: JobContext, cron: string): Promise<void> {
  const period = ctx.now.toISOString();
  if (cron === CRON_HOURLY || cron === CRON_DAILY) {
    const kind = cron === CRON_HOURLY ? "hourly" : "daily";
    const stamp = kind === "hourly" ? period.slice(0, 13) : period.slice(0, 10);
    await ctx.sys.run("INSERT OR IGNORE INTO cron_sweeps(id,kind,period) VALUES (?,?,?)", `${kind}:${stamp}`, kind, period);
  }
  const sweeps = await ctx.sys.all<{id:string;kind:string;period:string;cursor:string}>(
    "SELECT id,kind,period,cursor FROM cron_sweeps WHERE done=0 ORDER BY period,id LIMIT 2",
  );
  for (const sweep of sweeps) {
    const accounts = await ctx.sys.all<{id:string}>("SELECT id FROM accounts WHERE status='ok' AND id>? ORDER BY id LIMIT 200", sweep.cursor);
    const weekly = new Date(sweep.period).getUTCDay() === WEEKLY_UTC_DAY;
    const ap = autopilotRunning(ctx.env);
    const types: JobType[] = sweep.kind === "hourly" ? ["insights_recent", ...(ap ? ["ap_plan","ap_notify"] as JobType[] : [])] :
      ["full_sync","insights_daily","daily_views","clicks","followers", ...(ap ? ["ap_score"] as JobType[] : []), ...(weekly ? ["insights_old","demographics","token_refresh"] as JobType[] : [])];
    const end = accounts.at(-1)?.id ?? sweep.cursor;
    const statements: Array<{sql:string;params:unknown[]}> = types.map(type => ({
      sql: `INSERT OR IGNORE INTO jobs(id,type,account_id,state_json,status,priority,next_run_at,attempts,created_at,updated_at)
        SELECT ? || ':' || a.id,?,a.id,'{}','pending',?,?,0,?,? FROM accounts a
        WHERE a.status='ok' AND a.id>? AND a.id<=?
          ${ctx.env.WORKERS_PLAN === "free" && (type === "ap_plan" || type === "ap_notify") ? "AND EXISTS (SELECT 1 FROM autopilot ap WHERE ap.account_id=a.id AND ap.enabled=1)" : ""}
          AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.type=? AND j.account_id=a.id AND j.status IN ('pending','running'))`,
      params: [`${sweep.id}:${type}`, type, JOB_PRIORITY[type], period, period, period, sweep.cursor, end, type],
    }));
    if (accounts.length < 200) {
      const type: JobType = sweep.kind === "hourly" ? "daily_digest" : "cleanup";
      statements.push({sql: `INSERT OR IGNORE INTO jobs(id,type,state_json,status,priority,next_run_at,attempts,created_at,updated_at)
        SELECT ?,?,'{}','pending',?,?,0,?,? WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE type=? AND account_id IS NULL AND status IN ('pending','running'))`,
        params: [`${sweep.id}:${type}`,type,JOB_PRIORITY[type],period,period,period,type]});
    }
    statements.push({sql:"UPDATE cron_sweeps SET cursor=?, done=? WHERE id=? AND cursor=?", params:[end, accounts.length < 200 ? 1 : 0, sweep.id,sweep.cursor]});
    await ctx.sys.batch(statements);
  }
  if (cron === CRON_5MIN || cron === "* * * * *") await enqueuePendingPublishes(ctx);
  await ctx.sys.run("DELETE FROM cron_sweeps WHERE done=1 AND period<?", new Date(ctx.now.getTime()-7*86400_000).toISOString());
}

/** `publishJob` が拾う条件と同じ（`q` は queue）。最後の `?` に autopilotRunning を渡す */
const PUBLISHABLE = `AND (q.status='publishing' OR q.source<>'autopilot' OR (? AND EXISTS (
  SELECT 1 FROM autopilot ap WHERE ap.account_id=q.account_id AND ap.enabled=1)))`;

/** Atomic insertion avoids concurrent cron invocations creating duplicate active publish jobs. */
export async function enqueuePendingPublishes(ctx: JobContext): Promise<void> {
  const now = ctx.now.toISOString();
  // publishJob が実際に拾う行だけ（止めているオートパイロットの予約でジョブを積み続けて空回りしない）
  const ap = autopilotRunning(ctx.env) ? 1 : 0;
  // 先の予約用に待機している publish があると、下の INSERT は積まない。そのまま待つと
  // 期限の来た投稿が先の予約の時刻まで止まるので、前倒しする（2026-10-22 の不具合）
  await ctx.sys.run(`UPDATE jobs SET next_run_at=?, updated_at=? WHERE type='publish' AND status='pending' AND next_run_at>?
    AND EXISTS (SELECT 1 FROM queue q JOIN accounts a ON a.id=q.account_id WHERE q.account_id=jobs.account_id AND a.status='ok'
      AND q.status IN ('scheduled','publishing') AND q.scheduled_at<=? AND (q.next_step_at IS NULL OR q.next_step_at<=?)
      ${PUBLISHABLE})`,
    now, now, now, now, now, ap);
  await ctx.sys.run(`INSERT INTO jobs(id,type,account_id,state_json,status,priority,next_run_at,attempts,created_at,updated_at)
    SELECT lower(hex(randomblob(16))), 'publish', a.id, '{}','pending',1,?,0,?,? FROM accounts a
    WHERE a.status='ok' AND EXISTS (SELECT 1 FROM queue q WHERE q.account_id=a.id
      AND q.status IN ('scheduled','publishing') AND q.scheduled_at<=? AND (q.next_step_at IS NULL OR q.next_step_at<=?)
      ${PUBLISHABLE})
    AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.account_id=a.id AND j.type='publish' AND j.status IN ('pending','running'))
    ORDER BY a.id LIMIT 1000`, now,now,now,now,now, ap);
}

/**
 * 予約投稿は Queue に載せず、毎分の cron がその場で出す（`runDuePublishes`。DECISIONS 2026-12-10）。
 * Queue は1本ずつしか処理しないので、毎晩の分析の取り直し（約800本）の後ろに並ぶと朝の投稿が1時間遅れた。
 * プランに関係なく全員この方式。
 */
/** 1回の cron で続きを待つ長さ。次の cron（1分後）と重ならないよう少し手前で止める */
export const PUBLISH_WINDOW_MS = 55_000;

/** cron で同時に進めるアカウント数。1人の Threads が遅くても、ほかの人の投稿を待たせない */
export const PUBLISH_CONCURRENCY = 4;
/** cron で publish ジョブ1本に渡す時間予算。公開の応答を30秒まで待てるようにする（DECISIONS 2026-12-17） */
export const PUBLISH_JOB_BUDGET_MS = 45_000;

/** D1 は Worker の1回の起動で1000クエリまで（有料プラン）。cron 全体でこれを超えないようにする */
export const D1_QUERIES_PER_INVOCATION = 1000;
/** cron の publish ジョブ1本が使ってよい作業用クエリ数（超えたら続きは次の回。台帳の分は別に数える） */
export const PUBLISH_JOB_DB_QUERIES = 90;
/** ジョブ1本が台帳（jobs）に使う分の見込み */
const PUBLISH_JOB_SYS_QUERIES = 15;

/** この起動で使ったクエリ数を数える（止めはしない。止めるかどうかは係が取る前に見る） */
type Tally = { used: number };
function tallied(c: CountBudget, tally: Tally): CountBudget {
  return {
    use(n = 1) {
      tally.used += n;
      c.use(n);
    },
    get used() {
      return c.used;
    },
    get limit() {
      return c.limit;
    },
    get remaining() {
      return c.remaining;
    },
  };
}

/** cron の publish 用の文脈。ジョブ1本ごとに新しい時間予算を作り（全員で1つを分け合わない）、クエリは起動全体でも数える */
function publishContext(env: Env, now: Date, tally: Tally): JobContext {
  const base = budgetFromEnv(env);
  const own = createBudget({
    subrequests: base.subrequests.limit,
    dbQueries: Math.min(base.dbQueries.limit, PUBLISH_JOB_DB_QUERIES),
    timeMs: Math.max(base.timeMs.limit, PUBLISH_JOB_BUDGET_MS),
  });
  const budget: Budget = { subrequests: own.subrequests, timeMs: own.timeMs, dbQueries: tallied(own.dbQueries, tally) };
  const ledger = createBudget({ dbQueries: JOB_BOOKKEEPING_QUERIES, subrequests: 0, timeMs: Number.MAX_SAFE_INTEGER });
  const sys = createDb(env.DB, { ...ledger, dbQueries: tallied(ledger.dbQueries, tally) });
  return { env, db: createDb(env.DB, budget), sys, budget, now };
}

/**
 * 毎分の cron で、時刻の来た publish ジョブを実行する。Queue 側や次の cron と同時に走っても
 * `runJobs` の取り合い防止と `publish_started_at` で1回になる。
 *
 * cron は毎分0秒ちょうどには起きない（本番では毎分 50 秒台）。起きた時点で期限の来たものだけ
 * 出していたので、9:00 の予約が 9:00:53 や 9:01:0x に出ていた。この cron の 55 秒の間に
 * 期限が来る予約・ツリーの続きは、その時刻まで待って出す（DECISIONS 2026-12-10 / 2026-12-17）。
 * アカウントは `PUBLISH_CONCURRENCY` 人ずつ並べて進め、ジョブ1本ごとに新しい時間予算で回す。
 */
export async function runDuePublishes(
  env: Env,
  options: {
    start?: number;
    clock?: () => number;
    sleep?: (ms: number) => Promise<void>;
    concurrency?: number;
    /** この起動ですでに使ったクエリ数（cron の前半ぶん） */
    usedQueries?: number;
    queryLimit?: number;
  } = {},
): Promise<void> {
  const clock = options.clock ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = (options.start ?? clock()) + PUBLISH_WINDOW_MS;
  const concurrency = options.concurrency ?? PUBLISH_CONCURRENCY;
  const tally: Tally = { used: options.usedQueries ?? 0 };
  // 新しく取るのは、走っている係が全員上限まで使っても D1 の上限に収まるあいだだけ。
  // 取れなかった分は次の cron（1分後）が続きから出す
  const stopAt =
    (options.queryLimit ?? D1_QUERIES_PER_INVOCATION) - concurrency * (PUBLISH_JOB_DB_QUERIES + PUBLISH_JOB_SYS_QUERIES) - 20;
  const roomLeft = () => tally.used < stopAt;
  const sysBase = createBudget({ dbQueries: JOB_BOOKKEEPING_QUERIES, subrequests: 0, timeMs: Number.MAX_SAFE_INTEGER });
  const sys = createDb(env.DB, { ...sysBase, dbQueries: tallied(sysBase.dbQueries, tally) });
  // 4つの係がそれぞれ「積む → 1本取って進める → 無ければ次の時刻まで待つ」を回す。
  // 1人が30秒待っている間も、ほかの係が次の予約を時刻どおりに出せる
  const worker = async () => {
    for (let i = 0; i < MAX_JOBS_PER_RUN * 2 && clock() < deadline && roomLeft(); i++) {
      await enqueuePendingPublishes(publishContext(env, new Date(clock()), tally));
      const r = await runJobs(publishContext(env, new Date(clock()), tally), HANDLERS, undefined, ["publish"], 1);
      if (r.processed > 0) continue;
      const nowIso = new Date(clock()).toISOString();
      const untilIso = new Date(deadline).toISOString();
      const next = await sys.first<{ at: string | null }>(
        `SELECT MIN(at) AS at FROM (
           SELECT MIN(next_run_at) AS at FROM jobs WHERE type='publish' AND status='pending' AND next_run_at>?
           UNION ALL SELECT MIN(scheduled_at) FROM queue WHERE status='scheduled' AND scheduled_at>? AND scheduled_at<?
           UNION ALL SELECT MIN(next_step_at) FROM queue WHERE status='publishing' AND next_step_at>? AND next_step_at<?)`,
        nowIso, nowIso, untilIso, nowIso, untilIso,
      );
      if (!next?.at) return;
      // 期限ちょうどに起きると `<=now` の比較で取りこぼすので少し後に。時刻の過ぎたのに取れなかった
      // ジョブは、同じアカウントを走らせている係が終わったあとに拾う（ここでは待たない）
      const wait = Math.max(1000, Date.parse(next.at) - clock() + 300);
      if (clock() + wait >= deadline) return;
      await sleep(wait);
    }
  };
  await Promise.all(Array.from({ length: options.concurrency ?? PUBLISH_CONCURRENCY }, worker));
}

/**
 * Queue に送ったジョブを、この時間は送り直さない。Queue が混んでいると届くまで数時間かかる。
 * 5分だと届く前に何度も送り直して、同じジョブで Queue をさらに詰まらせていた（2026-12-10）
 */
export const DISPATCH_LEASE_MIN = 30;

/** DB is the durable outbox. A failed send becomes eligible again after its dispatch lease. */
export async function dispatchJobs(ctx: JobContext): Promise<void> {
  if (!ctx.env.JOB_QUEUE) return;
  const now = ctx.now.toISOString();

  await ctx.sys.run("UPDATE jobs SET status='pending' WHERE status='running' AND updated_at<?", new Date(ctx.now.getTime()-STALE_RUNNING_MIN*60_000).toISOString());
  // 10 batches of 98: below both D1's 100 bindings and Queues' 100 messages/batch.
  // One small batch per minute would cap throughput below the work created for 1,000 users.
  const batchSize = ctx.env.WORKERS_PLAN === "free" ? 2 : 98;
  for (let page = 0; page < (ctx.env.WORKERS_PLAN === "free" ? 1 : 10); page++) {
    ctx.budget.timeMs.check();
    const ids = await ctx.sys.all<{id:string}>(`SELECT id FROM jobs WHERE status='pending' AND next_run_at<=? AND type<>'publish'
      AND (dispatched_until IS NULL OR dispatched_until<=?) ORDER BY priority,next_run_at LIMIT ${batchSize}`, now, now);
    if (!ids.length) break;
    const lease = new Date(ctx.now.getTime()+DISPATCH_LEASE_MIN*60_000).toISOString();
    const claims = await ctx.sys.all<{id:string}>(`UPDATE jobs SET dispatched_until=? WHERE id IN (${ids.map(()=>"?").join(",")})
      AND status='pending' AND (dispatched_until IS NULL OR dispatched_until<=?) RETURNING id`, lease,...ids.map(x=>x.id),now);
    if (claims.length) await ctx.env.JOB_QUEUE.sendBatch(claims.map(({id})=>({body:{jobId:id}})));
    if (ids.length < batchSize) break;
  }
}

/* ── 実行 ──────────────────────────────────────────── */

type JobRow = {
  id: string;
  type: string;
  account_id: string | null;
  state_json: string;
  status: string;
  priority: number;
  next_run_at: string;
  attempts: number;
};

/** 失敗時の指数バックオフ（分）。SPEC §8.1 */
const BACKOFF_MIN = [1, 2, 4, 8];
export const MAX_JOB_ATTEMPTS = 5;
/** running のまま放置されたジョブを pending に戻すまで（SPEC §8.1） */
export const STALE_RUNNING_MIN = 10;
/**
 * 1回の runJobs で扱うジョブの本数の上限（暴走ガード）。
 * 台帳の予算（`JOB_BOOKKEEPING_QUERIES`）は1本あたり3クエリなので、
 * ここを増やすときは向こうも一緒に上げる。
 */
export const MAX_JOBS_PER_RUN = 40;

export type RunJobsResult = {
  processed: number;
  done: number;
  deferred: number;
  failed: number;
  /** 予算切れで打ち切ったか */
  exhausted: boolean;
};

function parseState(json: string): JobState {
  try {
    const v = JSON.parse(json) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as JobState) : {};
  } catch {
    return {};
  }
}

/**
 * 期限到来のジョブを優先度順に処理する（SPEC §8.1）。
 * `handlers` はテストで差し替えられるようにしてあるが、既定は `jobs/registry.ts`。
 */
export async function runJobs(
  ctx: JobContext,
  handlers: Partial<Record<string, JobHandler>> = HANDLERS,
  onlyJobId?: string,
  onlyTypes?: JobType[],
  maxJobs?: number,
): Promise<RunJobsResult> {
  const result: RunJobsResult = { processed: 0, done: 0, deferred: 0, failed: 0, exhausted: false };
  const nowIso = ctx.now.toISOString();

  // クラッシュ対策: running のまま10分以上経ったものを戻す
  try { await ctx.sys.run(
    "UPDATE jobs SET status='pending', updated_at=? WHERE status='running' AND updated_at < ?",
    nowIso,
    new Date(ctx.now.getTime() - STALE_RUNNING_MIN * 60_000).toISOString(),
  );

  } catch (e) { if (!isBudgetExceeded(e)) throw e; return { ...result, exhausted: true }; }

  const limit = onlyJobId || ctx.env.WORKERS_PLAN === "free" ? 1 : (maxJobs ?? MAX_JOBS_PER_RUN);
  for (let i = 0; i < limit; i++) {
    // 予算が尽きていたらここで止める（次の5分で続きから）
    try {
      ctx.budget.timeMs.check();
    } catch {
      result.exhausted = true;
      break;
    }

    // 台帳の読み書き自体が予算切れになることもある（ジョブの本数が多いとき）。
    // その場合も「打ち切って次回」に倒す — ここで throw すると、この呼び出しで
    // すでに終わらせたジョブの結果まで巻き添えで捨てることになる（M6 で実際に踏んだ）
    // 選ぶのと押さえるのを1文で行う（並べて回したとき、全員が同じ1本を取り合って空振りしないように）。
    // 同じアカウントの publish が走っている間は、そのアカウントの publish は取らない（DECISIONS 2026-12-17）
    let row: JobRow | null;
    try {
      row = await ctx.sys.first<JobRow>(
        `UPDATE jobs SET status='running', updated_at=? WHERE status='pending' AND id=(
           SELECT j.id FROM jobs j WHERE j.status='pending' AND j.next_run_at<=?
             ${onlyJobId ? "AND j.id=?" : ""}
             ${onlyTypes?.length ? `AND j.type IN (${onlyTypes.map(() => "?").join(",")})` : ""}
             AND NOT (j.type='publish' AND EXISTS (SELECT 1 FROM jobs r WHERE r.type='publish' AND r.account_id=j.account_id AND r.status='running'))
           ORDER BY j.priority ASC, j.next_run_at ASC LIMIT 1)
         RETURNING id, type, account_id, state_json, status, priority, next_run_at, attempts`,
        nowIso, nowIso, ...(onlyJobId ? [onlyJobId] : []), ...(onlyTypes ?? []),
      );
    } catch (e) {
      if (!isBudgetExceeded(e)) throw e;
      result.exhausted = true;
      break;
    }
    if (!row) break;

    const job: RunningJob = {
      id: row.id,
      type: row.type as JobType,
      accountId: row.account_id,
      attempts: row.attempts,
      state: parseState(row.state_json),
    };
    result.processed++;

    const handler = handlers[job.type];
    if (!handler) {
      // 未実装のジョブ（ap_* は M6）。落とさず done にして詰まらせない
      await finish(ctx, job, "done", "handler not implemented");
      result.done++;
      continue;
    }

    try {
      await handler(ctx, job);
      await finish(ctx, job, "done", null);
      result.done++;
    } catch (e) {
      if (isBudgetExceeded(e)) {
        // 続きは次回。state_json を保存して pending に戻す（attempts は増やさない）
        await defer(ctx, job);
        result.deferred++;
        result.exhausted = true;
        break;
      }
      if (isReauthError(e) && job.accountId) {
        await markNeedsReauth(ctx.sys, job.accountId, ctx.env);
        await finish(ctx, job, "failed", describeError(e));
        result.failed++;
        continue;
      }
      const attempts = job.attempts + 1;
      if (attempts >= MAX_JOB_ATTEMPTS) {
        await finish(ctx, job, "failed", describeError(e));
        result.failed++;
      } else {
        const delayMin = BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)]!;
        await ctx.sys.run(
          "UPDATE jobs SET status='pending', attempts=?, last_error=?, state_json=?, next_run_at=?, updated_at=? WHERE id=?",
          attempts,
          describeError(e),
          JSON.stringify(job.state),
          new Date(ctx.now.getTime() + delayMin * 60_000).toISOString(),
          nowIso,
          job.id,
        );
        result.failed++;
      }
    }
  }

  return result;
}

function describeError(e: unknown): string {
  if (e instanceof ThreadsApiError) {
    return redact(`#${e.code} ${e.message}`).slice(0, 500);
  }
  return redact(String(e instanceof Error ? e.message : e)).slice(0, 500);
}

async function finish(
  ctx: JobContext,
  job: RunningJob,
  status: "done" | "failed",
  error: string | null,
): Promise<void> {
  const nowIso = ctx.now.toISOString();
  await ctx.sys.run(
    "UPDATE jobs SET status=?, state_json=?, last_error=?, updated_at=? WHERE id=?",
    status,
    JSON.stringify(job.state),
    error,
    nowIso,
    job.id,
  );
}

/** 予算切れ。途中経過を保存して次回に回す（SPEC §8.1）。 */
async function defer(ctx: JobContext, job: RunningJob): Promise<void> {
  const nowIso = ctx.now.toISOString();
  await ctx.sys.run(
    "UPDATE jobs SET status='pending', state_json=?, next_run_at=?, updated_at=? WHERE id=?",
    JSON.stringify(job.state),
    nowIso,
    nowIso,
    job.id,
  );
}

/** Wake only this account's ingestion jobs. D1 remains the outbox if Queues is unavailable. */
export const SYNC_JOB_TYPES: JobType[] = ["full_sync", "followers", "daily_views", "insights_recent", "insights_daily", "insights_old", "clicks"];
export async function wakeAccountSync(ctx: JobContext, accountId: string): Promise<void> {
  if (!ctx.env.JOB_QUEUE) return;
  const now = ctx.now.toISOString();
  const lease = new Date(ctx.now.getTime() + 300_000).toISOString();
  const rows = await ctx.sys.all<{id:string}>(`UPDATE jobs SET dispatched_until=?
    WHERE account_id=? AND type IN (${SYNC_JOB_TYPES.map(()=>"?").join(",")})
    AND status='pending' AND next_run_at<=? AND (dispatched_until IS NULL OR dispatched_until<=?) RETURNING id`,
    lease, accountId, ...SYNC_JOB_TYPES, now, now);
  if (!rows.length) return;
  try { await ctx.env.JOB_QUEUE.sendBatch(rows.map(({id})=>({body:{jobId:id}}))); }
  catch { await ctx.sys.run("UPDATE jobs SET dispatched_until=NULL WHERE account_id=? AND dispatched_until=? AND status='pending'", accountId, lease); }
}
export async function enqueueAccountSync(ctx: JobContext, accountId: string): Promise<boolean> {
  let queued = false;
  // 最後が失敗のままの種類も積み直す。残すと GET /sync が「同期できませんでした」を出し続ける
  const failed = await ctx.sys.all<{type:JobType}>(`SELECT j.type FROM jobs j WHERE j.account_id=? AND j.status='failed'
    AND j.type IN (${SYNC_JOB_TYPES.map(()=>"?").join(",")})
    AND j.created_at=(SELECT MAX(created_at) FROM jobs WHERE account_id=j.account_id AND type=j.type)`, accountId, ...SYNC_JOB_TYPES);
  const types = new Set<JobType>(["full_sync", "followers", "daily_views", "clicks", ...failed.map((r) => r.type)]);
  for (const type of types) {
    if (await enqueueJob(ctx, type, {accountId})) queued = true;
  }
  await wakeAccountSync(ctx, accountId);
  return queued;
}
