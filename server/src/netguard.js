// Runtime netguard: zero real outbound by default. Every non-loopback socket, DNS lookup, fetch and UDP send is refused and recorded.
// The mock authorization server is in-process, so Mock has no reason to leave the machine and never takes a permit.
// The one exception is a Real run: realPingOne.js takes a counted permitHost(host) for exactly the hosts its settings name (the PingOne
// auth host and the owner's downstream) and releases it in a finally, so the door is shut again after every Real run, failure included.
import dns from 'node:dns';
import net from 'node:net';
import dgram from 'node:dgram';
import { isLoopbackHost } from './safety.js';

let active = null;
const permits = new Map(); // host name (lower-case, no port) -> permits held; empty unless a Real run is in flight
const keyOf = (h) => String(h).toLowerCase().replace(/^\[|\]$/g, '');
const hostOk = (h) => isLoopbackHost(h) || (permits.get(keyOf(h)) || 0) > 0;

// Allow one named host until the returned release() is called (loopback is always allowed). Permits are counted, so overlapping runs do not close each other's door.
export function permitHost(host) {
  const k = keyOf(host);
  permits.set(k, (permits.get(k) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (permits.get(k) || 1) - 1;
    if (n <= 0) permits.delete(k); else permits.set(k, n);
  };
}
export const permittedHosts = () => [...permits.keys()];

export function installNetguard() {
  if (active) return active;
  const attempts = [];
  const real = {
    connect: net.Socket.prototype.connect, lookup: dns.lookup, fetch: globalThis.fetch, send: dgram.Socket.prototype.send, udpConnect: dgram.Socket.prototype.connect,
    plookup: dns.promises.lookup,
  };
  // Every resolver entry point that can reach a real name server: dns.resolve*, dns.promises.resolve*, and Resolver instances.
  const RESOLVERS = ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse'];
  const savedResolvers = [];
  const blockedResolver = (label, name, target) => function guardedResolve(host, ...rest) {
    const h = String(host);
    if (isLoopbackHost(h)) return target.apply(this, [host, ...rest]); // a permit does not open the name servers: fetch needs lookup only
    attempts.push(`dns:${h}`);
    const err = new Error(`network blocked: ${h}`);
    const cb = rest.find((r) => typeof r === 'function');
    if (label === 'cb') { if (cb) return cb(err); throw err; }
    return Promise.reject(err);
  };
  for (const [label, holder] of [['cb', dns], ['promise', dns.promises], ['cb', dns.Resolver.prototype], ['promise', dns.promises.Resolver.prototype]]) {
    for (const name of RESOLVERS) {
      if (typeof holder[name] !== 'function') continue;
      const orig = holder[name];
      savedResolvers.push([holder, name, orig]);
      holder[name] = blockedResolver(label, name, orig);
    }
  }
  const hostOf = (rawArgs) => {
    // Node's net.connect hands socket.connect() a normalized ARRAY [options, cb] as the first argument; unwrap it.
    const args = Array.isArray(rawArgs[0]) ? rawArgs[0] : rawArgs;
    const a = args[0];
    if (a && typeof a === 'object' && !Array.isArray(a)) return a.path ? 'unix-socket' : (a.host || 'localhost');
    if (typeof a === 'string' && Number.isNaN(Number(a))) return 'unix-socket';
    return typeof args[1] === 'string' ? args[1] : 'localhost';
  };
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const host = hostOf(args);
    if (!hostOk(host)) { attempts.push(`socket:${host}`); throw new Error(`network blocked: ${host}`); }
    return real.connect.apply(this, args);
  };
  dns.lookup = function guardedLookup(host, ...rest) {
    // listen() resolves its bind address through lookup. A wildcard bind (the container's OBOL_BIND=0.0.0.0) is not outbound,
    // and connecting to it is still refused by the socket guard above, so only the lookup is allowed.
    if (!hostOk(host) && host !== '0.0.0.0' && host !== '::') {
      attempts.push(`dns:${host}`);
      const cb = rest.find((r) => typeof r === 'function');
      return cb?.(new Error(`network blocked: ${host}`));
    }
    return real.lookup.call(dns, host, ...rest);
  };
  dns.promises.lookup = async function guardedPromiseLookup(host, ...rest) {
    if (!hostOk(host) && host !== '0.0.0.0' && host !== '::') { attempts.push(`dns:${host}`); throw new Error(`network blocked: ${host}`); }
    return real.plookup.call(dns.promises, host, ...rest);
  };
  globalThis.fetch = async function guardedFetch(input, init) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!hostOk(url.hostname)) { attempts.push(`fetch:${url.hostname}`); throw new Error(`network blocked: ${url.hostname}`); }
    return real.fetch(input, init);
  };
  dgram.Socket.prototype.send = function guardedSend(...args) {
    // send(msg, [offset, length,] port [, address] [, cb]): the message is args[0] and is never the address.
    const rest = args.slice(1);
    const addr = typeof rest[1] === 'number' ? rest[3] : rest[1];
    // No address means Node's own loopback default (an unconnected socket); a non-string, non-function address is refused.
    const ok = addr === undefined || typeof addr === 'function' || (typeof addr === 'string' && isLoopbackHost(addr));
    if (!ok) { attempts.push(`udp:${addr}`); throw new Error(`network blocked: ${addr}`); }
    return real.send.apply(this, args);
  };
  dgram.Socket.prototype.connect = function guardedUdpConnect(port, address, cb) {
    // connect(port [, address] [, cb]): a connected UDP socket sends to its peer, so the peer is checked here. No address means Node's loopback default.
    const addr = typeof address === 'function' ? undefined : address;
    const ok = addr === undefined || (typeof addr === 'string' && isLoopbackHost(addr));
    if (!ok) { attempts.push(`udp-connect:${addr}`); throw new Error(`network blocked: ${addr}`); }
    return real.udpConnect.call(this, port, address, cb);
  };
  active = {
    attempts,
    restore() {
      for (const [holder, name, orig] of savedResolvers) holder[name] = orig;
      dns.promises.lookup = real.plookup;
      net.Socket.prototype.connect = real.connect; dns.lookup = real.lookup; globalThis.fetch = real.fetch; dgram.Socket.prototype.send = real.send; dgram.Socket.prototype.connect = real.udpConnect;
      active = null;
    },
  };
  return active;
}

