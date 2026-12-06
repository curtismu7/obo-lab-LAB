import { test, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import React from "react";
import fs from "node:fs";
import path from "node:path";
import App, { MODE_LINES } from "../App.jsx";
import { runObo, requestModeSwitch, getInfo } from "../lib/api.js";
import { setJsonView } from "../components/JsonPane.jsx";
import { AIRLINE, findRetiredNames } from "../../../server/src/brand/airlineBrand.js";

vi.mock("../lib/api.js", () => ({
  getTalkTrack: vi.fn(async () => ({ talkTrack: [] })),
  requestModeSwitch: vi.fn(async (source) => ({ source, realAvailable: false, realReason: "Set PINGONE_* in ~/Development/.env", banner: "B" })),
  getCatalog: vi.fn(async () => ({
    banner: "B", source: "mock",
    persona: { sub: "user.0042", clientId: "web-booking", inboundScope: "openid profile booking:read" },
    agent: { clientId: "passenger-chat-agent" }, exchanger: { clientId: "token-exchanger" },
    downstream: { aud: "https://api.downstream.invalid", acceptedScope: "booking:read refund:write" },
    story: { vertical: "airlines", brand: AIRLINE.name, captureStory: "Emma Hartley asks passenger-chat-agent to check a booking." },
    steps: 7,
  })),
  getInfo: vi.fn(async () => ({ source: "mock", realAvailable: false, realReason: "Set PINGONE_*", banner: "B" })),
  resetServer: vi.fn(async () => ({ ok: true })),
  runObo: vi.fn(),
  revokeAgent: vi.fn(async () => ({ ok: true })),
  decodeToken: vi.fn(),
  getRunObservability: vi.fn(async () => ({ record: null, message: "No run yet in Mock mode in this workspace: run the demo." })),
}));

beforeEach(() => { window.location.hash = ""; setJsonView("form"); });

const GOOD_RUN = {
  ok: true, source: "mock",
  inbound: { claims: { sub: "user.0042", scope: "openid profile booking:read refund:write" } },
  actor: { claims: { sub: "passenger-chat-agent" } },
  delegated: { claims: { sub: "user.0042", act: { sub: "passenger-chat-agent" }, scope: "booking:read refund:write" } },
  downstream: { delegatedStatus: 200, inboundStatus: 401, inboundWhy: "no act claim: a token that is not delegated does not name an agent" },
  delta: { subSame: true, audSame: true, scopeNarrowed: true, actAdded: true },
  leak: false,
};

test("run renders the seven steps, the diff table, and the downstream refusal", async () => {
  runObo.mockResolvedValueOnce(GOOD_RUN);
  const user = userEvent.setup();
  render(<App />);
  await screen.findByTestId("obo-run");
  await user.click(screen.getByTestId("obo-run"));
  await waitFor(() => expect(screen.getByTestId("steps")).toBeTruthy());
  expect(screen.getByTestId("downstream-delegated")).toHaveTextContent("200");
  expect(screen.getByTestId("downstream-inbound")).toHaveTextContent("401");
  expect(screen.getByTestId("delta")).toBeTruthy();
});

test("rule 19: the mode control shows Mock pressed; Real disabled with how-to when unconfigured", async () => {
  render(<App />);
  await screen.findByTestId("obo-run");
  expect(screen.getByTestId("mode-mock")).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByTestId("mode-real")).toHaveAttribute("aria-disabled", "true");
});

test("a refused run (revoked agent) shows the step and the reason", async () => {
  runObo.mockResolvedValueOnce({ ok: false, failedStep: 2, error: "the agent's client is revoked; step 2 (client credentials) is refused with invalid_client" });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByTestId("obo-run");
  await user.click(screen.getByTestId("obo-run"));
  await waitFor(() => expect(screen.getByTestId("run-refused")).toBeTruthy());
  expect(screen.getByTestId("run-refused")).toHaveTextContent(/step 2/);
  expect(screen.getByTestId("run-refused")).toHaveTextContent(/invalid_client/);
});

