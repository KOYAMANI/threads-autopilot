/**
 * `publish` ジョブ（SPEC §8.3）。キュー1件＝ステップ実行。
 *
 * `queue.status='scheduled' AND scheduled_at<=now AND (next_step_at IS NULL OR next_step_at<=now)`
 * を拾って `publishing` にし、1回の実行で進めるところまで進める。
 *
 * ステップの意味（`REPLY_TWO_STEP` は**毎回 env を読んで**解釈する。SPEC §8.3）:
 *
 *   step 0   本文を投稿（画像ありなら step 1 へ）
 *   step 1   画像の下ごしらえ（`advanceMedia`）→ FINISHED なら threads_publish
 *            1枚は IMAGE コンテナ、2枚以上はカルーセル（子を作る → 全部 FINISHED → 親を作る）
 *            画像つきのコメントも、同じ下ごしらえをコメントの step の中で行う
 *   step 2.. コメントを reply_to_id で投稿する
 *            1ステップ方式（既定）: i = step-2
 *            3ステップ方式:        i = floor((step-2)/3), phase = (step-2)%3
 *
 * 二重投稿の防止: Threads への publish が1回成功するたびに、**次に進む前に**
 * `result_ids_json` を保存する。途中で落ちても、再開時は保存済みの step から続く。
 */
import { buildTags, segmentMediaType, startOfTzDay, validatePost, type MediaItem, type PostTags } from "@tap/shared";
import { accountToken, loadAccount, type AccountRow } from "../lib/accounts";
import { apLog, loadAutopilot } from "../lib/autopilot";
import { sendEmail } from "../lib/email";
import { notifyTargets, pushToUser } from "../lib/notify";
import { buildUpsertChunks, type Db } from "../lib/db";
import { redact } from "../lib/redact";
import { BudgetExceeded, isBudgetExceeded } from "../lib/budget";
import { autopilotRunning } from "../lib/autopilot-pause";
import { enqueueJob, type JobContext, type RunningJob } from "../lib/jobs";
import {
  findDuplicate,
  parseJsonArray,
  publishSettings,
  QUEUE_SELECT,
  rowMedia,
  type QueueRow,
} from "../lib/queue";
import {
  createCarouselContainer,
  createCarouselItem,
  createImageContainer,
  createTextPost,
  getContainerStatus,
  isRateLimit,
  listReplies,
  listThreads,
  publishContainer,
  REQUEST_TIMEOUT_MS,
  ThreadsApiError,
  threadsReason,
  type CallOptions,
  type ReplyControl,
  type ThreadsMedia,
} from "../lib/threads";

/** コンテナを IN_PROGRESS で待てる回数（SPEC §8.3）。超えたら failed。 */
export const MAX_CONTAINER_POLLS = 10;
/** step 1（画像コンテナ）の再確認までの間隔（SPEC §8.3）。 */
export const CONTAINER_POLL_SEC = 30;
/** 3ステップ方式 phase 0 → 1 の間隔（SPEC §8.3）。 */
export const REPLY_CONTAINER_WAIT_SEC = 10;
/** 3ステップ方式 phase 1 の再確認間隔（SPEC §8.3）。 */
export const REPLY_POLL_SEC = 15;
/** レート制限で後ろに倒す幅（SPEC §8.3「レート制限は next_step_at を後ろにずらして再試行」）。 */
export const RATE_LIMIT_BACKOFF_SEC = 300;
/** 公開の応答を待つ上限。Threads が15秒を超えて返すことがあり、打ち切ると結果が分からなくなるので長めに待つ */
export const PUBLISH_TIMEOUT_MS = 30_000;
/** 公開の応答を待ったあとに残しておく時間（保存の書き込みぶん） */
export const PUBLISH_MARGIN_MS = 2_000;
/** 結果が分からない公開を、最初に Threads の一覧で確かめるまでの時間（最初の1分はこの間隔） */
export const UNCERTAIN_FIRST_CHECK_SEC = 15;
/** 1分を過ぎてからの確かめ直しの間隔 */
export const UNCERTAIN_RECHECK_SEC = 60;
/** この時間たっても確かめられなければ、送り直さずに「要確認」の失敗にして知らせる */
export const UNCERTAIN_GIVE_UP_MS = 5 * 60_000;
/** 1回のジョブ実行で進めるステップ数の上限（暴走ガード）。 */
export const MAX_STEPS_PER_RUN = 40;

/* ── ステップの解釈 ────────────────────────────────── */

export function twoStepMode(env: { REPLY_TWO_STEP?: string }): boolean {
  return env.REPLY_TWO_STEP === "1";
}

/** step（2以上）から、何番目のコメントの何フェーズかを出す。 */
export function commentStep(step: number, twoStep: boolean): { index: number; phase: 0 | 1 | 2 } {
  const k = Math.max(0, step - 2);
  if (!twoStep) return { index: k, phase: 0 };
  return { index: Math.floor(k / 3), phase: (k % 3) as 0 | 1 | 2 };
}

/* ── 行の更新（1回の UPDATE にまとめる） ─────────────── */

type QueuePatch = {
  status?: string;
  step?: number;
  nextStepAt?: string | null;
  containerId?: string | null;
  containerPolls?: number;
  /** カルーセルの子コンテナ（下ごしらえ中のセグメントのぶん） */
  mediaChildren?: string[] | null;
  resultIds?: string[];
  rootPublishedAt?: string;
  error?: string | null;
  errorRaw?: string | null;
  attempts?: number;
};

