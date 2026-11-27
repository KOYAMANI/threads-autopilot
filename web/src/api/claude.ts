/** Claude/Codex 連携（MCP。DECISIONS「Claude 連携」「Codex 連携」）。AI は利用者の claude.ai や Codex が動かし、アプリは呼ばれる側。 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AiClient, ClaudeConnectionResponse } from "@tap/shared";
import { api } from "./client";

/**
 * claude.ai の「カスタムコネクタを追加」の入力画面（2026-10-20 に実画面で確認）。
 * 公開された仕様ではないので変わりうる。変わってもコネクタの一覧が開くだけで済む
 */
export const CLAUDE_ADD_CONNECTOR = "https://claude.ai/customize/connectors?modal=add-custom-connector";
/** claude.ai のコネクタ一覧に出る名前（買い手が入れる値） */
export const CLAUDE_CONNECTOR_NAME = "スレメイト";

/** Codex に登録する名前（`codex mcp add <名前>`）。ターミナルで打ちやすいよう英字 */
export const CODEX_SERVER_NAME = "suremate";
export const codexAddCommand = (url: string) => `codex mcp add ${CODEX_SERVER_NAME} --url ${url}`;
export const CODEX_LOGIN_COMMAND = `codex mcp login ${CODEX_SERVER_NAME}`;

export const claudeConnectionKey = ["claude", "connection"] as const;

/**
 * `pollFor` を渡すと（連携の画面で開いているタブ）、その AI がつながるまで2.5秒ごとに読む。
 * タブが裏にある間（claude.ai や Codex を見ている間）は止まり、戻ってきた瞬間に1回読む。
 */
export function useClaudeConnection(pollFor?: AiClient) {
  const pollUntilConnected = pollFor !== undefined;
  return useQuery({
    queryKey: claudeConnectionKey,
    queryFn: () => api.get<ClaudeConnectionResponse>("/claude/connection"),
    refetchInterval: (q) => {
      const d = q.state.data;
      const c = pollFor && d?.[pollFor];
      return pollUntilConnected && d?.configured && !(c && c.connected && c.verifiedAt) ? 2500 : false;
    },
    refetchOnWindowFocus: pollUntilConnected ? "always" : true,
  });
}

export function useDisconnectClaude() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (client: AiClient) => api.del<{ revoked: number }>(`/claude/connection?client=${client}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: claudeConnectionKey }),
  });
}
