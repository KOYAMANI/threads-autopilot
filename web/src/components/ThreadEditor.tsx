/**
 * 下書き・予約の全画面ビューで、ツリーをその場で書き換える（DECISIONS 2026-11-28）。
 *
 * 見た目は読むときのツリー（PostViewer）と同じで、文章を押すとその欄だけ枠が付いて書ける。
 * 保存は「保存する」を押したときだけ（親が持つ）。ここは書き換えた下書きを返すだけ。
 * コメントは空欄を並べず、「＋ コメントを追加」で1つずつ足し、「消す」で外す。
 */
import type { AccountSummary } from "@tap/shared";
import AccountAvatar from "./AccountAvatar";
import GrowingText from "./GrowingText";
import { Counter, FieldMedia, MAX_COMMENTS, type PostDraft } from "./PostFields";

export default function ThreadEditor({
  account,
  draft,
  onChange,
  focusComment,
}: {
  account: AccountSummary;
  /** `comments` は出している欄の並び（空欄も含む）。`media[i]` は i 番目の欄の画像（0 が本文） */
  draft: PostDraft;
  onChange: (next: PostDraft) => void;
  /** 「＋ コメントを追加」で足した欄（すぐ書けるように選んでおく） */
  focusComment: number | null;
}) {
  const segments = [draft.body, ...draft.comments];

  function setText(i: number, text: string) {
    if (i === 0) onChange({ ...draft, body: text });
    else onChange({ ...draft, comments: draft.comments.map((c, j) => (j === i - 1 ? text : c)) });
  }

  function removeComment(i: number) {
    const media = [...(draft.media ?? [])];
    if (media.length > i) media.splice(i, 1);
    onChange({ ...draft, comments: draft.comments.filter((_, j) => j !== i - 1), media });
  }

  function addComment() {
    onChange({ ...draft, comments: [...draft.comments, ""] });
  }

  return (
    <>
      <ol className="viewer-thread thread-edit">
        {segments.map((text, i) => (
          <li key={i} className="viewer-post">
            <div className="viewer-rail" aria-hidden="true">
              <AccountAvatar account={account} />
            </div>
            <div className="viewer-body">
              <div className="viewer-head">
                <strong>@{account.username}</strong>
                {segments.length > 1 && <span className="muted">{i + 1}/{segments.length}</span>}
                {i > 0 && (
                  <button type="button" className="btn-link thread-edit-remove" onClick={() => removeComment(i)}>
                    消す
                  </button>
                )}
              </div>
              <GrowingText
                id={`thread-edit-${i}`}
                className="thread-edit-text"
                rows={1}
                label={i === 0 ? "本文" : `コメント${i}`}
                value={text}
                autoFocus={focusComment === i}
                placeholder={i === 0 ? "ここに本文を書く" : "コメントを書く（空のままなら投稿しません）"}
                onChange={(v) => setText(i, v)}
              />
              <div className="viewer-foot num thread-edit-foot">
                <Counter text={text} />
              </div>
              <FieldMedia accountId={account.id} draft={draft} index={i} label={i === 0 ? "本文" : `コメント${i}`} onChange={onChange} />
            </div>
          </li>
        ))}
      </ol>
      {draft.comments.length < MAX_COMMENTS && (
        <div className="thread-edit-add">
          <span className="thread-edit-add-dot" aria-hidden="true" />
          <button type="button" className="btn-quiet" onClick={addComment}>＋ コメントを追加</button>
        </div>
      )}
    </>
  );
}