async function patchQueue(
  db: Db,
  ctx: JobContext,
  id: string,
  patch: QueuePatch,
): Promise<void> {
  const sets: string[] = [];
  const args: unknown[] = [];
  const put = (sql: string, value: unknown) => {
    sets.push(sql);
    args.push(value);
  };
  if (patch.status !== undefined) put("status=?", patch.status);
  if (patch.step !== undefined) put("step=?", patch.step);
  if (patch.nextStepAt !== undefined) put("next_step_at=?", patch.nextStepAt);
  if (patch.containerId !== undefined) put("container_id=?", patch.containerId);
  if (patch.containerPolls !== undefined) put("container_polls=?", patch.containerPolls);
  if (patch.mediaChildren !== undefined) {
    put("media_state_json=?", patch.mediaChildren ? JSON.stringify({ children: patch.mediaChildren }) : null);
  }
  if (patch.resultIds !== undefined) {
    put("result_ids_json=?", JSON.stringify(patch.resultIds));
    // 応答を保存できたので「送ったが結果が分からない」印を外す
    sets.push("publish_started_at=NULL");
  }
  if (patch.rootPublishedAt !== undefined) put("root_published_at=COALESCE(root_published_at,?)", patch.rootPublishedAt);
  if (patch.error !== undefined) put("error=?", patch.error);
  if (patch.errorRaw !== undefined) put("error_raw=?", patch.errorRaw);
  if (patch.attempts !== undefined) put("attempts=?", patch.attempts);
  put("updated_at=?", ctx.now.toISOString());
  await db.run(`UPDATE queue SET ${sets.join(", ")} WHERE id=?`, ...args, id);
}

/**
 * 失敗として畳む。日本語（`error`）と原文（`error_raw`）の両方を残す（SPEC §2.4 / §8.3）。
 * `extra` はコンテナ待ちの回数など、失敗と同時に確定させたい値を渡すため。
 */
async function failQueue(
  ctx: JobContext,
  row: QueueRow,
  message: string,
  raw: string | null,
  extra: Pick<QueuePatch, "containerPolls"> = {},
): Promise<void> {
  await patchQueue(ctx.db, ctx, row.id, {
    status: "failed",
    nextStepAt: null,
    error: message,
    errorRaw: raw,
    ...extra,
  });

  // 失敗はメールで知らせる（SPEC §10.5 `publish_failed`）。自動投稿なら ap_log にも残し、
  // 3連続で止める数（SPEC §9.6）を進める
  const account = await ctx.db.first<{ username: string }>(
    "SELECT username FROM accounts WHERE id=?",
    row.account_id,
  );
  if (row.source === "autopilot") {
    await ctx.db.run(
      `INSERT INTO autopilot (account_id, consecutive_failures, updated_at) VALUES (?,1,?)
         ON CONFLICT(account_id) DO UPDATE SET
           consecutive_failures = consecutive_failures + 1, updated_at = excluded.updated_at`,
      row.account_id,
      ctx.now.toISOString(),
    );
    await apLog(ctx.db, row.account_id, "error", `投稿に失敗しました: ${message}`, row.id, ctx.now);
    await stopIfTooManyFailures(ctx, row.account_id, account?.username ?? "", message);
  }
  const target = await notifyTargets(ctx.db, row.account_id);
  if (target) {
    await sendEmail(ctx.env, target.email, "publish_failed", {
      username: account?.username ?? "",
      reason: message,
      ...(raw ? { raw } : {}),
      appOrigin: ctx.env.APP_ORIGIN,
    });
    // 失敗は早く知りたいので Push も出す（M7。`push_enabled=1` の購読だけ）
    await pushToUser(ctx.env, ctx.db, target.userId, {
      title: `@${account?.username ?? ""} の投稿に失敗しました`,
      body: message.slice(0, 120),
      url: "/app/queue",
    });
  }
}

/** Threads 失敗3連続でオートパイロットを止める（SPEC §9.6）。 */
async function stopIfTooManyFailures(
  ctx: JobContext,
  accountId: string,
  username: string,
  reason: string,
): Promise<void> {
  const row = await ctx.db.first<{ consecutive_failures: number; enabled: number }>(
    "SELECT consecutive_failures, enabled FROM autopilot WHERE account_id=?",
    accountId,
  );
  if (!row || !row.enabled || row.consecutive_failures < 3) return;
  await ctx.db.run(
    "UPDATE autopilot SET enabled=0, updated_at=? WHERE account_id=?",
    ctx.now.toISOString(),
    accountId,
  );
  await apLog(
    ctx.db,
    accountId,
    "stopped",
    "3回続けて失敗したので、オートパイロットを止めました",
    null,
    ctx.now,
  );
  const target = await notifyTargets(ctx.db, accountId);
  if (target) {
    await sendEmail(ctx.env, target.email, "ap_stopped", {
      username,
      reason,
      appOrigin: ctx.env.APP_ORIGIN,
    });
  }
}

/* ── 直前チェック（SPEC §8.3） ─────────────────────── */

export type PreflightResult = { ok: true } | { ok: false; message: string };

/** その日の tz 00:00 を ISO で返す。 */
function startOfDayIso(nowMs: number, tz: string): string {
  return new Date(startOfTzDay(nowMs, tz)).toISOString();
}

/**
 * 1日の投稿上限・投稿間隔・重複（SPEC §8.3）。各root公開の直前に通す。
 * `validatePost()` は呼び出し側（`runStep`）で別に見る。
 */
export async function preflight(
  ctx: JobContext,
  account: AccountRow,
  row: QueueRow,
): Promise<PreflightResult> {
  const settings = publishSettings(account);
  const nowMs = ctx.now.getTime();

  // 1日の投稿上限
  const dayStart = startOfDayIso(nowMs, account.timezone);
  // Midnight + 36h lands on the next local date even across a DST change.
  const dayEnd = startOfDayIso(Date.parse(dayStart) + 36 * 3600_000, account.timezone);
  const today = await ctx.db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM queue WHERE account_id=? AND id<>? AND root_published_at>=? AND root_published_at<?",
    account.id,
    row.id,
    dayStart,
    dayEnd,
  );
  if ((today?.n ?? 0) >= settings.dailyPostLimit) {
    return {
      ok: false,
      message: `1日の投稿上限（${settings.dailyPostLimit}件）に達しています`,
    };
  }

  if (row.source === "autopilot") {
    const ap = await loadAutopilot(ctx.db, account.id);
    const autoToday = await ctx.db.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM queue WHERE account_id=? AND id<>? AND source='autopilot' AND root_published_at>=? AND root_published_at<?",
      account.id, row.id, dayStart, dayEnd,
    );
    const limit = Math.min(3, Math.max(1, ap.daily_limit));
    if ((autoToday?.n ?? 0) >= limit) return { ok: false, message: `オートパイロットの1日上限（${limit}件）に達しています` };
  }

  // 投稿間隔（minGapMin）では止めない。予約した時刻どおりに出す（DECISIONS 2026-10-22）

  // 重複（3-gram Jaccard >= 0.8）。source='recycle' は判定対象から外す
  if (row.source !== "recycle") {
    const dup = await findDuplicate(ctx.db, account.id, row.body, {
      nowMs,
      excludeQueueId: row.id,
    });
    if (dup) return { ok: false, message: "直近30日に似た内容の投稿があります" };
  }

  return { ok: true };
}

