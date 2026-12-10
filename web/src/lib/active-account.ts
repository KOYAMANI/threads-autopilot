/**
 * 選択中のアカウント（DECISIONS 2026-12-02「選択中アカウントは URL の ?a=」）。
 *
 * 決め方は次の順:
 *   1. URL の `?a=<アカウントID>`（一覧にある ID のときだけ）
 *   2. このタブで最後に選んだもの（sessionStorage。タブごとに別のアカウントを開ける）
 *   3. 最後にどこかで選んだもの（localStorage。新しいタブ用）
 *   4. 先頭のアカウント
 * アプリの中のリンクは `?a=` を付けずに移るので、`?a=` が無い（か一覧に無い）URL に来たら
 * 選ばれた ID を `replace` で付け直す。
 */
import { useCallback, useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { AccountSummary } from "@tap/shared";

const KEY = "activeAccountId";
export const ACCOUNT_PARAM = "a";

function read(store: () => Storage): string | null {
  try {
    return store().getItem(KEY);
  } catch {
    return null;
  }
}

function write(id: string | null): void {
  for (const store of [() => sessionStorage, () => localStorage]) {
    try {
      if (id === null) store().removeItem(KEY);
      else store().setItem(KEY, id);
    } catch {
      /* プライベートブラウズなど。保存できなくても画面は動く */
    }
  }
}

/** 今の URL の `?a=` だけを差し替えた行き先（ほかの検索パラメータとハッシュは残す） */
function withAccount(search: string, id: string): string {
  const params = new URLSearchParams(search);
  params.set(ACCOUNT_PARAM, id);
  return `?${params.toString()}`;
}

export function useActiveAccount(accounts: AccountSummary[]): {
  active: AccountSummary | null;
  activeId: string | null;
  setActiveId: (id: string) => void;
} {
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();
  const [stored, setStored] = useState<string | null>(() => read(() => sessionStorage) ?? read(() => localStorage));
  const fromUrl = new URLSearchParams(search).get(ACCOUNT_PARAM);

  const byId = (id: string | null) => (id ? accounts.find((a) => a.id === id) : undefined);
  const active = byId(fromUrl) ?? byId(stored) ?? accounts[0] ?? null;

  // 選ばれたものを覚え、URL の `?a=` をそれに揃える（一覧を読み込む前は何もしない）
  useEffect(() => {
    if (!active) return;
    if (stored !== active.id) {
      write(active.id);
      setStored(active.id);
    }
    if (fromUrl !== active.id) {
      navigate({ pathname, search: withAccount(search, active.id), hash }, { replace: true });
    }
  }, [active, stored, fromUrl, pathname, search, hash, navigate]);

  const setActiveId = useCallback(
    (id: string) => {
      write(id);
      setStored(id);
      // 履歴に積む（戻るボタンで前のアカウントに戻れる）
      navigate({ pathname, search: withAccount(search, id), hash });
    },
    [navigate, pathname, search, hash],
  );

  return { active, activeId: active?.id ?? null, setActiveId };
}

export const activeAccountStorageKey = KEY;
