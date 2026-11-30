// Real mode: your own PingOne tenant, owner-configured. Reads the shared ~/Development/.env:
//   PINGONE_ENVIRONMENT_ID, PINGONE_WORKER_CLIENT_ID (or PINGONE_WORKER_ID), PINGONE_WORKER_CLIENT_SECRET,
//   OBO_LAB_PERSON_TOKEN for the subject (otherwise Real mode refuses: agents never sign a person in),
//   OBO_LAB_AUDIENCE, OBO_LAB_DOWNSTREAM, optional OBO_LAB_SCOPE / OBO_LAB_AGENT_SCOPE, and optional PINGONE_AUTH_HOST
//   (the region's auth host, default auth.pingone.com; auth.pingone.eu, .asia, .ca, .com.au or .sg for a tenant there; nothing else is
//   accepted except a loopback host[:port] for tests, so the Worker secret and person token can only be sent to a PingOne auth host).
//   Tokens stay server-side; the page only shows the caller's OWN tokens, and the worker secret is write-only: masked as sha256/8, never returned.
// Wire (identical to AI-DEMO2's BFF):
//   1. POST /as/token client_credentials for the agent's actor token
//   2. POST /as/token grant_type=token-exchange subject_token=<person> actor_token=<agent>
//      requested_token_type=urn:ietf:params:oauth:token-type:access_token
//      audience=<OBO_LAB_AUDIENCE> scope=<OBO_LAB_SCOPE>
//   3. GET <OBO_LAB_DOWNSTREAM> with each token; the downstream must accept the delegated and refuse the subject's own.
// Network: the netguard refuses every non-loopback host. A Real run takes a counted netguard permit for exactly two hosts, the PingOne
// auth host and the host of OBO_LAB_DOWNSTREAM, holds it only around those calls and releases it in a finally (also on failure). Mock never takes one.
// Redirects are never followed (redirect: 'manual'): a 3xx is the answer, so a body is never resent to another origin and a redirect cannot
// probe loopback. Every call also has a timeout (FETCH_TIMEOUT_MS) so a hung host cannot hold the permit for minutes.
import { loadSharedEnv } from './env.js';
import { isLoopbackHost } from './safety.js';
import { permitHost } from './netguard.js';
import crypto from 'node:crypto';

const sha8 = (t) => (t ? `sha256 ${crypto.createHash('sha256').update(t).digest('hex').slice(0, 8)} (hash only)` : '-');

export const DEFAULT_AUTH_HOST = 'auth.pingone.com';
// The PingOne regions (AI-DEMO2/pingone/pingone-api-calls/SKILL.md, Regions): com, eu, ca, asia, com.au, sg.
export const AUTH_HOST_RE = /^auth\.pingone\.(com|eu|asia|ca|com\.au|sg)$/i;
export const FETCH_TIMEOUT_MS = 15000;
const HOST_PORT = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(:\d{1,5})?$/i;
const ENV_ID = /^[A-Za-z0-9-]{1,64}$/;

// The Real settings, checked once, with the outcome the rest of the module acts on. `problems` names settings, never values.
// `hosts` are the non-loopback host names a Real run may reach (and no others): the auth host and the downstream's host.
function readSettings(env) {
  const e = { ...env, ...loadSharedEnv() };
  const problems = [];
  const envId = e.PINGONE_ENVIRONMENT_ID;
  const clientId = e.PINGONE_WORKER_CLIENT_ID || e.PINGONE_WORKER_ID;
  const secret = e.PINGONE_WORKER_CLIENT_SECRET || e.PINGONE_WORKER_SECRET;
  const personToken = e.OBO_LAB_PERSON_TOKEN;
  const audience = e.OBO_LAB_AUDIENCE;
  if (!envId || !ENV_ID.test(envId)) problems.push('PINGONE_ENVIRONMENT_ID');
  if (!clientId) problems.push('PINGONE_WORKER_CLIENT_ID');
  if (!secret) problems.push('PINGONE_WORKER_CLIENT_SECRET');
  if (!personToken) problems.push('OBO_LAB_PERSON_TOKEN');
  if (!audience) problems.push('OBO_LAB_AUDIENCE');
  let authUrl = null;
  const authHost = String(e.PINGONE_AUTH_HOST || DEFAULT_AUTH_HOST).trim();
  try {
    if (!HOST_PORT.test(authHost)) throw new Error('shape');
    if (!AUTH_HOST_RE.test(authHost) && !isLoopbackHost(authHost.replace(/:\d+$/, ''))) throw new Error('not a PingOne auth host');
    authUrl = new URL(`${isLoopbackHost(authHost.replace(/:\d+$/, '')) ? 'http' : 'https'}://${authHost}`);
  } catch { problems.push('PINGONE_AUTH_HOST'); }
  let downstreamUrl = null;
  try {
    const u = new URL(String(e.OBO_LAB_DOWNSTREAM ?? ''));
    if (u.username || u.password || !(u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname)))) throw new Error('shape');
    downstreamUrl = u;
  } catch { problems.push('OBO_LAB_DOWNSTREAM'); }
  const hosts = problems.length ? [] : [...new Set([authUrl.hostname, downstreamUrl.hostname].filter((h) => !isLoopbackHost(h)))];
  return {
    ok: problems.length === 0, problems, hosts,
    envId, clientId, secret, personToken, audience, scope: e.OBO_LAB_SCOPE || 'checking:read transfer:write', agentScope: e.OBO_LAB_AGENT_SCOPE || 'agent:identity',
    tokenUrl: authUrl && `${authUrl.origin}/${envId}/as/token`, downstream: downstreamUrl && downstreamUrl.href,
  };
}

