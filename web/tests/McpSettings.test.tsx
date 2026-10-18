import { render, fireEvent, waitFor } from "@solidjs/testing-library";
import { describe, expect, test, vi, beforeEach } from "vitest";

const fetchMcpConfig = vi.fn();
const saveMcpConfig = vi.fn();
const rotateMcpToken = vi.fn();
const disableMcp = vi.fn();
vi.mock("../src/api", () => ({
  fetchMcpConfig: (...a: unknown[]) => fetchMcpConfig(...a),
  saveMcpConfig: (...a: unknown[]) => saveMcpConfig(...a),
  rotateMcpToken: (...a: unknown[]) => rotateMcpToken(...a),
  disableMcp: (...a: unknown[]) => disableMcp(...a),
}));

import McpSettings from "../src/components/McpSettings";

const off = { enabled: false, tokenHint: null, callbackHosts: [], allowedOrigins: [] };
const button = (c: HTMLElement, re: RegExp) => [...c.querySelectorAll("button")].find((b) => re.test(b.textContent ?? "")) as HTMLButtonElement;

beforeEach(() => { fetchMcpConfig.mockReset(); saveMcpConfig.mockReset(); rotateMcpToken.mockReset(); disableMcp.mockReset(); });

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
});
