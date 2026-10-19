import { createSignal, Show, onMount } from "solid-js";
import { fetchMcpConfig, saveMcpConfig, rotateMcpToken, disableMcp, type McpConfigView } from "../api";
import McpKeys from "./McpKeys";

const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);

/** Settings → Integrations → MCP: the token Sirdar authenticates with, named API keys, and the allowlists. */
export default function McpSettings() {
  const [cfg, setCfg] = createSignal<McpConfigView | null>(null);
  const [freshToken, setFreshToken] = createSignal<string | null>(null);
  const [hosts, setHosts] = createSignal("");
  const [origins, setOrigins] = createSignal("");
  const [error, setError] = createSignal<string | null>(null);
  const [saved, setSaved] = createSignal(false);
  const [busy, setBusy] = createSignal(false);

  const load = async () => {
    try {
      const c = await fetchMcpConfig();
      setCfg(c);
      setHosts(c.callbackHosts.join("\n"));
      setOrigins(c.allowedOrigins.join("\n"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  onMount(load);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try { await fn(); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };

  return (
    <section style={{ "margin-top": "1.5rem" }}>
      <h2>MCP (Sirdar)</h2>
      <Show when={cfg()} fallback={<p>{error() ?? "Loading…"}</p>}>
        {(c) => (
          <div style={{ display: "flex", "flex-direction": "column", gap: "0.6rem", "max-width": "40rem" }}>
            <p>
              Endpoint: <code>{`${location.origin}/mcp`}</code> — full-access token {c().enabled ? `enabled (${c().tokenHint})` : "disabled"}
            </p>
            <Show when={freshToken()}>
              <p style={{ color: "var(--ok)" }}>
                Copy this token into Sirdar's MCP header as <code>Authorization: Bearer …</code>. It won't be shown again:
                <br /><code>{freshToken()}</code>
              </p>
            </Show>
            <div style={{ display: "flex", gap: "0.4rem", "align-items": "center", "flex-wrap": "wrap" }}>
              <button type="button" disabled={busy()} onClick={() => run(async () => { setFreshToken((await rotateMcpToken()).token); await load(); })}>
                {c().enabled ? "Rotate token" : "Generate token"}
              </button>
              <Show when={c().enabled}>
                <button type="button" disabled={busy()} onClick={() => run(async () => { await disableMcp(); setFreshToken(null); await load(); })}>
                  Disable token
                </button>
              </Show>
            </div>
            <label>
              Callback hosts (bare <code>host:port</code>, e.g. <code>forest-vm:52810</code>; one per line)
              <textarea name="callbackHosts" rows="3" style={{ width: "100%" }} value={hosts()} onInput={(e) => setHosts(e.currentTarget.value)} />
            </label>
            <label>
              Allowed browser origins (exact origins, e.g. <code>http://forest-vm:52810</code>; one per line; usually empty)
              <textarea name="allowedOrigins" rows="3" style={{ width: "100%" }} value={origins()} onInput={(e) => setOrigins(e.currentTarget.value)} />
            </label>
            <div style={{ display: "flex", gap: "0.4rem", "align-items": "center" }}>
              <button type="button" disabled={busy()} onClick={() => run(async () => {
                await saveMcpConfig({ callbackHosts: lines(hosts()), allowedOrigins: lines(origins()) });
                setSaved(true);
              })}>
                Save
              </button>
              <Show when={saved()}><span style={{ color: "var(--ok)" }}>Saved</span></Show>
            </div>
            <Show when={error()}><p style={{ color: "var(--error)" }}>{error()}</p></Show>
            <McpKeys />
          </div>
        )}
      </Show>
    </section>
  );
}