test("the page opens on a MOCK modal that says what is simulated; the old banner paragraph is gone; Got it closes it for the session", async () => {
  const user = userEvent.setup();
  const { unmount } = render(<App />);
  const modal = await screen.findByTestId("mode-modal");
  expect(modal.dataset.mode).toBe("mock");
  expect(modal).toHaveTextContent(/MOCK/);
  expect(modal).toHaveTextContent(/SIMULATED: in-process mock issuer, mock exchanger and mock downstream/);
  expect(modal).toHaveTextContent(/No tenant, no outbound network/);
  expect(MODE_LINES.mock).toMatch(/SIMULATED/);
  await screen.findByTestId("obo-run");
  expect(screen.queryByTestId("banner")).toBeNull();
  expect(document.querySelector("main > p.banner")).toBeNull();
  await user.click(screen.getByTestId("mode-modal-ok"));
  expect(screen.queryByTestId("mode-modal")).toBeNull();
  unmount();
  render(<App />);
  await screen.findByTestId("obo-run");
  expect(screen.queryByTestId("mode-modal")).toBeNull();
});

test("while the lab loads or cannot be reached the modal shows nothing (no mode is claimed before /api/info answers)", async () => {
  const { getCatalog } = await import("../lib/api.js");
  getCatalog.mockRejectedValueOnce(new Error("down"));
  render(<App />);
  await screen.findByRole("alert");
  expect(screen.queryByTestId("mode-modal")).toBeNull();
});

test("a Real lab shows no modal until /api/info answers, then REAL with the Real line (what goes to PingOne and the downstream, what stays on the server)", async () => {
  let release;
  getInfo.mockImplementationOnce(() => new Promise((r) => { release = () => r({ source: "real", realAvailable: true, banner: "B" }); }));
  render(<App />);
  await screen.findByText(/Loading the delegation lab/);
  expect(screen.queryByTestId("mode-modal")).toBeNull();
  release();
  await waitFor(() => expect(screen.getByTestId("mode-modal").dataset.mode).toBe("real"));
  const modal = screen.getByTestId("mode-modal");
  expect(modal).toHaveTextContent(/REAL/);
  expect(modal).toHaveTextContent(/Your own PingOne tenant/);
  expect(modal).toHaveTextContent(/sends the Worker credentials and your person token to the PingOne auth host \(client credentials, then the token exchange\), then the delegated token and your own token to your downstream URL/);
  expect(modal).toHaveTextContent(/Only those two non-loopback hosts are reachable, and only during a run/);
  expect(modal).toHaveTextContent(/The secret and token bodies stay on the server; the page shows claims and hashes/);
  expect(modal).not.toHaveTextContent(/network blocked|cannot reach PingOne|switch to Mock/);
  expect(screen.getByTestId("mode-badge")).toHaveTextContent(/runs call your own PingOne tenant and your downstream URL/);
  expect(screen.getByTestId("mode-badge")).not.toHaveTextContent(/blocks|fails/);
});

test("a run names the mode the page shows, so a Mock page can never start a Real run (the server answers 409 otherwise)", async () => {
  runObo.mockResolvedValue(GOOD_RUN);
  const user = userEvent.setup();
  const { unmount } = render(<App />);
  await screen.findByTestId("obo-run");
  await user.click(screen.getByTestId("obo-run"));
  await waitFor(() => expect(runObo).toHaveBeenLastCalledWith("mock"));
  unmount();
  getInfo.mockResolvedValueOnce({ source: "real", realAvailable: true, banner: "B" });
  render(<App />);
  await waitFor(() => expect(screen.getByTestId("mode-badge")).toHaveTextContent(/Real/));
  await user.click(screen.getByTestId("obo-run"));
  await waitFor(() => expect(runObo).toHaveBeenLastCalledWith("real"));
  runObo.mockReset();
});

test("a Real run does not claim a leak scan it did not run", async () => {
  runObo.mockResolvedValueOnce({ ...GOOD_RUN, source: "real", real: true, leak: false, tokensRedacted: true });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByTestId("obo-run");
  await user.click(screen.getByTestId("obo-run"));
  await waitFor(() => expect(screen.getByTestId("steps")).toBeTruthy());
  expect(screen.getByTestId("steps")).toHaveTextContent(/Leak scan: not performed in Real/);
  expect(screen.getByTestId("steps")).not.toHaveTextContent(/no token in anything a model would see/);
});

