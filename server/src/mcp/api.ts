export type ApiResult = { status: number; body: unknown };
export type ApiMethod = "GET" | "POST" | "PATCH" | "DELETE";
/** Calls one of Forest's own HTTP routes in-process. */
export type Api = (method: ApiMethod, path: string, body?: unknown) => Promise<ApiResult>;

/**
 * Builds an Api over a route dispatcher. MCP tools use this instead of reaching
 * into internals, so anything that routes `/api/projects/:id/...` (e.g. future
 * hub/node federation) applies to MCP calls unchanged.
 */
export function createApi(dispatch: (req: Request) => Promise<Response | null>): Api {
  return async (method, path, body) => {
    const req = new Request(`http://forest.internal${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await dispatch(req);
    if (!res) return { status: 404, body: { error: "not found" } };
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: res.status, body: parsed };
  };
}

export function apiError(r: ApiResult): string {
  const err = (r.body as { error?: unknown } | null)?.error;
  return typeof err === "string" ? err : `request failed (HTTP ${r.status})`;
}