// Proves the guard works by trying to leave and checking that every attempt is refused and recorded.
// Installs the guard if it is not already on. Returns { ok, blocked, detail }. Never touches the network: the guard throws first.
const SELF_TEST_TARGETS = ['self-test.invalid', ['192', '0', '2', '1'].join('.')];
export async function netguardSelfTest() {
  const guard = installNetguard();
  const before = guard.attempts.length;
  const tried = [];
  const refused = async (label, fn) => { try { await fn(); tried.push(`${label}: NOT blocked`); } catch (e) { tried.push(/network blocked/.test(e.message) ? `${label}: blocked` : `${label}: failed differently (${e.message})`); } };
  await refused('fetch', () => fetch('http://self-test.invalid/', { signal: AbortSignal.timeout(2000) }));
  await refused('socket', () => new Promise((_, rej) => { const s = new net.Socket(); s.on('error', rej); try { s.connect(80, 'self-test.invalid'); } catch (e) { rej(e); } }));
  await refused('socket-ip', () => new Promise((_, rej) => { try { const s = net.connect({ host: ['192', '0', '2', '1'].join('.'), port: 80 }); s.on('error', rej); } catch (e) { rej(e); } }));
  await refused('dns', () => new Promise((res, rej) => dns.lookup('self-test.invalid', (e) => (e ? rej(e) : res()))));
  await refused('dns-resolve', () => dns.promises.resolve4('self-test.invalid'));
  await refused('udp', () => { const s = dgram.createSocket('udp4'); try { s.send('x', 9, 'self-test.invalid'); } finally { s.close(); } });
  await refused('udp-connect', () => { const s = dgram.createSocket('udp4'); try { s.connect(9, 'self-test.invalid'); } finally { s.close(); } });
  // Remove only this self-test's own entries (its two made-up targets). A Real run's refused attempt recorded while the self-test ran is a
  // real attempt: it neither fails the self-test nor is erased.
  let blocked = 0;
  for (let i = guard.attempts.length - 1; i >= before; i -= 1) {
    if (SELF_TEST_TARGETS.some((t) => guard.attempts[i].endsWith(`:${t}`))) { guard.attempts.splice(i, 1); blocked += 1; }
  }
  return { ok: tried.every((t) => t.endsWith(': blocked')) && blocked >= 7, blocked, detail: tried.join('; ') };
}