test("Wire tab: each token's claims go through the shared JsonPane (Form, then the exact JSON), no scroll cap", async () => {
  runObo.mockResolvedValueOnce(GOOD_RUN);
  const user = userEvent.setup();
  render(<App />);
  await screen.findByTestId("obo-run");
  await user.click(screen.getByTestId("obo-run"));
  await waitFor(() => expect(screen.getByTestId("steps")).toBeTruthy());
  await user.click(screen.getByRole("link", { name: "Wire" }));
  const panes = await screen.findAllByTestId("wire-json");
  expect(panes).toHaveLength(3);
  expect(panes[2]).toHaveTextContent("passenger-chat-agent");          // Form view: label + value per field
  expect(panes[2].tagName).toBe("DIV");
  await user.click(screen.getAllByRole("button", { name: "JSON" })[2]);
  const raw = screen.getAllByTestId("wire-json")[2];
  expect(raw.tagName).toBe("PRE");
  expect(raw).toHaveTextContent('"sub": "user.0042"');            // the JSON text
  expect(raw).toHaveTextContent('"scope": "booking:read refund:write"');
  expect(raw.style.maxHeight).toBe("");
  expect(raw.style.overflow).toBe("");
});

test("Wire tab: a refused run names the tokens that were never minted instead of printing undefined", async () => {
  runObo.mockResolvedValueOnce({ ok: false, failedStep: 2, error: "the agent's client is revoked; step 2 (client credentials) is refused with invalid_client" });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByTestId("obo-run");
  await user.click(screen.getByTestId("obo-run"));
  await waitFor(() => expect(screen.getByTestId("run-refused")).toBeTruthy());
  await user.click(screen.getByRole("link", { name: "Wire" }));
  await waitFor(() => expect(screen.getAllByText(/Not minted/)).toHaveLength(3));
  expect(screen.queryByTestId("wire-json")).toBeNull();
  expect(document.body).not.toHaveTextContent("undefined");
});

test("the live announcement is screen-reader only: it carries the shared sr-only class, which app.css defines", async () => {
  runObo.mockResolvedValueOnce(GOOD_RUN);
  const user = userEvent.setup();
  render(<App />);
  await screen.findByTestId("obo-run");
  await user.click(screen.getByTestId("obo-run"));
  const live = await screen.findByText(/^Run passed: downstream 200/);
  expect(live).toHaveAttribute("aria-live", "polite");
  expect(live).toHaveClass("sr-only");
  expect(live).not.toHaveClass("visually-hidden");
  const css = fs.readFileSync(path.join(process.cwd(), "src", "app.css"), "utf8");
  expect(css).toMatch(/\.sr-only\s*\{[^}]*clip:/);
});

test("the lab version from /api/info reaches the TopMenu version button, and stays after a mode switch", async () => {
  getInfo.mockResolvedValueOnce({ source: "mock", realAvailable: true, banner: "B", version: "9.8.7" });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByTestId("obo-run");
  expect(await screen.findByTestId("version")).toHaveTextContent("9.8.7");
  requestModeSwitch.mockResolvedValueOnce({ source: "real", realAvailable: true, banner: "REAL B", version: "9.8.7" });
  await user.click(screen.getByTestId("mode-real"));
  await waitFor(() => expect(screen.getByTestId("mode-modal").dataset.mode).toBe("real"));
  expect(screen.getByTestId("version")).toHaveTextContent("9.8.7");
});

test("the default story names the shared airline and no other brand", async () => {
  render(<App />);
  const story = await screen.findByTestId("story");
  expect(story).toHaveTextContent(AIRLINE.name);
  expect(story).toHaveTextContent("Emma Hartley asks passenger-chat-agent to check a booking.");
  expect(findRetiredNames(document.body.textContent)).toEqual([]);
  expect(document.body.textContent).not.toMatch(/Fabrikam|Northwind|Contoso|Meridian|bank|checking|transfer|balance/i);
});
