/**
 * Claude/Codex 連携（DECISIONS「Claude 連携」2026-10-20 / 2026-11-01、「Codex 連携」2026-11-27）。
 * 左のメニューの「Claude/Codex 連携」から開く。
 *
 * 上のタブで Claude と Codex を切り替える。どちらも同じ MCP の URL につなぎ、許可画面で「許可する」。
 * - Claude: claude.ai の「カスタムコネクタを追加」画面を絵で見せ、①名前 ②URL を入れて ③「続ける」
 * - Codex: ターミナルに ①`codex mcp add` ②`codex mcp login` を貼る → 許可 → ③ Codex を開き直す
 * その AI から initialize が届いたら（`verifiedAt`）つながった表示に切り替わる。解除はタブごと。
 */
import { useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { motion } from "motion/react";
import type { AiClient, AiClientConnection } from "@tap/shared";
import { ApiError } from "../api/client";
import {
  CLAUDE_ADD_CONNECTOR,
  CLAUDE_CONNECTOR_NAME,
  CODEX_LOGIN_COMMAND,
  CODEX_SERVER_NAME,
  codexAddCommand,
  useClaudeConnection,
  useDisconnectClaude,
} from "../api/claude";
import Sheet from "../components/Sheet";
import { useShell } from "../components/Shell";
import { useToast } from "../components/Toast";
import { CROSSFADE, SPRING, useReducedMotion } from "../lib/motion";
import { mdhm } from "../lib/format";
import "../styles/claude.css";

/** 連携するとできること（実際に動くことだけを書く） */
function CanDo() {
  return (
    <div className="claude-can">
      <ul className="claude-can-list">
        <li>
          <strong>AI と話しながら投稿を書いて、下書きに入れる</strong>
          <span>文字数・リンクの置き場所・使わない言葉は、このアプリの設定どおりに確かめてから保存します。</span>
        </li>
        <li>
          <strong>まとめて予約する</strong>
          <span>「空いている投稿枠に順に入れて」でも「11/3 の 21:00 に」でも予約できます。予約する前に、AI が内容と日時を確認します。</span>
        </li>
        <li>
          <strong>直す・取り消す・今すぐ投稿する</strong>
          <span>予約の本文や日時の変更、下書きへの取り消し、失敗した投稿のやり直しもできます。</span>
        </li>
        <li>
          <strong>分析を読んで次の投稿に活かす</strong>
          <span>伸びた投稿や期間の数字を AI が読み、次に書く投稿の参考にします。</span>
        </li>
      </ul>
      <p className="claude-can-not">
        「来週の投稿を5本書いて、空き枠に予約して」のように頼みます。AI からはアカウントの接続・設定の変更・退会はできません。ご自身の Claude・ChatGPT のプランで動くので、AI キーは要りません。
      </p>
    </div>
  );
}

/** claude.ai の「カスタムコネクタを追加」画面の絵（2026-10-20 の実画面に合わせた）。①②③ の印を付ける */
function ClaudeAddMock({ url }: { url: string }) {
  const badge = (n: number) => <span className="claude-badge" aria-hidden="true">{n}</span>;
  return (
    <figure className="claude-figure">
      <div className="claude-mock" aria-hidden="true">
        <div className="claude-mock-bar"><i /><i /><i /><span>claude.ai/customize/connectors</span></div>
        <strong className="claude-mock-title">カスタムコネクタを追加</strong>
        <p className="claude-mock-desc">Claudeをデータやツールに接続します。</p>
        <div className="claude-mock-field is-marked is-filled">
          {badge(1)}
          {CLAUDE_CONNECTOR_NAME}
        </div>
        <p className="claude-mock-help">コネクタの一覧に表示されます。</p>
        <div className="claude-mock-field is-marked is-filled">
          {badge(2)}
          {url}
        </div>
        <p className="claude-mock-help">サーバーがMCPリクエストを受け付けるHTTPSアドレスです</p>
        <div className="claude-mock-actions">
          <span>キャンセル</span>
          <span className="claude-mock-go is-marked">{badge(3)}続ける</span>
        </div>
      </div>
      <figcaption>claude.ai の画面（イメージ）</figcaption>
    </figure>
  );
}

/** ターミナルの絵。①② を貼ったときの見え方 */
function CodexTerminalMock({ url }: { url: string }) {
  return (
    <figure className="claude-figure">
      <div className="claude-mock claude-term-frame" aria-hidden="true">
        <div className="claude-mock-bar"><i /><i /><i /><span>ターミナル</span></div>
        <pre className="claude-term">
          <span className="c"># ① つなぎ先を登録する</span>{"\n"}
          <span className="p">$</span> {codexAddCommand(url)}{"\n"}
          <span className="c"># ② ログインする（ブラウザが開きます）</span>{"\n"}
          <span className="p">$</span> {CODEX_LOGIN_COMMAND}{"\n"}
          Opening browser for authorization…{"\n"}
          <span className="p">✔</span> Successfully logged in
        </pre>
      </div>
      <figcaption>ターミナルの画面（イメージ）</figcaption>
    </figure>
  );
}

/** つないだあとの「話しかけ方の例」。どれもアカウント名を省けば、Claude が一覧から聞き返す */
const CLAUDE_EXAMPLES = [
  "スレメイトで、朝のルーティンについての投稿を3本作って、空いている枠に予約して",
  "スレメイトで、明日の21時に1本予約したい。テーマは最近読んだ本",
  "スレメイトで、予約中の投稿を一覧で見せて",
  "スレメイトで、先週いちばん伸びた投稿と、その理由を教えて",
];

function CopyRow({ n, label, value, copied, onCopy }: { n: number; label: string; value: string; copied: boolean; onCopy: () => void }) {
  return (
    <li>
      <span className="claude-n" aria-hidden="true">{n}</span>
      <div className="claude-todo-what">
        {label}
        <div className={copied ? "claude-val is-done" : "claude-val"}>
          <code>{value}</code>
          <button type="button" className="btn btn-sub btn-fit" onClick={onCopy}>
            {copied ? "✓ コピー済み" : "コピー"}
          </button>
        </div>
      </div>
    </li>
  );
}

const LABEL: Record<AiClient, string> = { claude: "Claude", codex: "Codex" };

function Connected({ ai, at, tz }: { ai: AiClient; at: string; tz: string }) {
  return (
    <section className="card section">
      <div className="claude-connected">
        <span className="claude-check" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M6 12.5l4 4 8-9" /></svg>
        </span>
        <div>
          <h2>{LABEL[ai]} とつながっています</h2>
          <p className="muted">最後に使った日時: {mdhm(at, tz)}</p>
        </div>
      </div>
    </section>
  );
}

function Examples({ copied, onCopy }: { copied: Record<string, boolean>; onCopy: (kind: string, value: string) => void }) {
  return (
    <>
      <h3 className="claude-sub">話しかけ方の例</h3>
      <ul className="claude-examples">
        {CLAUDE_EXAMPLES.map((text, i) => (
          <li key={text}>
            <div className={copied[`ex${i}`] ? "claude-val is-done" : "claude-val"}>
              <code>{text}</code>
              <button type="button" className="btn btn-sub btn-fit" onClick={() => onCopy(`ex${i}`, text)}>
                {copied[`ex${i}`] ? "✓ コピー済み" : "コピー"}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

function Waiting({ authorized, back }: { authorized: boolean; back: string }) {
  return (
    <div className="claude-wait" role="status" aria-live="polite">
      <span className="claude-wait-dot" aria-hidden="true" />
      <span>{authorized ? `許可を確認しました。${back}` : "つながるのを待っています。この画面は開いたままで大丈夫です。"}</span>
    </div>
  );
}

type PanelProps = {
  conn: AiClientConnection;
  url: string;
  tz: string;
  copied: Record<string, boolean>;
  onCopy: (kind: string, value: string) => void;
};

function ClaudePanel({ conn, url, tz, copied, onCopy }: PanelProps) {
  const isVerified = Boolean(conn.connected && conn.verifiedAt);
  const authorized = Boolean(conn.connected && conn.authorizedAt);
  if (isVerified) {
    return (
      <>
        <Connected ai="claude" at={conn.verifiedAt!} tz={tz} />
        <section className="card section">
          <div className="section-head"><h2>使い方</h2></div>
          <ol className="claude-todo">
            <li>
              <span className="claude-n" aria-hidden="true">1</span>
              <div className="claude-todo-what">
                Claude で新しいチャットを開く
                <small>PC の claude.ai でも、スマホの Claude アプリでも使えます。アプリを開いておく必要はありません。</small>
              </div>
            </li>
            <li>
              <span className="claude-n" aria-hidden="true">2</span>
              <div className="claude-todo-what">
                「スレメイトで」から話しかける
                <small>入力欄の「＋」→ コネクタで「{CLAUDE_CONNECTOR_NAME}」がオンになっているか確かめてください。</small>
              </div>
            </li>
            <li>
              <span className="claude-n" aria-hidden="true">3</span>
              <div className="claude-todo-what">
                予約や投稿の前に、Claude が確認してきます
                <small>「OK」と返すと、このアプリの下書き・予約に入ります（「Claude」の印が付きます）。</small>
              </div>
            </li>
          </ol>
          <Examples copied={copied} onCopy={onCopy} />
          <a className="btn section" href="https://claude.ai/new" target="_blank" rel="noopener noreferrer">Claude を開く</a>
        </section>
      </>
    );
  }
  return (
    <section className="card section">
      <div className="section-head">
        <h2>つなぎ方</h2>
        <span className="muted">{authorized ? "あと少し" : "未連携"}</span>
      </div>
      <p className="muted">
        claude.ai の「カスタムコネクタを追加」で、①②に入れて ③「続ける」を押します。続けて開くこのアプリの画面で「許可する」を押すと完了です。
      </p>
      <ClaudeAddMock url={url} />
      <ol className="claude-todo">
        <CopyRow n={1} label="「名前」に入れる" value={CLAUDE_CONNECTOR_NAME} copied={Boolean(copied.name)} onCopy={() => onCopy("name", CLAUDE_CONNECTOR_NAME)} />
        <CopyRow n={2} label="「MCPサーバーURL」に入れる" value={url} copied={Boolean(copied.url)} onCopy={() => onCopy("url", url)} />
        <li>
          <span className="claude-n" aria-hidden="true">3</span>
          <div className="claude-todo-what">
            「続ける」を押す
            <small>このアプリの許可画面が開きます。「許可する」を押してください。</small>
          </div>
        </li>
      </ol>
      <Waiting authorized={authorized} back="claude.ai のタブに戻ると完了します。" />
      <a className="btn section" href={CLAUDE_ADD_CONNECTOR} target="_blank" rel="noopener noreferrer">claude.ai を開く</a>
      <p className="claude-note">
        入力画面が開かないとき: claude.ai の左のメニュー「カスタマイズ」→「コネクタ」→「＋ 追加」→「カスタムコネクタを追加」。Free プランで追加できるカスタムコネクタは1つまでです。
        <br />
        許可画面で「ログインしていません」と出たら、同じブラウザでこのアプリにログインしてから、もう一度「許可する」を押してください。
      </p>
    </section>
  );
}

function CodexPanel({ conn, url, tz, copied, onCopy }: PanelProps) {
  const isVerified = Boolean(conn.connected && conn.verifiedAt);
  const authorized = Boolean(conn.connected && conn.authorizedAt);
  const add = codexAddCommand(url);
  if (isVerified) {
    return (
      <>
        <Connected ai="codex" at={conn.verifiedAt!} tz={tz} />
        <section className="card section">
          <div className="section-head"><h2>使い方</h2></div>
          <ol className="claude-todo">
            <li>
              <span className="claude-n" aria-hidden="true">1</span>
              <div className="claude-todo-what">
                Codex で新しいスレッドを開く
                <small>Codex のアプリでも、ターミナルの codex でも使えます。アプリを開いておく必要はありません。</small>
              </div>
            </li>
            <li>
              <span className="claude-n" aria-hidden="true">2</span>
              <div className="claude-todo-what">
                「スレメイトで」から話しかける
                <small>使えないときは、Codex を一度閉じて開き直してください。</small>
              </div>
            </li>
            <li>
              <span className="claude-n" aria-hidden="true">3</span>
              <div className="claude-todo-what">
                予約や投稿の前に、Codex が確認してきます
                <small>「OK」と返すと、このアプリの下書き・予約に入ります（「Codex」の印が付きます）。</small>
              </div>
            </li>
          </ol>
          <Examples copied={copied} onCopy={onCopy} />
        </section>
      </>
    );
  }
  return (
    <section className="card section">
      <div className="section-head">
        <h2>つなぎ方</h2>
        <span className="muted">{authorized ? "あと少し" : "未連携"}</span>
      </div>
      <p className="muted">
        パソコンの「ターミナル」に ①② を1行ずつ貼って Enter を押します。ブラウザでこのアプリの画面が開くので、「許可する」を押すと完了です。
      </p>
      <CodexTerminalMock url={url} />
      <ol className="claude-todo">
        <CopyRow n={1} label="つなぎ先を登録する" value={add} copied={Boolean(copied.codexAdd)} onCopy={() => onCopy("codexAdd", add)} />
        <li>
          <span className="claude-n" aria-hidden="true">2</span>
          <div className="claude-todo-what">
            ログインする
            <div className={copied.codexLogin ? "claude-val is-done" : "claude-val"}>
              <code>{CODEX_LOGIN_COMMAND}</code>
              <button type="button" className="btn btn-sub btn-fit" onClick={() => onCopy("codexLogin", CODEX_LOGIN_COMMAND)}>
                {copied.codexLogin ? "✓ コピー済み" : "コピー"}
              </button>
            </div>
            <small>ブラウザでこのアプリの許可画面が開きます。「許可する」を押してください。</small>
          </div>
        </li>
        <li>
          <span className="claude-n" aria-hidden="true">3</span>
          <div className="claude-todo-what">
            Codex を開き直す
            <small>開いていた Codex は一度閉じて、新しく開いてください。開いたままだと、つながったことに気づかないことがあります。</small>
          </div>
        </li>
      </ol>
      <Waiting authorized={authorized} back="Codex を開き直して話しかけると完了します。" />
      <p className="claude-note">
        Codex が入っていないとき: Codex は ChatGPT のプランで使えます。先に Codex を入れてから、この手順に進んでください。
        <br />
        許可画面で「ログインしていません」と出たら、同じブラウザでこのアプリにログインしてから、もう一度「許可する」を押してください。
      </p>
    </section>
  );
}

function aiFromParam(v: string | null): AiClient {
  return v === "codex" ? "codex" : "claude";
}

export default function Claude() {
  const { account } = useShell();
  const tz = account?.timezone ?? "Asia/Tokyo";
  const toast = useToast();
  const reduced = useReducedMotion();
  const [params, setParams] = useSearchParams();
  const ai = aiFromParam(params.get("ai"));
  // 開いているタブの AI がつながるまでは見張る（許可して戻ってきたら、すぐ表示が変わる）
  const conn = useClaudeConnection(ai);
  const disconnect = useDisconnectClaude();
  const data = conn.data;
  const [copied, setCopied] = useState<Record<string, boolean>>({});
  const [confirmOff, setConfirmOff] = useState(false);

  function pick(next: AiClient) {
    setParams(next === "claude" ? {} : { ai: next }, { replace: true });
  }

  async function copy(kind: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied((c) => ({ ...c, [kind]: true }));
      toast.show("コピーしました", "ok");
    } catch {
      toast.show("コピーできませんでした。長押しして選んでください", "bad");
    }
  }

  function runDisconnect() {
    disconnect.mutate(ai, {
      onSuccess: () => {
        setConfirmOff(false);
        setCopied({});
        toast.show(`${LABEL[ai]} との連携を解除しました`, "ok");
      },
      onError: (e) => toast.show(e instanceof ApiError ? e.message : "解除できませんでした", "bad"),
    });
  }

  const heading = (
    <div className="page-heading">
      <div>
        <h1>Claude/Codex 連携</h1>
        <p className="muted">Claude や Codex から、このアプリの下書き・予約・投稿と分析を使えるようにします。</p>
      </div>
    </div>
  );

  if (conn.isPending) return <>{heading}<p className="muted">連携の状態を確かめています…</p></>;
  if (conn.isError || !data) {
    return (
      <>
        {heading}
        <p className="msg msg-bad" role="alert">連携の状態を読み込めませんでした。</p>
        <button type="button" className="btn btn-sub btn-fit" onClick={() => void conn.refetch()}>もう一度読み込む</button>
      </>
    );
  }
  if (!data.configured) {
    return (
      <>
        {heading}
        <p className="msg msg-warn">Claude/Codex 連携は、管理者による設定待ちです。設定が済むと、ここから連携できるようになります。</p>
        <CanDo />
      </>
    );
  }

  const current = data[ai];
  const isVerified = Boolean(current.connected && current.verifiedAt);
  const tabs: AiClient[] = ["claude", "codex"];
  const panelProps: PanelProps = { conn: current, url: data.mcpUrl, tz, copied, onCopy: (k, v) => void copy(k, v) };
  const panel: ReactNode = ai === "codex" ? <CodexPanel {...panelProps} /> : <ClaudePanel {...panelProps} />;

  return (
    <>
      {heading}
      <div className="pick-source claude-tabs" role="tablist" aria-label="連携先">
        {tabs.map((t, i) => {
          const on = Boolean(data[t].connected && data[t].verifiedAt);
          return (
            <button
              key={t}
              type="button"
              role="tab"
              id={`ai-tab-${t}`}
              aria-selected={ai === t}
              aria-controls="ai-panel"
              tabIndex={ai === t ? 0 : -1}
              onClick={() => pick(t)}
              onKeyDown={(e) => {
                if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
                e.preventDefault();
                const next = tabs[(i + 1) % tabs.length]!;
                pick(next);
                document.getElementById(`ai-tab-${next}`)?.focus();
              }}
            >
              <span className={on ? "claude-tab-dot is-on" : "claude-tab-dot"} aria-hidden="true" />
              {LABEL[t]}
              {on && <span className="visually-hidden">（つながっています）</span>}
            </button>
          );
        })}
      </div>
      <motion.div
        key={`${ai}-${isVerified ? "on" : "off"}`}
        id="ai-panel"
        role="tabpanel"
        aria-labelledby={`ai-tab-${ai}`}
        className="claude-page"
        initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }}
        animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0 }}
        transition={reduced ? CROSSFADE : SPRING}
      >
        {panel}

        <section className="card section">
          <div className="section-head"><h2>できること（Claude も Codex も同じ）</h2></div>
          <CanDo />
        </section>

        {current.connected && (
          <section className="card section">
            <div className="section-head"><h2>{LABEL[ai]} との連携を解除</h2></div>
            <p className="muted">
              {ai === "codex" ? "Codex" : "claude.ai"} からこのアプリを使えなくなります。予約済みの投稿はそのまま残ります。
              {ai === "codex" ? " Claude の連携はそのままです。" : " Codex の連携はそのままです。"}
            </p>
            <button type="button" className="btn btn-sub btn-fit section" onClick={() => setConfirmOff(true)}>連携を解除</button>
          </section>
        )}
      </motion.div>

      <Sheet open={confirmOff} onClose={() => setConfirmOff(false)} title={`${LABEL[ai]} との連携を解除しますか？`}>
        <p className="muted sheet-text">
          {ai === "codex"
            ? `Codex からこのアプリを使えなくなります。Codex に登録した「${CODEX_SERVER_NAME}」は、ターミナルで codex mcp remove ${CODEX_SERVER_NAME} を実行すると消せます。`
            : `claude.ai からこのアプリを使えなくなります。claude.ai のコネクタ一覧に残った「${CLAUDE_CONNECTOR_NAME}」は、claude.ai 側で削除してください。`}
        </p>
        <div className="sheet-row">
          <button type="button" className="btn btn-sub" onClick={() => setConfirmOff(false)}>やめる</button>
          <button type="button" className="btn" aria-busy={disconnect.isPending} disabled={disconnect.isPending} onClick={runDisconnect}>
            {disconnect.isPending ? "解除しています…" : "解除する"}
          </button>
        </div>
      </Sheet>
    </>
  );
}