/* ── done 時の posts 挿入（SPEC §8.3） ───────────────── */

const PUBLISHED_COLUMNS = [
  "account_id",
  "id",
  "root_id",
  "is_reply",
  "text",
  "permalink",
  "media_type",
  "media_url",
  "link_attachment_url",
  "posted_at",
  "tags_json",
  "source",
  "queue_id",
  "deleted",
];

/**
 * `done` にして `posts` へ root と comments を入れる（SPEC §8.3）。
 * `queue.tags_json` は root の `tags_json` にコピーする。空のときだけ §9.1 の
 * タグを組み立てて入れる（`full_sync` が同じ規則で埋めるので、値は一致する）。
 */
export async function finishQueue(
  ctx: JobContext,
  account: AccountRow,
  row: QueueRow,
  resultIds: string[],
): Promise<void> {
  const nowIso = ctx.now.toISOString();
  const comments = parseJsonArray(row.comments_json);
  const media = rowMedia(row);
  const rootId = resultIds[0];

  if (rootId) {
    let tags: string = row.tags_json;
    if (!tags || tags === "{}") {
      const built: PostTags = buildTags(row.body, ctx.now, account.timezone);
      tags = JSON.stringify(built);
    }
    const source = row.source === "manual" ? "manual" : row.source;
    const rows: unknown[][] = resultIds.map((id, i) => [
      account.id,
      id,
      rootId,
      i === 0 ? 0 : 1,
      i === 0 ? row.body : (comments[i - 1] ?? ""),
      null, // permalink は応答に無い。次の full_sync で入る
      segmentMediaType(media[i]),
      media[i]?.[0]?.url ?? null,
      null,
      i === 0 ? (row.root_published_at ?? nowIso) : nowIso,
      i === 0 ? tags : "{}",
      source,
      row.id,
      0,
    ]);
    await ctx.db.batch(
      buildUpsertChunks("posts", PUBLISHED_COLUMNS, rows, ["account_id", "id"], [
        "root_id",
        "is_reply",
        "text",
        "media_type",
        "media_url",
        "posted_at",
        "source",
        "queue_id",
        "deleted",
        {
          column: "tags_json",
          expr: "CASE WHEN posts.tags_json='{}' THEN excluded.tags_json ELSE posts.tags_json END",
        },
      ]),
    );
  }

  await patchQueue(ctx.db, ctx, row.id, {
    status: "done",
    nextStepAt: null,
    containerId: null,
    containerPolls: 0,
    mediaChildren: null,
    resultIds,
    error: null,
    errorRaw: null,
  });
}

/* ── 画像の下ごしらえ ─────────────────────────────── */