// True only when every Real setting is present and well-formed (this is what /api/info reports as realAvailable).
export function realConfigured(env = process.env) { return readSettings(env).ok; }
// The non-loopback hosts a Real run is allowed to reach, from the same settings the run uses; [] when the settings are incomplete.
export function realHosts(env = process.env) { return readSettings(env).hosts; }

export const NO_REAL = 'Real mode is not configured. Set PINGONE_ENVIRONMENT_ID, the Worker app client id + secret, OBO_LAB_PERSON_TOKEN (a real person access token from your own sign-in), OBO_LAB_AUDIENCE and OBO_LAB_DOWNSTREAM (https, or http on loopback) in ~/Development/.env, optionally OBO_LAB_SCOPE and PINGONE_AUTH_HOST (default auth.pingone.com; use auth.pingone.eu, .asia, .ca, .com.au or .sg for a tenant in that region; any other host is refused). Then restart the lab. Agents never sign a person in; the owner supplies the subject token.';

const form = (obj) => new URLSearchParams(obj).toString();
const decode = (t) => { try { return JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8')); } catch { return null; } };
// What the downstream's body says, never the body itself: did it parse as a JSON object, and does it carry an error (a top-level error,
// an isError flag or a JSON-RPC result flagged isError)? A 200 with an error body is not an accepted call.
const replyShape = (b) => (b && typeof b === 'object' && !Array.isArray(b)
  ? { parsed: true, bodyError: (b.error !== undefined && b.error !== null) || b.isError === true || b.result?.isError === true }
  : { parsed: false, bodyError: false });

// `onAnswer` (optional) is told what PingOne or the downstream answered, step by step: the status (null when the call did not complete),
// the OAuth error code, the decoded claims of a token the lab received and, for the downstream, whether the answer was redirected and what
// shape its body had. Never a token body, never the error text. The run-observability record is built from these.
const isRedirect = (status) => status >= 300 && status < 400;

async function tokenEndpoint(tokenUrl, body, key, { fetchFn = fetch, onAnswer, step, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  let r; let j;
  try {
    r = await fetchFn(tokenUrl, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${Buffer.from(key).toString('base64')}` }, body: form(body),
      redirect: 'manual', signal,
    });
    j = await r.json().catch(() => ({}));
    signal.throwIfAborted(); // a body that stalls past the timeout is a failed call, not an empty answer
  } catch (e) { onAnswer?.({ step, status: null }); throw e; }
  onAnswer?.({ step, status: r.status, error: j.error, claims: r.ok ? decode(j.access_token) : null });
  if (!r.ok) throw new Error(`PingOne token endpoint answered HTTP ${r.status}${isRedirect(r.status) ? ' (a redirect, not followed)' : ''}: ${j.error ?? ''} ${j.error_description ?? ''}`.trim());
  return j;
}

export async function realRun({ fetchFn = fetch, env = process.env, onAnswer, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const c = readSettings(env);
  if (!c.ok) throw new Error(`Real mode is missing or has a malformed setting: ${c.problems.join(', ')} (see ~/Development/.env)`);
  // The door for exactly these hosts is open for this run's calls and shut again after them, whatever happens.
  const releases = c.hosts.map(permitHost);
  try { return await runReal(c, { fetchFn, onAnswer, timeoutMs }); } finally { for (const release of releases) release(); }
}

async function runReal(c, { fetchFn, onAnswer, timeoutMs }) {
  const key = `${c.clientId}:${c.secret}`;
  const { personToken, audience, scope, downstream } = c;
  // step 2: agent identity (client credentials)
  const cc = await tokenEndpoint(c.tokenUrl, { grant_type: 'client_credentials', scope: c.agentScope }, key, { fetchFn, onAnswer, step: 'actor', timeoutMs });
  // step 3: the exchange
  const xchg = await tokenEndpoint(c.tokenUrl, {
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token: personToken, subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    actor_token: cc.access_token, actor_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    audience, scope,
  }, key, { fetchFn, onAnswer, step: 'exchange', timeoutMs });
  // step 5/6: the downstream accepts the delegated and refuses the person's own
  const call = async (token, step) => {
    const signal = AbortSignal.timeout(timeoutMs);
    let r; let body;
    try {
      r = await fetchFn(downstream, { headers: { authorization: `Bearer ${token}` }, redirect: 'manual', signal });
      body = await r.json().catch(() => undefined);
      signal.throwIfAborted();
    } catch (e) { onAnswer?.({ step, status: null }); throw e; }
    // A 3xx is never followed: it is reported as a redirected answer, which the run record does not read as a decision.
    onAnswer?.({ step, status: r.status, redirected: r.redirected === true || isRedirect(r.status), ...replyShape(body) });
    return r.status;
  };
  const delegatedStatus = await call(xchg.access_token, 'downstream-delegated');
  const inboundStatus = await call(personToken, 'downstream-own');
  const d = decode(xchg.access_token) ?? {};
  const i = decode(personToken) ?? {};
  return {
    ok: true, real: true, at: new Date().toISOString(),
    inbound: { claims: i, sha: sha8(personToken) },
    actor: { claims: decode(cc.access_token) ?? {}, sha: sha8(cc.access_token) },
    delegated: { claims: d, sha: sha8(xchg.access_token) },
    downstream: { delegatedStatus, inboundStatus },
    delta: {
      subSame: d.sub === i.sub, audSame: JSON.stringify(d.aud) === JSON.stringify(i.aud),
      scopeNarrowed: String(d.scope ?? '').split(' ').every((s) => String(i.scope ?? '').includes(s)) && d.scope !== i.scope,
      actAdded: Boolean(d.act),
    },
    leak: false,
    tokensRedacted: true,
  };
}
