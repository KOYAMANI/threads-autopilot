/**
 * Worker の入口（SPEC §2.1）。
 * - fetch:     /api/* を Hono、それ以外は Workers Static Assets（SPA）
 * - /a/*:     メールからの承認/取消（SPEC §7.9。Cookie 非依存）
 * - /mcp, /oauth/*, /.well-known/oauth-*: Claude 連携（Remote MCP。`mcp/index.ts`）
 * - /m/*:     投稿に付ける画像の配信（Threads が取りに来る。routes/media.ts）
 * - scheduled: Cron Triggers（SPEC §8.2）
 */
import type { Env } from "./env";
import { createApp } from "./app";
import { createJobContext, createSchedulerContext, enqueueForCron, runJobs, dispatchJobs, runDuePublishes } from "./lib/jobs";
import { createSchedulerHealthDb, recordSchedulerStart, recordSchedulerFinish } from "./lib/scheduler-health";
import { enqueueSheetSyncs } from "./jobs/sheets";
import { handleAction } from "./routes/action";
import { handleMcp, isMcpPath } from "./mcp";
import { serveMedia } from "./routes/media";

const app = createApp();

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return app.fetch(request, env, ctx);
    }

    // GET|POST /a/:token（メールからの承認/取消、SPEC §7.9）。
    // Cookie を読まない専用経路なので Hono（/api の CSRF・セッション）には載せない。
    if (url.pathname.startsWith("/a/")) {
      if (env.MAINTENANCE_MODE === "1") return new Response("メンテナンス中です", {status:503,headers:{"Cache-Control":"no-store"}});
      return handleAction(request, env);
    }

    // Claude 連携（Remote MCP と、その OAuth）。Bearer トークンで認証するので Hono の Cookie 経路には載せない
    if (isMcpPath(url.pathname)) {
      if (env.MAINTENANCE_MODE === "1") return new Response("メンテナンス中です", {status:503,headers:{"Cache-Control":"no-store"}});
      return handleMcp(request, env, ctx);
    }
    if (url.pathname.startsWith("/m/")) return serveMedia(request, env, url.pathname.slice(3));

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not Found", { status: 404 });
  },

  async queue(batch: MessageBatch<{jobId:string}>, env: Env): Promise<void> {
    if (env.MAINTENANCE_MODE === "1") { for (const message of batch.messages) message.ack(); return; }
    // Small configured batches keep total CPU/DB budget bounded per invocation.
    let handled = false;
    for (const message of batch.messages) {
      if (env.WORKERS_PLAN === "free" && handled) { message.retry({delaySeconds:60}); continue; }
      handled = true;
      if (typeof message.body?.jobId !== "string") { message.ack(); continue; }
      try {
        const result = await runJobs(createJobContext(env), undefined, message.body.jobId);
        // Budget checkpoints are successful slices, not retries of failed work.
        // Send a fresh message so long imports do not hit the queue retry limit.
        if (result.deferred && env.JOB_QUEUE) await env.JOB_QUEUE.send(message.body, {delaySeconds: 1});
        message.ack();
      }
      catch { message.retry({delaySeconds:60}); }
    }
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const healthDb = createSchedulerHealthDb(env);
        const runId = crypto.randomUUID();
        try {
          await recordSchedulerStart(healthDb, event.cron, runId, new Date(event.scheduledTime));
          if (env.MAINTENANCE_MODE === "1") {
            await recordSchedulerFinish(healthDb, event.cron, runId, "paused");
            return;
          }
          // Staging runs the same path (DECISIONS 2026-10-21); it only registers the minutely and
          // daily crons, and lib/threads.ts / lib/email.ts block outbound writes there.
          const jobCtx = createSchedulerContext(env);
          await enqueueForCron(jobCtx, event.cron);
          await enqueueSheetSyncs(jobCtx);
          if (env.JOB_QUEUE) await dispatchJobs(jobCtx);
          else if (env.WORKERS_PLAN !== "free") await runJobs(jobCtx);
          // 予約投稿は Queue の混み具合に関係なく、この場で出す（DECISIONS 2026-12-10）。
          // 予算は積む・送る側と分ける（あちらが使い切っても投稿は止めない）
          // D1 の1起動あたりの上限は cron 全体で数える（前半で使った分を渡す）
          await runDuePublishes(env, { start: event.scheduledTime, usedQueries: jobCtx.db.queryCount + jobCtx.sys.queryCount + 10 });
          await recordSchedulerFinish(healthDb, event.cron, runId, "success");
        } catch {
          try { await recordSchedulerFinish(healthDb, event.cron, runId, "error"); }
          catch { /* The platform still records failure even if D1 is unavailable. */ }
          // Surface failure to Cloudflare instead of reporting a successful Cron.
          // Provider/DB exception bodies may contain data, so keep telemetry generic.
          throw new Error("Scheduled task failed; inspect scheduler status and job outcomes");
        }
      })(),
    );
  },
};