function mediaChildren(row: QueueRow): string[] {
  try {
    const v = JSON.parse(row.media_state_json ?? "null") as { children?: unknown } | null;
    return Array.isArray(v?.children) ? v.children.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * 画像つきセグメントを1段進める（DECISIONS 2026-10-30）。
 * - 1枚: IMAGE コンテナを作る → FINISHED を待つ
 * - 2枚以上: 子（`is_carousel_item`）を全部作る → 全部 FINISHED → CAROUSEL を作る → FINISHED を待つ
 * `ready` のとき `row.container_id` が公開できるコンテナ。`wait` は行を更新済みで、続きは `next_step_at`。
 */
async function advanceMedia(
  ctx: JobContext,
  row: QueueRow,
  token: string,
  call: CallOptions,
  seg: { text: string; media: MediaItem[]; replyToId?: string; replyControl?: ReplyControl; label: string },
): Promise<"ready" | "wait" | "failed"> {
  const later = (sec: number) => new Date(ctx.now.getTime() + sec * 1000).toISOString();
  const create = { replyToId: seg.replyToId ?? null, replyControl: seg.replyControl ?? null };

  // 状態確認の回数を数え、上限で失敗にする。ERROR/EXPIRED はその場で失敗
  const waitOrFail = async (status: string | undefined, raw: string | null | undefined, id: string): Promise<"wait" | "failed"> => {
    if (status === "ERROR" || status === "EXPIRED") {
      await failQueue(ctx, row, `${seg.label}の画像を Threads が読み込めませんでした`, redact(raw ?? String(status)));
      return "failed";
    }
    const polls = row.container_polls + 1;
    if (polls >= MAX_CONTAINER_POLLS) {
      await failQueue(
        ctx,
        row,
        "画像の下ごしらえが終わりませんでした。時間をおいてもう一度お試しください",
        `container ${id} still IN_PROGRESS after ${polls} polls`,
        { containerPolls: polls },
      );
      return "failed";
    }
    await patchQueue(ctx.db, ctx, row.id, { containerPolls: polls, nextStepAt: later(CONTAINER_POLL_SEC) });
    return "wait";
  };

  if (row.container_id) {
    const status = await getContainerStatus(token, row.container_id, call);
    if (status.status === "FINISHED") return "ready";
    return waitOrFail(status.status, status.error_message, row.container_id);
  }

  if (seg.media.length === 1) {
    const container = await createImageContainer(
      token,
      seg.media[0]!.url,
      seg.text,
      { ...create, altText: seg.media[0]!.alt ?? null },
      call,
    );
    await patchQueue(ctx.db, ctx, row.id, { containerId: container.id, containerPolls: 0, nextStepAt: later(CONTAINER_POLL_SEC) });
    return "wait";
  }

  const children = mediaChildren(row);
  if (children.length !== seg.media.length) {
    const ids: string[] = [];
    for (const m of seg.media) ids.push((await createCarouselItem(token, m.url, m.alt ?? null, call)).id);
    await patchQueue(ctx.db, ctx, row.id, { mediaChildren: ids, containerPolls: 0, nextStepAt: later(CONTAINER_POLL_SEC) });
    return "wait";
  }
  for (const id of children) {
    const status = await getContainerStatus(token, id, call);
    if (status.status !== "FINISHED") return waitOrFail(status.status, status.error_message, id);
  }
  const carousel = await createCarouselContainer(token, children, seg.text, create, call);
  await patchQueue(ctx.db, ctx, row.id, { containerId: carousel.id, containerPolls: 0, nextStepAt: later(CONTAINER_POLL_SEC) });
  return "wait";
}

/* ── 取り消せない公開（DECISIONS 2026-12-17） ─────────── */

/**
 * Threads がはっきり「受け付けなかった」と答えたか。
 * 1/2（unknown / service）、HTTP 5xx（502 の HTML など、`code` に HTTP の番号が入る）、
 * 成功の応答が読めなかったとき（2xx）は、公開できている可能性がある。
 */
function definitelyRejected(e: unknown): boolean {
  if (!(e instanceof ThreadsApiError)) return false;
  if ((e.httpStatus ?? 0) >= 500) return false;
  const code = e.code;
  if (code === 0 || code === 1 || code === 2) return false;
  if (code >= 200 && code < 300) return false;
  if (code >= 500 && code < 600) return false;
  return true;
}

/**
 * Threads への公開（本文・コメント）を1回だけ送る。
 * - 送る前に `publish_started_at` を付け、応答を `result_ids_json` に保存したときに外す
 *   （付けるときは step と保存済み ID も条件にする。古い状態を読んだ別の実行は送れない）
 * - 応答を最後まで待てるだけの時間予算が無ければ、送らずに予算切れ（次の回）にする
 * - Threads がはっきり断ったら印を外して、いつもどおり失敗・後ろ倒しにする
 * - 時間切れ・通信断・500 系など、結果が分からないときは印を残し、少し後に `settleUncertainPublish`
 *   で一覧を確かめる。送り直しはしない
 * 戻り値 null は「送らなかった／結果待ち」。呼び出し側はこの行をここで止める。
 */
async function publishOnce<T extends { id: string }>(
  ctx: JobContext,
  row: QueueRow,
  clock: () => Date,
  call: CallOptions,
  send: (call: CallOptions) => Promise<T>,
): Promise<T | null> {
  const { limit, elapsed } = ctx.budget.timeMs;
  // 待つ長さは予算に合わせる（cron は 45 秒予算で 30 秒、Queue 経由の 20 秒予算なら 15 秒）
  const timeoutMs = Math.min(PUBLISH_TIMEOUT_MS, Math.max(REQUEST_TIMEOUT_MS, limit - PUBLISH_MARGIN_MS - 3_000));
  if (limit - elapsed < timeoutMs + PUBLISH_MARGIN_MS) throw new BudgetExceeded("timeMs", elapsed, limit);
  // 応答を保存するまでの書き込みが予算切れで止まらないよう、クエリにも余裕を残して送る
  if (ctx.budget.dbQueries.remaining < 15) {
    throw new BudgetExceeded("dbQueries", ctx.budget.dbQueries.used, ctx.budget.dbQueries.limit);
  }
  if (ctx.budget.subrequests.remaining < 1) {
    throw new BudgetExceeded("subrequests", ctx.budget.subrequests.used, ctx.budget.subrequests.limit);
  }
  const mark = await ctx.db.run(
    `UPDATE queue SET publish_started_at=? WHERE id=? AND status='publishing' AND step=? AND result_ids_json=?
       AND publish_started_at IS NULL`,
    clock().toISOString(),
    row.id,
    row.step,
    row.result_ids_json,
  );
  if (!mark.changes) return null;
  try {
    const res = await send({ ...call, timeoutMs });
    // 成功の応答なのに ID が無い。公開できたかは分からない（保存して先へ進むと、次の返信の親が壊れる）
    if (typeof res?.id !== "string" || res.id === "") throw new Error("Threads returned no post id");
    return res;
  } catch (e) {
    if (definitelyRejected(e)) {
      await ctx.db.run("UPDATE queue SET publish_started_at=NULL WHERE id=?", row.id);
      throw e;
    }
    await patchQueue(ctx.db, ctx, row.id, {
      nextStepAt: new Date(clock().getTime() + UNCERTAIN_FIRST_CHECK_SEC * 1000).toISOString(),
      error: "Threads の応答が届かなかったので、投稿できたか確かめています",
      errorRaw: redact(e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 500),
    });
    return null;
  }
}

const normText = (t: string | undefined | null) => (t ?? "").normalize("NFC").replace(/\r\n?/g, "\n").trim();
const threadsTime = (t: string | undefined) => Date.parse((t ?? "").replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));

/**
 * 前回、公開を送ったまま結果が分からなかった行（`publish_started_at` あり）。
 * Threads の自分の投稿一覧で、同じ本文・（返信なら）同じ親・送った時刻の直後の投稿を探し、
 * 見つかればその ID で続きへ進む。見つからないうちは送り直さずに確かめ直し、
 * `UNCERTAIN_GIVE_UP_MS` たっても確かめられなければ「要確認」の失敗にして知らせる。
 * 自動では送り直さない（送り直すのは、利用者が Threads を見て「もう一度」を押したときだけ）。
 */
async function settleUncertainPublish(
  ctx: JobContext,
  account: AccountRow,
  row: QueueRow,
  token: string,
  call: CallOptions,
  clock: () => Date,
): Promise<StepOutcome> {
  const startedAt = row.publish_started_at!;
  const startedMs = Date.parse(startedAt);
  const comments = parseJsonArray(row.comments_json);
  const resultIds = parseJsonArray(row.result_ids_json);
  const isRoot = resultIds.length === 0;
  const index = resultIds.length - 1; // コメントのとき、何番目のコメントか
  const text = normText(isRoot ? row.body : comments[index]);
  const parent = resultIds[resultIds.length - 1];

  let found: ThreadsMedia | undefined;
  // 画像だけの投稿は本文で見分けられないので、自動では決めない（要確認にする）
  if (text) {
    try {
      const page = isRoot ? await listThreads(token, { limit: 25 }, call) : await listReplies(token, { limit: 25 }, call);
      const candidates = (page.data ?? []).filter((m: ThreadsMedia) => {
        if (typeof m.id !== "string" || m.id === "" || resultIds.includes(m.id)) return false;
        if (normText(m.text) !== text) return false;
        if (Boolean(m.is_reply) !== !isRoot) return false;
        if (!isRoot && m.replied_to?.id !== parent) return false;
        const at = threadsTime(m.timestamp);
        // 送った直後に出たものだけ（Threads の時刻は秒単位なので少し前から）
        return !Number.isNaN(at) && at >= startedMs - 5_000 && at <= startedMs + PUBLISH_TIMEOUT_MS + 60_000;
      });
      // ほかの予約にもう結び付いている投稿は除く（完了した予約は posts、途中の予約は result_ids_json）
      const marks = candidates.map(() => "?").join(",");
      const taken = candidates.length
        ? await ctx.db.all<{ id: string }>(
            `SELECT id FROM posts WHERE account_id=? AND queue_id IS NOT NULL AND queue_id<>? AND id IN (${marks})
             UNION SELECT je.value AS id FROM queue q, json_each(q.result_ids_json) je
               WHERE q.account_id=? AND q.id<>? AND je.value IN (${marks})`,
            account.id,
            row.id,
            ...candidates.map((m) => m.id),
            account.id,
            row.id,
            ...candidates.map((m) => m.id),
          )
        : [];
      const takenIds = new Set(taken.map((t) => t.id));
      const left = candidates.filter((m) => !takenIds.has(m.id));
      // ひとつに決まるときだけ採る。2つ以上あれば自動では決めない（要確認へ）
      if (left.length === 1) found = left[0];
    } catch (e) {
      if (isBudgetExceeded(e)) throw e;
      // 一覧が読めなかった（Threads のエラー・通信断・時間切れ）。少し後にもう一度確かめる
    }
  }

  if (!found) {
    const waited = clock().getTime() - startedMs;
    if (waited < UNCERTAIN_GIVE_UP_MS) {
      const sec = waited < 60_000 ? UNCERTAIN_FIRST_CHECK_SEC : UNCERTAIN_RECHECK_SEC;
      await patchQueue(ctx.db, ctx, row.id, { nextStepAt: new Date(clock().getTime() + sec * 1000).toISOString() });
      return "stop";
    }
    // 印は残す（このまま自動で送り直さない）。利用者が「もう一度」を押したときに外れる
    await failQueue(
      ctx,
      row,
      `${isRoot ? "1投稿目" : `コメント${index + 1}`}が投稿できたか確かめられませんでした。Threads で確かめて、出ていなければ「もう一度投稿」を押してください`,
      null,
    );
    return "continue";
  }

  const ids = [...resultIds, found.id];
  const cleared = { containerId: null, containerPolls: 0, mediaChildren: null } as const;
  const hasNext = isRoot ? comments.length > 0 : index + 1 < comments.length;
  const rootPublishedAt = isRoot ? startedAt : undefined;
  const finished = { ...row, result_ids_json: JSON.stringify(ids), publish_started_at: null, ...(rootPublishedAt ? { root_published_at: rootPublishedAt } : {}) };
  if (hasNext) {
    const twoStep = twoStepMode(ctx.env);
    // 次のコメントは、見つけた投稿の時刻から間隔をあける（過ぎていればすぐ）
    const postedMs = threadsTime(found.timestamp);
    const nextMs = Math.max(clock().getTime(), postedMs + publishSettings(account).commentDelaySec * 1000);
    await patchQueue(ctx.db, ctx, row.id, {
      resultIds: ids,
      ...(rootPublishedAt ? { rootPublishedAt } : {}),
      ...cleared,
      error: null,
      errorRaw: null,
      step: isRoot ? 2 : 2 + (index + 1) * (twoStep ? 3 : 1),
      nextStepAt: new Date(nextMs).toISOString(),
    });
    return "continue";
  }
  await patchQueue(ctx.db, ctx, row.id, { resultIds: ids, ...(rootPublishedAt ? { rootPublishedAt } : {}), ...cleared, error: null, errorRaw: null });
  await finishQueue(ctx, account, finished, ids);
  return "continue";
}

/* ── 1ステップ進める ───────────────────────────────── */

type StepOutcome = "continue" | "stop";

async function runStep(
  ctx: JobContext,
  account: AccountRow,
  claimed: QueueRow,
  token: string,
  call: CallOptions,
  clock: () => Date,
): Promise<StepOutcome> {
  let row = claimed;
  const nowMs = ctx.now.getTime();
  const comments = parseJsonArray(row.comments_json);
  const media = rowMedia(row);
  const resultIds = parseJsonArray(row.result_ids_json);
  const settings = publishSettings(account);
  const delayMs = settings.commentDelaySec * 1000;
  // 次のコメントは「実際に出た時刻」から間隔をあける（実行の開始からではない）
  const afterDelay = () => new Date(clock().getTime() + delayMs).toISOString();
  const replyControl = (row.reply_control as ReplyControl) || "everyone";
  const twoStep = twoStepMode(ctx.env);
  const later = (sec: number) => new Date(nowMs + sec * 1000).toISOString();

  // 前回の公開の結果が分からない。送り直さず、Threads で確かめる
  if (row.publish_started_at) return settleUncertainPublish(ctx, account, row, token, call, clock);

  // 保存済みの公開 ID がいちばん確か。step がずれていたら（ID を保存した直後に落ちたなど）
  // ID の数に合わせて直す。最後の ID まで保存済みなら完了にする（同じ返信を2回出さない）
  if (resultIds.length > 0) {
    const doneComments = resultIds.length - 1;
    if (doneComments >= comments.length) {
      await finishQueue(ctx, account, row, resultIds);
      return "continue";
    }
    const current = row.step <= 1 ? -1 : commentStep(row.step, twoStep).index;
    if (current !== doneComments) {
      await patchQueue(ctx.db, ctx, row.id, {
        step: 2 + doneComments * (twoStep ? 3 : 1),
        containerId: null,
        containerPolls: 0,
        mediaChildren: null,
        nextStepAt: ctx.now.toISOString(),
      });
      return "continue";
    }
  }
  if (row.root_published_at && resultIds.length === 0) {
    await failQueue(ctx, row, "公開済みの投稿IDを確認できないため、再投稿を停止しました", null);
    return "continue";
  }

  /* step 0: 本文 */
  if (row.step === 0) {
    // 手で書いた投稿（`manual`）は本文にリンクを置いてよい。見るのは空・500文字・
    // リンク5本・NGワードだけ。オートパイロット経由（`autopilot`）は設定の
    // `link_placement` と `ng_words` を効かせる（SPEC §9.6）
    const ap = row.source === "autopilot" ? await loadAutopilot(ctx.db, account.id) : null;
    const check = validatePost(row.body, {
      comments,
      media,
      linkPlacement: ap ? (ap.link_placement as "comment" | "body" | "none") : "body",
      ...(ap ? { ngWords: ap.ng_words } : {}),
    });
    if (!check.ok) {
      await failQueue(ctx, row, check.issues[0]!.message, null);
      return "continue";
    }

    const pre = await preflight({ ...ctx, now: clock() }, account, row);
    if (!pre.ok) {
      await failQueue(ctx, row, pre.message, null);
      return "continue";
    }

    if ((media[0]?.length ?? 0) > 0) {
      // 下ごしらえは step 1 が受け持つ。同じ実行の中でそのまま続ける
      await patchQueue(ctx.db, ctx, row.id, { step: 1, containerId: null, containerPolls: 0, mediaChildren: null });
      row = { ...row, step: 1, container_id: null, container_polls: 0, media_state_json: null };
    } else {
      const created = await publishOnce(ctx, row, clock, call, (c) =>
        createTextPost(token, row.body, { autoPublish: true, replyControl }, c),
      );
      if (!created) return "stop";
      // 成功した result_ids は「次へ進む前に」保存する（二重投稿防止。SPEC §8.3）
      const ids = [created.id];
      const rootPublishedAt = clock().toISOString();
      if (comments.length > 0) {
        await patchQueue(ctx.db, ctx, row.id, {
          resultIds: ids,
          rootPublishedAt,
          step: 2,
          nextStepAt: afterDelay(),
        });
        return "stop";
      }
      await patchQueue(ctx.db, ctx, row.id, { resultIds: ids, rootPublishedAt });
      await finishQueue(ctx, account, { ...row, result_ids_json: JSON.stringify(ids), root_published_at: rootPublishedAt }, ids);
      return "continue";
    }
  }

  /* step 1: 画像の下ごしらえ → 公開 */
  if (row.step === 1) {
    if (!row.container_id && (media[0]?.length ?? 0) === 0) {
      await failQueue(ctx, row, "画像の下ごしらえが見つかりませんでした", null);
      return "continue";
    }
    const prepared = await advanceMedia(ctx, row, token, call, {
      text: row.body,
      media: media[0] ?? [],
      replyControl,
      label: "1投稿目",
    });
    if (prepared === "failed") return "continue";
    if (prepared === "wait") return "stop";
    // Containers can resume hours/days after creation; recheck the current
    // publication day and gap immediately before the irreversible root publish.
    const pre = await preflight({ ...ctx, now: clock() }, account, row);
    if (!pre.ok) {
      await failQueue(ctx, row, pre.message, null);
      return "continue";
    }
    const published = await publishOnce(ctx, row, clock, call, (c) => publishContainer(token, row.container_id!, c));
    if (!published) return "stop";
    const ids = [...resultIds, published.id];
    const rootPublishedAt = clock().toISOString();
    if (comments.length > 0) {
      await patchQueue(ctx.db, ctx, row.id, {
        resultIds: ids,
        rootPublishedAt,
        containerId: null,
        containerPolls: 0,
        mediaChildren: null,
        step: 2,
        nextStepAt: afterDelay(),
      });
      return "stop";
    }
    await patchQueue(ctx.db, ctx, row.id, {
      resultIds: ids,
      rootPublishedAt,
      containerId: null,
      containerPolls: 0,
      mediaChildren: null,
    });
    await finishQueue(ctx, account, { ...row, result_ids_json: JSON.stringify(ids), root_published_at: rootPublishedAt }, ids);
    return "continue";
  }

  /* step 2..: コメント */
  const { index, phase } = commentStep(row.step, twoStep);
  const text = comments[index];
  if (text === undefined) {
    // コメントを削って編集したときなど。そこまでで完了とみなす
    await finishQueue(ctx, account, row, resultIds);
    return "continue";
  }
  const parent = resultIds[resultIds.length - 1];
  if (!parent) {
    await failQueue(ctx, row, "1投稿目が見つかりませんでした", null);
    return "continue";
  }

  const hasNext = index + 1 < comments.length;
  const segMedia = media[index + 1] ?? [];

  if (segMedia.length > 0) {
    // 画像つきのコメントは、1ステップ方式でも3ステップ方式でもコンテナで出す
    const prepared = await advanceMedia(ctx, row, token, call, {
      text,
      media: segMedia,
      replyToId: parent,
      label: `コメント${index + 1}`,
    });
    if (prepared === "failed") return "continue";
    if (prepared === "wait") return "stop";
    const published = await publishOnce(ctx, row, clock, call, (c) => publishContainer(token, row.container_id!, c));
    if (!published) return "stop";
    const ids = [...resultIds, published.id];
    const cleared = { containerId: null, containerPolls: 0, mediaChildren: null } as const;
    if (hasNext) {
      await patchQueue(ctx.db, ctx, row.id, {
        resultIds: ids,
        ...cleared,
        step: 2 + (index + 1) * (twoStep ? 3 : 1),
        nextStepAt: afterDelay(),
      });
      return "stop";
    }
    await patchQueue(ctx.db, ctx, row.id, { resultIds: ids, ...cleared });
    await finishQueue(ctx, account, { ...row, result_ids_json: JSON.stringify(ids) }, ids);
    return "continue";
  }

  if (!twoStep) {
    const created = await publishOnce(ctx, row, clock, call, (c) =>
      createTextPost(token, text, { autoPublish: true, replyToId: parent }, c),
    );
    if (!created) return "stop";
    const ids = [...resultIds, created.id];
    if (hasNext) {
      await patchQueue(ctx.db, ctx, row.id, {
        resultIds: ids,
        step: row.step + 1,
        nextStepAt: afterDelay(),
      });
      return "stop";
    }
    await patchQueue(ctx.db, ctx, row.id, { resultIds: ids });
    await finishQueue(ctx, account, { ...row, result_ids_json: JSON.stringify(ids) }, ids);
    return "continue";
  }

  /* 3ステップ方式 */
  if (phase === 0) {
    const container = await createTextPost(
      token,
      text,
      { autoPublish: false, replyToId: parent },
      call,
    );
    await patchQueue(ctx.db, ctx, row.id, {
      containerId: container.id,
      containerPolls: 0,
      step: row.step + 1,
      nextStepAt: later(REPLY_CONTAINER_WAIT_SEC),
    });
    return "stop";
  }

  if (phase === 1) {
    if (!row.container_id) {
      await failQueue(ctx, row, "コメントの下ごしらえが見つかりませんでした", null);
      return "continue";
    }
    const status = await getContainerStatus(token, row.container_id, call);
    if (status.status === "FINISHED") {
      await patchQueue(ctx.db, ctx, row.id, {
        step: row.step + 1,
        nextStepAt: ctx.now.toISOString(),
      });
      return "continue";
    }
    if (status.status === "ERROR" || status.status === "EXPIRED") {
      await failQueue(
        ctx,
        row,
        "コメントの下ごしらえに失敗しました",
        redact(status.error_message ?? String(status.status)),
      );
      return "continue";
    }
    const polls = row.container_polls + 1;
    if (polls >= MAX_CONTAINER_POLLS) {
      await failQueue(
        ctx,
        row,
        "コメントの下ごしらえが終わりませんでした。時間をおいてもう一度お試しください",
        `container ${row.container_id} still IN_PROGRESS after ${polls} polls`,
        { containerPolls: polls },
      );
      return "continue";
    }
    await patchQueue(ctx.db, ctx, row.id, {
      containerPolls: polls,
      nextStepAt: later(REPLY_POLL_SEC),
    });
    return "stop";
  }

  // phase 2
  if (!row.container_id) {
    await failQueue(ctx, row, "コメントの下ごしらえが見つかりませんでした", null);
    return "continue";
  }
  const containerId = row.container_id;
  const published = await publishOnce(ctx, row, clock, call, (c) => publishContainer(token, containerId, c));
  if (!published) return "stop";
  const ids = [...resultIds, published.id];
  if (hasNext) {
    await patchQueue(ctx.db, ctx, row.id, {
      resultIds: ids,
      containerId: null,
      containerPolls: 0,
      step: row.step + 1,
      nextStepAt: afterDelay(),
    });
    return "stop";
  }
  await patchQueue(ctx.db, ctx, row.id, {
    resultIds: ids,
    containerId: null,
    containerPolls: 0,
  });
  await finishQueue(ctx, account, { ...row, result_ids_json: JSON.stringify(ids) }, ids);
  return "continue";
}

/* ── ジョブ本体 ────────────────────────────────────── */

/** publish ジョブを積む。既に pending があれば、より早い時刻へ前倒しする。 */
export async function enqueuePublish(
  ctx: JobContext,
  accountId: string,
  at: Date,
): Promise<void> {
  // 待機中の publish があれば前倒しし、無ければ積む。15分以内なら Queue でその場で起こす
  // （「今すぐ投稿」を毎分の cron 待ちにしない。2026-10-22）
  await scheduleContinuation(ctx, accountId, at, "");
}

/** ライセンスが `revoked` なら自動投稿を止める（SPEC §5.4）。 */
async function licenseRevoked(ctx: JobContext, account: AccountRow): Promise<boolean> {
  const row = await ctx.db.first<{ status: string }>(
    "SELECT l.status AS status FROM licenses l JOIN users u ON u.license_id=l.id WHERE u.id=?",
    account.user_id,
  );
  return row?.status === "revoked";
}

export async function publishJob(ctx: JobContext, job: RunningJob): Promise<void> {
  const startedAt = Date.now();
  // Follow elapsed API/I/O time while preserving the injected logical clock in tests.
  const clock = () => new Date(ctx.now.getTime() + Math.max(0, Date.now() - startedAt));
  if (!job.accountId) return;
  // 同じアカウントの publish は常に1本だけ走らせる（2本が並走すると `publishing` の行を両方が拾って
  // コメントを二重投稿しうる）。続きの予約（`scheduleContinuation`）が前の実行と重なったら、
  // こちらは何もしない。続きは `next_step_at` を過ぎた時点で毎分の cron が積み直す
  const running = await ctx.sys.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM jobs WHERE type='publish' AND account_id=? AND status='running' AND id<>?",
    job.accountId,
    job.id,
  );
  if ((running?.n ?? 0) > 0) return;
  const account = await loadAccount(ctx.db, job.accountId);
  if (!account) return;

  if (await licenseRevoked(ctx, account)) {
    await ctx.db.run("UPDATE autopilot SET enabled=0, updated_at=? WHERE account_id=?", ctx.now.toISOString(), account.id);
    await ctx.db.run(
      "INSERT INTO ap_log (id, account_id, at, kind, message, ref_id) VALUES (?,?,?,?,?,NULL)",
      crypto.randomUUID(),
      account.id,
      ctx.now.toISOString(),
      "license",
      "ライセンスが無効化されているため、自動投稿を停止しました",
    );
    return;
  }
  if (account.status !== "ok") return;

  const token = await accountToken(ctx.env, account);
  const call: CallOptions = { budget: ctx.budget, env: ctx.env, now: ctx.now.getTime() };
  const nowIso = ctx.now.toISOString();

  for (let i = 0; i < (ctx.env.WORKERS_PLAN === "free" ? 1 : MAX_STEPS_PER_RUN); i++) {
    ctx.budget.timeMs.check();

    const row = await ctx.db.first<QueueRow>(
      `SELECT ${QUEUE_SELECT} FROM queue
         WHERE account_id=? AND status IN ('scheduled','publishing')
           AND (status='publishing' OR source<>'autopilot' OR (? AND EXISTS (
             SELECT 1 FROM autopilot ap WHERE ap.account_id=queue.account_id AND ap.enabled=1)))
           AND scheduled_at<=? AND (next_step_at IS NULL OR next_step_at<=?)
         ORDER BY scheduled_at ASC LIMIT 1`,
      account.id,
      autopilotRunning(ctx.env) ? 1 : 0,
      nowIso,
      nowIso,
    );
    if (!row) break;

    if (row.status === "scheduled") {
      const claim = await ctx.db.run(
        `UPDATE queue SET status='publishing', updated_at=? WHERE id=? AND status='scheduled'
           AND updated_at=? AND scheduled_at=? AND body=? AND comments_json=? AND image_url IS ? AND media_json=?
           AND reply_control=? AND next_step_at IS ? AND step=?
           AND (source<>'autopilot' OR (? AND EXISTS (
             SELECT 1 FROM autopilot ap WHERE ap.account_id=queue.account_id AND ap.enabled=1)))`,
        nowIso, row.id, row.updated_at, row.scheduled_at, row.body, row.comments_json, row.image_url, row.media_json,
        row.reply_control, row.next_step_at, row.step, autopilotRunning(ctx.env) ? 1 : 0,
      );
      if (claim.changes === 0) continue;
      row.status = "publishing";
    }

    let outcome: StepOutcome;
    try {
      outcome = await runStep(ctx, account, row, token, call, clock);
    } catch (e) {
      if (e instanceof ThreadsApiError) {
        const err = e.toThreadsError();
        if (isRateLimit(err)) {
          // 後ろに倒して再試行する（SPEC §8.3）。失敗としては数えない
          await patchQueue(ctx.db, ctx, row.id, {
            nextStepAt: new Date(ctx.now.getTime() + RATE_LIMIT_BACKOFF_SEC * 1000).toISOString(),
            attempts: row.attempts + 1,
            error: threadsReason(err),
            errorRaw: err.raw || `#${err.code} ${err.message}`,
          });
          return;
        }
        // step と result_ids はそのまま残す。再開したら続きから進む（二重投稿防止）
        await failQueue(ctx, row, threadsReason(err), err.raw || `#${err.code} ${err.message}`);
        continue;
      }
      throw e;
    }
    if (outcome === "stop") break;
  }

  // 途中で止めた行（次のコメント待ち・コンテナ待ち・レート制限の後ろ倒し）があれば、
  // その時刻に続きを出すジョブをいま予約する（DECISIONS 2026-10-21）。
  // 毎分の cron の拾い直しだけに頼ると 0〜60 秒のぶれが乗り、30 秒の間隔が 30〜90 秒になる。
  const next = await ctx.db.first<{ at: string | null }>(
    "SELECT MIN(next_step_at) AS at FROM queue WHERE account_id=? AND status='publishing' AND next_step_at>?",
    account.id,
    nowIso,
  );
  if (next?.at) await scheduleContinuation(ctx, account.id, new Date(next.at), job.id);
}

