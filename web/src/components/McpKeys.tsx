import { createSignal, For, Show, onMount } from "solid-js";
import { fetchMcpKeys, createMcpKey, revokeMcpKey, type McpKeyScope, type McpKeyView } from "../api";

/**
 * Named /mcp API keys. A read key only sees the read-only tools, for agents that
 * read untrusted text (transcripts, commit messages) and shouldn't hold write tools.
 */
export default function McpKeys() {
  const [keys, setKeys] = createSignal<McpKeyView[] | null>(null);
  const [name, setName] = createSignal("");
  const [scope, setScope] = createSignal<McpKeyScope>("read");
  const [fresh, setFresh] = createSignal<{ name: string; key: string } | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await fn(); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };
  const load = () => run(async () => setKeys(await fetchMcpKeys()));
  onMount(load);

  const create = () => run(async () => {
    const k = await createMcpKey(name().trim(), scope());
    setFresh({ name: k.name, key: k.key });
    setName("");
    setKeys(await fetchMcpKeys());
  });

  return (
    <div style={{ display: "flex", "flex-direction": "column", gap: "0.6rem" }}>
      <h3 style={{ margin: "0.6rem 0 0" }}>API keys</h3>
      <p style={{ margin: 0 }}>
        Named keys for <code>/mcp</code>. A <strong>read</strong> key only gets the read tools (projects, git, sessions, tasks);
        write tools are hidden and refused. Give agents that read untrusted text a read key.
      </p>
      <Show when={fresh()}>
        {(f) => (
          <p style={{ color: "var(--ok)" }}>
            Key "{f().name}" — use it as <code>Authorization: Bearer …</code>. It won't be shown again:
            <br /><code>{f().key}</code>
          </p>
        )}
      </Show>
      <Show when={keys()?.length}>
        <table>
          <thead><tr><th align="left">Name</th><th align="left">Scope</th><th align="left">Key</th><th align="left">Created</th><th /></tr></thead>
          <tbody>
            <For each={keys()}>
              {(k) => (
                <tr>
                  <td>{k.name}</td>
                  <td>{k.scope}</td>
                  <td><code>{k.hint}</code></td>
                  <td>{new Date(k.createdAt).toLocaleDateString()}</td>
                  <td>
                    <button type="button" disabled={busy()} onClick={() => run(async () => { await revokeMcpKey(k.id); setKeys(await fetchMcpKeys()); })}>
                      Revoke
                    </button>
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </Show>
      <div style={{ display: "flex", gap: "0.4rem", "align-items": "center", "flex-wrap": "wrap" }}>
        <input name="keyName" placeholder="Key name, e.g. sirdar-reader" value={name()} onInput={(e) => setName(e.currentTarget.value)} />
        <select name="keyScope" value={scope()} onChange={(e) => setScope(e.currentTarget.value as McpKeyScope)}>
          <option value="read">read-only</option>
          <option value="full">full</option>
        </select>
        <button type="button" disabled={busy() || !name().trim()} onClick={create}>Create key</button>
      </div>
      <Show when={error()}><p style={{ color: "var(--error)" }}>{error()}</p></Show>
    </div>
  );
}
