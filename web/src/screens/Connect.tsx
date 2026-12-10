/**
 * Connect（SPEC §12.1 `/connect`、design-v0.2 §3-1）。
 *
 * 「Threads で接続する」（OAuth）→ 初回同期の進捗バー → ホームへ。
 * トークンを貼り付ける上級者向けの接続は、Meta の審査が通ったので画面から外した（DECISIONS 2026-12-08）。
 * `?add=1` のときは「戻る」を出す（初回はアカウント0件なので戻り先が無い）。
 */
import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { motion } from "motion/react";
import { useStartSync, useSyncStatus } from "../api/accounts";
import { ApiError, api } from "../api/client";
import { useMutation } from "@tanstack/react-query";
import { activeAccountStorageKey } from "../lib/active-account";
import { useToast } from "../components/Toast";
import { ACCOUNT_LIMIT } from "@tap/shared";
import { CROSSFADE, SPRING, useReducedMotion } from "../lib/motion";

/** かんたん接続の戻り（`/connect?threads=failed&reason=…`）。reason はサーバーのエラーコード */
function oauthFailureMessage(reason: string | null): string {
  if (reason === "ACCOUNT_LIMIT") return `つなげるアカウントは${ACCOUNT_LIMIT}個までです。設定から1つ外してから、もう一度接続してください。`;
  if (reason === "OAUTH_INVALID") return "接続の途中で時間が切れたか、別のブラウザで開かれました。この画面からもう一度接続してください。";
  return "Threads に接続できませんでした。許可する権限とアプリ設定を確かめて、もう一度接続してください。";
}

export default function Connect() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const reduced = useReducedMotion();

  const isAdd = params.get("add") === "1";
  const [connectedId] = useState<string | null>(params.get("connected"));

  const startOAuth = useMutation({mutationFn:()=>api.post<{url:string}>("/threads/oauth/start"),onSuccess:({url})=>{window.location.assign(url);},onError:(e)=>toast.show(e instanceof ApiError ? e.message : "接続を開始できませんでした","bad")});
  useEffect(()=>{if (connectedId) {try {localStorage.setItem(activeAccountStorageKey,connectedId);} catch {}}},[connectedId]);

  const sync = useSyncStatus(connectedId, connectedId !== null);
  const startSync = useStartSync(connectedId);

  // 同期が終わったらホームへ（進捗バーを一瞬でも見せるため、終わってから送り出す）
  useEffect(() => {
    if (!connectedId || sync.data?.status !== "done") return;
    const t = setTimeout(() => navigate(`/app/home?a=${encodeURIComponent(connectedId)}`, { replace: true }), 600);
    return () => clearTimeout(t);
  }, [connectedId, sync.data, navigate]);

  if (connectedId) {
    const total = sync.data?.total ?? 30;
    const progress = sync.data?.progress ?? 0;
    const ratio = Math.max(0.02, Math.min(1, progress / Math.max(1, total)));
    const done = sync.data?.status === "done";

    return (
      <main className="screen-plain">
        <h1>つながりました</h1>
        <p className="muted" style={{ marginTop: "0.375rem", marginBottom: "calc(var(--sp) * 3)" }}>
          {done
            ? "取り込みが終わりました。ホームに移ります"
            : "データをバックグラウンドで取り込み中です。ホームへ進んでも大丈夫です。"}
        </p>
        <div className="card">
          <div className="bar">
            <motion.i
              initial={{ scaleX: 0 }}
              animate={{ scaleX: ratio }}
              transition={reduced ? CROSSFADE : SPRING}
              style={{ width: "100%" }}
            />
          </div>
          <p className="muted" style={{ marginTop: "var(--sp)" }}>
            {sync.data?.status === "failed" ? sync.data.message : `投稿の取り込み ${Math.round(progress / total * 100)}% · 保存済み ${sync.data?.posts ?? 0}件（続いて分析データを取得します）`}
          </p>
          {/* 取り込みは5分ごとのジョブで進む（SPEC §8.2）。終わるまで足止めしない */}
          <div className="notice-actions" style={{ marginTop: "calc(var(--sp) * 2)" }}>
            {sync.data?.status === "failed" && (
              <button
                className="btn btn-fit"
                type="button"
                aria-busy={startSync.isPending}
                disabled={startSync.isPending}
                onClick={() =>
                  startSync.mutate(undefined, {
                    onError: (e) => toast.show(e instanceof ApiError ? e.message : "同期を開始できませんでした", "bad"),
                  })
                }
              >
                {startSync.isPending ? "開始しています…" : "もう一度同期する"}
              </button>
            )}
            <button
              className={sync.data?.status === "failed" ? "btn btn-sub btn-fit" : "btn"}
              type="button"
              onClick={() => navigate(connectedId ? `/app/home?a=${encodeURIComponent(connectedId)}` : "/app/home", { replace: true })}
            >
              ホームへ
            </button>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="screen-plain">
      <div className="connect-heading">{isAdd ? <span className="muted">アカウントを追加</span> : <span />}<button className="btn-link" onClick={() => navigate("/app/settings")}>設定を開く</button></div><h1>Threads をつなぐ</h1>
      <p className="muted" style={{ marginTop: "0.375rem", marginBottom: "calc(var(--sp) * 3)" }}>
        下のボタンから Threads の画面に移り「許可」を押してください。
      </p>

      <div className="card" style={{ marginBottom: "1.5rem" }}>
        <h2>Threads でかんたん接続</h2>
        <p className="muted" style={{ margin: "0.5rem 0 1rem" }}>トークンの取得と更新はアプリが行います。</p>
        <button aria-busy={startOAuth.isPending} className="btn" disabled={startOAuth.isPending} onClick={() => startOAuth.mutate()}>{startOAuth.isPending ? "Threads へ移動しています…" : "Threads で接続する"}</button>
        {params.get("threads") === "failed" && <p className="msg msg-bad" role="alert">{oauthFailureMessage(params.get("reason"))}</p>}
      </div>
      {isAdd && (
        <div style={{ marginTop: "var(--sp)", textAlign: "center" }}>
          <button className="btn btn-quiet" type="button" onClick={() => navigate(-1)}>
            戻る
          </button>
        </div>
      )}
    </main>
  );
}
