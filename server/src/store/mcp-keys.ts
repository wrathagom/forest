import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";

/** What an /mcp caller may do: `read` sees only readOnlyHint tools; `full` sees all of them. */
export type McpScope = "read" | "full";
export const MCP_SCOPES: readonly McpScope[] = ["read", "full"];

export type McpKeyView = { id: string; name: string; scope: McpScope; hint: string; createdAt: number };

const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

/** Creates a key and returns it with the plaintext — the only time the plaintext exists. */
export function createMcpKey(db: Database, name: string, scope: McpScope, now = Date.now()): McpKeyView & { key: string } {
  const key = `forest_${scope}_${randomBytes(32).toString("base64url")}`;
  const view: McpKeyView = { id: randomUUID(), name, scope, hint: `••••${key.slice(-4)}`, createdAt: now };
  db.query("INSERT INTO mcp_keys (id, name, scope, key_hash, hint, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(view.id, name, scope, hashKey(key), view.hint, now);
  return { ...view, key };
}

export function listMcpKeys(db: Database): McpKeyView[] {
  return db
    .query<McpKeyView, []>("SELECT id, name, scope, hint, created_at AS createdAt FROM mcp_keys ORDER BY created_at, rowid")
    .all();
}

/** Returns false when no key has that id. */
export function revokeMcpKey(db: Database, id: string): boolean {
  return db.query("DELETE FROM mcp_keys WHERE id = ?").run(id).changes > 0;
}

/** The scope of a presented key, or null when it isn't one (or was revoked). */
export function mcpKeyScope(db: Database, key: string): McpScope | null {
  const row = db.query<{ scope: McpScope }, [string]>("SELECT scope FROM mcp_keys WHERE key_hash = ?").get(hashKey(key));
  return row?.scope ?? null;
}

export function hasMcpKeys(db: Database): boolean {
  return db.query("SELECT 1 FROM mcp_keys LIMIT 1").get() !== null;
}