/** 続きの publish ジョブの配送 lease。届かなかったときは、この時間のあとに毎分の cron が送り直す。 */
export /** これより先の予定は Queue で起こさず、毎分の cron に任せる。 */
const WAKE_WINDOW_MS = 15 * 60_000;
const CONTINUATION_LEASE_SEC = 90;

/**
 * `at` に続きを出す publish ジョブを予約する。
 * - pending があればその時刻を `at` へ（早いほうに）寄せる。無ければ新しく積む。いま走っている
 *   自分（`running`）が `enqueueJob` の重複判定に引っかかるので `force` で入れる
 * - Queue があれば `delaySeconds` で時刻どおりに起こす。毎分の `dispatchJobs` が同じジョブを
 *   送らないよう lease を置き、送信に失敗したら lease を外して毎分の cron に任せる
 * - 並走の防止は `publishJob` 冒頭の「同じアカウントの publish が走っていたら何もしない」で行う
 */
async function scheduleContinuation(ctx: JobContext, accountId: string, at: Date, currentJobId: string): Promise<void> {
  const atIso = at.toISOString();
  const nowIso = ctx.now.toISOString();
  const pending = await ctx.sys.first<{ id: string }>(
    "SELECT id FROM jobs WHERE type='publish' AND account_id=? AND status='pending' ORDER BY next_run_at LIMIT 1",
    accountId,
  );
  let jobId = pending?.id ?? null;
  if (jobId) {
    await ctx.sys.run(
      "UPDATE jobs SET next_run_at=?, updated_at=? WHERE id=? AND status='pending' AND next_run_at>?",
      atIso, nowIso, jobId, atIso,
    );
  } else {
    jobId = await enqueueJob(ctx, "publish", { accountId, nextRunAt: at, force: true });
  }
  if (!jobId || !ctx.env.JOB_QUEUE || jobId === currentJobId) return;
  // 先の予約は Queue に載せない（遅延の上限があるため）。時刻が来たら毎分の cron が前倒しして送る
  if (at.getTime() - ctx.now.getTime() > WAKE_WINDOW_MS) return;

  const lease = new Date(at.getTime() + CONTINUATION_LEASE_SEC * 1000).toISOString();
  const leased = await ctx.sys.run(
    "UPDATE jobs SET dispatched_until=? WHERE id=? AND status='pending' AND (dispatched_until IS NULL OR dispatched_until<=?)",
    lease, jobId, nowIso,
  );
  if (!leased.changes) return;
  // +1 秒は早着よけ。早く届くと `runJobs` が `next_run_at<=now` で空振りし、lease 切れまで待つことになる
  const delaySeconds = Math.max(1, Math.ceil((at.getTime() - ctx.now.getTime()) / 1000) + 1);
  try {
    await ctx.env.JOB_QUEUE.send({ jobId }, { delaySeconds });
  } catch {
    await ctx.sys.run("UPDATE jobs SET dispatched_until=NULL WHERE id=? AND dispatched_until=?", jobId, lease);
  }
}
