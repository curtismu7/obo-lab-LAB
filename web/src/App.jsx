import React, { useCallback, useEffect, useState } from "react";
import { getCatalog, getInfo, requestModeSwitch, resetServer, runObo, revokeAgent, getTalkTrack } from "./lib/api.js";
import TalkTrackDialog from "./talk-track/TalkTrackDialog.jsx";
import Json from "./components/JsonPane.jsx";
import ShelfLink from "./components/ShelfLink.jsx";
import VerifyMark from "./components/VerifyMark.jsx";
// Opened from Customer Agent LAB (UC16, UC-OBO and UC44 route here): strip + header Back only. This lab is one fixed OBO run with no
// scenario or vertical to preselect, so nothing else changes.
import ReturnLink from "./return-link/ReturnLink.jsx";
import RunTab from "./tabs/RunTab.jsx";
import TopMenu from "./top-menu/TopMenu.jsx";
import ModeModal from "./mode-modal/ModeModal.jsx";

export const TABS = [["run", "Run"], ["wire", "Wire"]];
// The Real-or-mock modal's lines. Real: a run calls the owner's PingOne tenant (steps 2 and 3: client credentials, then the RFC 8693 exchange, both
// on the PingOne auth host) and the owner's downstream URL (steps 5 and 6). The server permits exactly those two non-loopback hosts, only while a run is in flight.
export const MODE_LINES = {
  mock: "SIMULATED: in-process mock issuer, mock exchanger and mock downstream. No tenant, no outbound network: nothing leaves this machine. Tokens are mock and labelled.",
  real: "Your own PingOne tenant. This server sends the Worker credentials and your person token to the PingOne auth host (client credentials, then the token exchange), then the delegated token and your own token to your downstream URL. Only those two non-loopback hosts are reachable, and only during a run. The secret and token bodies stay on the server; the page shows claims and hashes.",
};
const read = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const write = (k, v) => { try { localStorage.setItem(k, v); } catch { /* not remembered */ } };
const tabFromHash = () => { const id = window.location.hash.replace(/^#\/?/, "").split("?")[0]; return TABS.some(([t]) => t === id) ? id : "run"; };
const typing = (t) => !!t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);

export default function App() {
  const [catalog, setCatalog] = useState(null);
  const [info, setInfo] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [tab, setTab] = useState(tabFromHash);
  const [theme, setTheme] = useState(() => (["light", "dark"].includes(read("obol.theme", "")) ? read("obol.theme", "") : "system"));
  const [present, setPresent] = useState(() => read("obol.present", "0") === "1");
  const [talkOpen, setTalkOpen] = useState(false);
  const [talk, setTalk] = useState([]);
  useEffect(() => { getTalkTrack().then((t) => setTalk(t.talkTrack ?? [])).catch(() => {}); }, []);
  const [run, setRun] = useState(null);
  const [attempt, setAttempt] = useState(0); // run attempts since the last mode switch or Reset: the run-observability record is read after each
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [announce, setAnnounce] = useState("");

  const loadAll = useCallback(async () => {
    const [c, i] = await Promise.all([getCatalog(), getInfo()]);
    setCatalog(c); setInfo(i);
  }, []);
  useEffect(() => { loadAll().catch((e) => setLoadError(e.message)); }, [loadAll]);
  useEffect(() => { const on = () => setTab(tabFromHash()); window.addEventListener("hashchange", on); return () => window.removeEventListener("hashchange", on); }, []);
  useEffect(() => { if (theme === "system") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = theme; }, [theme]);
  useEffect(() => { if (present) document.documentElement.dataset.present = "1"; else delete document.documentElement.dataset.present; }, [present]);
  useEffect(() => {
    const on = (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) return;
      if (e.key === "p" || e.key === "P") setPresent((v) => { write("obol.present", v ? "0" : "1"); return !v; });
      else if (e.key === "Escape") setPresent((v) => { if (v) write("obol.present", "0"); return false; });
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);

  const onRun = useCallback(async () => {
    setBusy(true); setError(null);
    try {
      const r = await runObo(info?.source === "real" ? "real" : "mock");
      setRun(r);
      setAnnounce(r.ok ? `Run passed: downstream ${r.downstream.delegatedStatus} for the delegated token, ${r.downstream.inboundStatus} for your own.` : `Run refused at step ${r.failedStep}.`);
    } catch (e) { setError(e.message); }
    setAttempt((n) => n + 1);
    setBusy(false);
  }, [info?.source]);

  const onMode = useCallback(async (next) => {
    try {
      const r = await requestModeSwitch(next);
      setInfo(r);
      setAnnounce(r.message ?? `Mode: ${r.source}.`);
      setRun(null); setAttempt(0);
      const c = await getCatalog(); setCatalog(c); // reload all data after a switch (rule 19)
    } catch (e) { setAnnounce(e.message); }
  }, []);

  const onRevoke = useCallback(async () => {
    await revokeAgent();
    setAnnounce("Agent client revoked. Run again to see the refusal at step 2.");
  }, []);

  // One element for both returns (same key), so the loading return and the loaded return never remount it. Until /api/info answers it shows nothing (mode null).
  const modeModal = <ModeModal key="mode-modal" mode={info ? (info.source === "real" ? "real" : "mock") : null} lines={MODE_LINES} storageKey="obol-mode" />;

  if (loadError || !catalog) {
    return (
      <>
        <a className="skip" href="#main">Skip to content</a>
        <main className="page" id="main" tabIndex={-1}>
          {loadError ? <p className="alert" role="alert">Could not reach the lab server: {loadError}</p> : <p className="muted" role="status">Loading the delegation lab...</p>}
        </main>
        {modeModal}
      </>
    );
  }

  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className="shell-bar">
        <span className="shell-brand">
          <span className="shell-logo" aria-hidden="true">OBO</span>
          <h1>OBO Delegation Inspector LAB</h1>
          {info?.source === "real"
            ? <span className="shell-badge shell-badge--real" data-testid="mode-badge">Real<span className="sr-only">: runs call your own PingOne tenant and your downstream URL</span></span>
            : <span className="shell-badge" data-testid="mode-badge">Mock<span className="sr-only">: in-process mock issuer, exchanger and downstream, nothing leaves this machine</span></span>}
        </span>
        <nav className="shell-nav" aria-label="Tabs">
          {TABS.map(([id, label]) => <a key={id} href={`#/${id}`} aria-current={tab === id ? "page" : undefined}>{label}</a>)}
        </nav>
        <TopMenu
          postman={{ repo: "curtismu7/obo-lab-LAB", slug: "obo-lab" }}
          mode={{ value: info?.source === "real" ? "real" : "mock", onChange: onMode, realAvailable: info ? info.realAvailable === true : null, realHint: info && info.realAvailable !== true ? info.realReason : undefined }}
          theme={{ value: theme === "system" ? "auto" : theme, onChange: (v) => { setTheme(v === "auto" ? "system" : v); write("obol.theme", v === "auto" ? "system" : v); } }}
          present={{ active: present, onToggle: () => setPresent((v) => { write("obol.present", v ? "0" : "1"); return !v; }) }}
          talkTrack={{ active: talkOpen, onToggle: () => setTalkOpen((v) => !v) }}
          help={{ href: "https://github.com/curtismu7/obo-lab-LAB#readme" }}
          version={info?.version || null}
          onReset={async () => { await resetServer(); setRun(null); setAttempt(0); setAnnounce("Reset."); }}
        >
          <ShelfLink />
          <VerifyMark id="obo-lab" />
          <ReturnLink app="obo-lab" variant="header" />
        </TopMenu>
      </header>
      <main className="page" id="main" tabIndex={-1}>
        <ReturnLink app="obo-lab" />
        {tab === "run"
          ? <RunTab catalog={catalog} run={run} busy={busy} error={error} onRun={onRun} onRevoke={onRevoke} source={info?.source} attempt={attempt} />
          : <WireTab run={run} />}
      </main>
      <footer><p className="muted small">Delegation, not impersonation: sub stays the person, act names the agent, aud and scope narrow. Tokens are one input to enforcement — the act claim is what the downstream checks.</p></footer>
      <div aria-live="polite" className="sr-only">{announce}</div>
      <TalkTrackDialog isOpen={talkOpen} onClose={() => setTalkOpen(false)} talk={talk} />
      {modeModal}

    </>
  );
}

function WireTab({ run }) {
  if (!run) return <p className="muted" role="status">Run once, then this tab shows every request/response shape.</p>;
  return (
    <section aria-label="Wire" className="stack">
      <h3>Token shapes (decoded)</h3>
      {[["Inbound (your token)", run.inbound?.claims], ["Actor (agent client credentials)", run.actor?.claims], ["Delegated (the exchange result)", run.delegated?.claims]].map(([label, claims]) => (
        <div key={label} className="card">
          <h4>{label}</h4>
          {claims === undefined
            ? <p className="muted small">Not minted: this run was refused before this token.</p>
            : <Json value={claims} label={label} testId="wire-json" hot={["sub", "act", "aud", "scope"]} />}
        </div>
      ))}
    </section>
  );
}
