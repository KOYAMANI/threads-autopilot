/**
 * Claude/Codex 連携の画面側（DECISIONS「Claude 連携」「Codex 連携」）。MCP 本体は `mcp/index.ts`。
 *
 * - `GET    /claude/connection`              … 連携の画面（URL と、AI ごとの接続状態・許可と最後に呼ばれた時刻）
 * - `DELETE /claude/connection?client=codex` … その AI の連携を解除（渡したトークンを取り消す）。`client` が無ければ全部
 */
import { Hono } from "hono";
import { AI_CLIENTS, ok, type AiClient, type AiClientConnection, type ClaudeConnectionResponse } from "@tap/shared";
import { fail, type AppEnv } from "../app";
import { audit } from "../lib/audit";
import type { Db } from "../lib/db";
import { connectedClients, MCP_ROUTE, mcpConfigured, mcpOrigin, revokeClaudeGrants } from "../mcp";

/** Codex 連携より前の記録には `client` が無い（それは claude.ai から） */
const CLIENT_OF = "COALESCE(json_extract(detail,'$.client'),'claude')";

/** 許可（authorize）と、その AI から実際に呼ばれた時刻（initialize かツール）。audit_log から1クエリで引く */
async function clientStatus(db: Db, userId: string, client: AiClient, connected: boolean): Promise<AiClientConnection> {
  if (!connected) return { connected: false, authorizedAt: null, verifiedAt: null };
  const row = await db.first<{ authorized_at: string | null; used_at: string | null }>(
    `SELECT
       (SELECT MAX(at) FROM audit_log WHERE user_id=? AND action='claude_mcp' AND ${CLIENT_OF}=?
          AND json_extract(detail,'$.event')='authorize') AS authorized_at,
       (SELECT MAX(at) FROM audit_log WHERE user_id=? AND action='claude_mcp' AND ${CLIENT_OF}=?
          AND (json_extract(detail,'$.event')='initialize' OR json_extract(detail,'$.tool') IS NOT NULL)) AS used_at`,
    userId,
    client,
    userId,
    client,
  );
  const authorizedAt = row?.authorized_at ?? null;
  // 許可より前の呼び出し（解除する前の古い接続）は数えない
  const verifiedAt = row?.used_at && authorizedAt && row.used_at >= authorizedAt ? row.used_at : null;
  return { connected: true, authorizedAt, verifiedAt };
}

export function claudeRoutes() {
  const r = new Hono<AppEnv>();

  r.get("/connection", async (c) => {
    const userId = c.get("userId")!;
    const db = c.get("db");
    const live = await connectedClients(c.env, c.req.raw, userId);
    const data: ClaudeConnectionResponse = {
      configured: mcpConfigured(c.env),
      mcpUrl: `${mcpOrigin(c.env, c.req.raw)}${MCP_ROUTE}`,
      claude: await clientStatus(db, userId, "claude", live.has("claude")),
      codex: await clientStatus(db, userId, "codex", live.has("codex")),
    };
    return c.json(ok(data));
  });

  r.delete("/connection", async (c) => {
    const userId = c.get("userId")!;
    const q = c.req.query("client");
    if (q !== undefined && !AI_CLIENTS.includes(q as AiClient)) {
      return fail("BAD_REQUEST", "解除する連携先が分かりません", 400);
    }
    const client = q as AiClient | undefined;
    const revoked = await revokeClaudeGrants(c.env, c.req.raw, userId, client);
    await audit(c.get("db"), userId, "claude_mcp", { event: "disconnect", revoked, ...(client ? { client } : {}) });
    return c.json(ok({ revoked }));
  });

  return r;
}
