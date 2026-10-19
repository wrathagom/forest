import { render, fireEvent, waitFor } from "@solidjs/testing-library";
import { describe, expect, test, vi, beforeEach } from "vitest";

const fetchMcpConfig = vi.fn();
const saveMcpConfig = vi.fn();
const rotateMcpToken = vi.fn();
const disableMcp = vi.fn();
const fetchMcpKeys = vi.fn();
const createMcpKey = vi.fn();
const revokeMcpKey = vi.fn();
vi.mock("../src/api", () => ({
  fetchMcpKeys: (...a: unknown[]) => fetchMcpKeys(...a),
  createMcpKey: (...a: unknown[]) => createMcpKey(...a),
  revokeMcpKey: (...a: unknown[]) => revokeMcpKey(...a),
  fetchMcpConfig: (...a: unknown[]) => fetchMcpConfig(...a),
  saveMcpConfig: (...a: unknown[]) => saveMcpConfig(...a),
  rotateMcpToken: (...a: unknown[]) => rotateMcpToken(...a),
  disableMcp: (...a: unknown[]) => disableMcp(...a),
}));

import McpSettings from "../src/components/McpSettings";

const off = { enabled: false, tokenHint: null, callbackHosts: [], allowedOrigins: [] };
const button = (c: HTMLElement, re: RegExp) => [...c.querySelectorAll("button")].find((b) => re.test(b.textContent ?? "")) as HTMLButtonElement;

beforeEach(() => {
  fetchMcpConfig.mockReset(); saveMcpConfig.mockReset(); rotateMcpToken.mockReset(); disableMcp.mockReset();
  fetchMcpKeys.mockReset().mockResolvedValue([]); createMcpKey.mockReset(); revokeMcpKey.mockReset();
});

describe("McpSettings", () => {
  test("shows disabled state and the endpoint URL", async () => {
    fetchMcpConfig.mockResolvedValue(off);
    const { container } = render(() => <McpSettings />);
    await waitFor(() => expect(container.textContent).toMatch(/disabled/i));
    expect(container.textContent).toContain(`${location.origin}/mcp`);
  });

  test("generating a token shows it once", async () => {
    fetchMcpConfig.mockResolvedValueOnce(off).mockResolvedValue({ ...off, enabled: true, tokenHint: "••••wxyz" });
    rotateMcpToken.mockResolvedValue({ token: "abc123secretwxyz" });
    const { container } = render(() => <McpSettings />);
    await waitFor(() => expect(button(container, /generate token/i)).toBeTruthy());
    fireEvent.click(button(container, /generate token/i));
    await waitFor(() => expect(container.textContent).toContain("abc123secretwxyz"));
  });

  test("saves allowlists one entry per line", async () => {
    fetchMcpConfig.mockResolvedValue({ ...off, enabled: true, tokenHint: "••••wxyz" });
    saveMcpConfig.mockResolvedValue(undefined);
    const { container } = render(() => <McpSettings />);
    await waitFor(() => expect(container.querySelector("textarea[name=callbackHosts]")).toBeTruthy());
    fireEvent.input(container.querySelector("textarea[name=callbackHosts]")!, { target: { value: "localhost:3000\n\n forest-vm:3000 " } });
    fireEvent.click(button(container, /save/i));
    await waitFor(() => expect(saveMcpConfig).toHaveBeenCalledWith({ callbackHosts: ["localhost:3000", "forest-vm:3000"], allowedOrigins: [] }));
  });

  test("surfaces the server's validation error on save", async () => {
    fetchMcpConfig.mockResolvedValue({ ...off, enabled: true, tokenHint: "••••wxyz" });
    saveMcpConfig.mockRejectedValue(new Error("callbackHosts must be host:port"));
    const { container } = render(() => <McpSettings />);
    await waitFor(() => expect(button(container, /save/i)).toBeTruthy());
    fireEvent.click(button(container, /save/i));
    await waitFor(() => expect(container.textContent).toContain("callbackHosts must be host:port"));
  });

  test("creates a read-only key by default, shows it once, and lists it with its scope", async () => {
    fetchMcpConfig.mockResolvedValue(off);
    const made = { id: "k1", name: "sirdar-reader", scope: "read", hint: "••••wxyz", createdAt: 0 };
    fetchMcpKeys.mockResolvedValueOnce([]).mockResolvedValue([made]);
    createMcpKey.mockResolvedValue({ ...made, key: "forest_read_secretwxyz" });
    const { container } = render(() => <McpSettings />);
    await waitFor(() => expect(container.querySelector("input[name=keyName]")).toBeTruthy());
    fireEvent.input(container.querySelector("input[name=keyName]")!, { target: { value: "sirdar-reader" } });
    await waitFor(() => expect(button(container, /create key/i).disabled).toBe(false));
    fireEvent.click(button(container, /create key/i));
    await waitFor(() => expect(container.textContent).toContain("forest_read_secretwxyz"));
    expect(createMcpKey).toHaveBeenCalledWith("sirdar-reader", "read");
    const row = [...container.querySelectorAll("tbody tr")].map((r) => r.textContent);
    expect(row[0]).toContain("sirdar-reader");
    expect(row[0]).toContain("read");
  });

  test("revoking a key removes it from the list", async () => {
    fetchMcpConfig.mockResolvedValue(off);
    fetchMcpKeys.mockResolvedValueOnce([{ id: "k1", name: "old", scope: "full", hint: "••••abcd", createdAt: 0 }]).mockResolvedValue([]);
    revokeMcpKey.mockResolvedValue(undefined);
    const { container } = render(() => <McpSettings />);
    await waitFor(() => expect(button(container, /revoke/i)).toBeTruthy());
    fireEvent.click(button(container, /revoke/i));
    await waitFor(() => expect(container.querySelector("tbody")).toBeNull());
    expect(revokeMcpKey).toHaveBeenCalledWith("k1");
  });
});
