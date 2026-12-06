// The shared airline is the default story (vertical `airlines`). The older packs stay selectable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { createApp } from '../src/app.js';
import { createMode } from '../src/mode.js';
import { cast, storyOf, verticalIds, DEFAULT_VERTICAL } from '../src/cast.js';
import { renderTalkTrackMarkdown } from '../src/talkTrack.js';
import { AIRLINE, flightNumber, findRetiredNames } from '../src/brand/airlineBrand.js';

const RETIRED = ['Fabrikam', 'Northwind', 'Contoso', 'Harbor', 'Vellum', 'Meridian Air', 'Meridian Journeys', 'Skyline Air', 'Tessera Travel', 'Alex Person', 'personal-agent', 'web-banking'];
const BANKING_WORDS = /\b(bank|banking|checking|transfer|balance)\b/i;

async function withConfig(content, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obo-cast-'));
  const file = path.join(dir, 'customer.config.json');
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  const prev = process.env.CUSTOMER_CONFIG;
  process.env.CUSTOMER_CONFIG = content === null ? path.join(dir, 'missing.json') : file;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.CUSTOMER_CONFIG; else process.env.CUSTOMER_CONFIG = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a fresh run with no config uses the shared airline on the airlines vertical', () => withConfig(null, () => {
  assert.equal(DEFAULT_VERTICAL, 'airlines');
  assert.equal(verticalIds()[0], 'airlines');
  const c = cast();
  assert.deepEqual([c.vertical, c.brand, c.personName, c.agentId, c.host, c.downstream], ['airlines', AIRLINE.name, 'Emma Hartley', 'passenger-chat-agent', AIRLINE.host, `https://api.${AIRLINE.emailDomain}`]);
  assert.match(storyOf().captureStory, /^Emma Hartley asks passenger-chat-agent to check a booking\./);
}));

test('the whole airline run (catalog, run, talk track, run record) carries no retired name and no banking wording', () => withConfig(null, async () => {
  const app = createApp({ mode: createMode({ forceMock: true }) });
  const server = createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const catalog = await (await fetch(`${base}/api/catalog`)).json();
    assert.equal(catalog.story.brand, AIRLINE.name);
    assert.equal(catalog.persona.brand, AIRLINE.name);
    assert.equal(catalog.persona.name, 'Emma Hartley');
    const run = await (await fetch(`${base}/api/run`, { method: 'POST', headers: { origin: base } })).json();
    assert.equal(run.ok, true);
    assert.equal(run.downstream.delegatedStatus, 200);
    assert.equal(run.downstream.inboundStatus, 401);
    assert.equal(run.delegated.claims.scope, 'booking:read refund:write');
    const record = await (await fetch(`${base}/api/run-observability`)).json();
    const talk = await (await fetch(`${base}/api/talk`)).json();
    // the protocol claims stay: sub is the person, act names the agent
    assert.equal(run.delegated.claims.act.sub, 'passenger-chat-agent');
    assert.equal(run.delegated.claims.sub, run.inbound.claims.sub);
    const rendered = JSON.stringify({ catalog, claims: [run.inbound.claims, run.actor.claims, run.delegated.claims], visibleToModel: run.visibleToModel, delta: run.delta, record, talk }) + renderTalkTrackMarkdown();
    for (const n of RETIRED) assert.ok(!rendered.includes(n), `retired name ${n} in the airline run`);
    assert.deepEqual(findRetiredNames(rendered), []);
    assert.ok(run.visibleToModel[0].includes(flightNumber(214)), 'the booking uses the shared flight number');
    assert.equal(run.delegated.claims.aud, `https://api.${AIRLINE.emailDomain}`);
    assert.ok(!BANKING_WORDS.test(rendered), `banking wording in the airline run: ${rendered.match(BANKING_WORDS)?.[0]}`);
  } finally { await new Promise((r) => server.close(r)); }
}));

test('the older packs still work when picked by config, each with its own brand', async () => {
  for (const [vertical, brand] of [['banking', 'Fabrikam Bank'], ['healthcare', 'Contoso Health'], ['retail', 'Northwind Retail'], ['airlines', AIRLINE.name]]) {
    await withConfig({ vertical }, () => {
      assert.equal(cast().vertical, vertical);
      assert.equal(storyOf().brand, brand);
      assert.ok(storyOf().captureStory.length > 20);
    });
  }
});

test('a picked older pack drives the whole Mock world (story, catalog, run), and a cast override still applies to it', async () => {
  const expect = {
    banking: ['Fabrikam Bank', 'Alex Person', 'personal-agent', 'https://api.fabrikam.example', 'checking:read transfer:write'],
    healthcare: ['Contoso Health', 'Alex Person', 'personal-agent', 'https://api.contoso.example', 'appointments:read records:read'],
    retail: ['Northwind Retail', 'Alex Person', 'personal-agent', 'https://api.northwind.example', 'orders:read returns:write'],
  };
  for (const [vertical, [brand, person, agent, aud, scope]] of Object.entries(expect)) {
    await withConfig({ vertical }, async () => {
      const app = createApp({ mode: createMode({ forceMock: true }) });
      const server = createServer(app);
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const catalog = await (await fetch(`${base}/api/catalog`)).json();
        assert.deepEqual([catalog.story.brand, catalog.persona.brand, catalog.persona.name, catalog.agent.clientId, catalog.downstream.aud, catalog.downstream.acceptedScope], [brand, brand, person, agent, aud, scope], vertical);
        assert.ok(catalog.story.captureStory.startsWith(`${person} asks ${agent} `), vertical);
        const run = await (await fetch(`${base}/api/run`, { method: 'POST', headers: { origin: base } })).json();
        assert.equal(run.ok, true);
        assert.equal(run.delegated.claims.scope, scope);
        assert.equal(run.delegated.claims.aud, aud);
        assert.equal(run.delegated.claims.act.sub, agent);
        assert.equal(run.downstream.delegatedStatus, 200);
        assert.equal(run.downstream.inboundStatus, 401);
        const shown = JSON.stringify(run.visibleToModel);
        for (const w of ['booking', AIRLINE.shortName, 'Emma']) assert.ok(!shown.includes(w) && !JSON.stringify(catalog).includes(w), `${vertical}: airline leftover ${w}`);
        assert.deepEqual(findRetiredNames(`${shown} ${JSON.stringify(catalog)}`), []);
      } finally { await new Promise((r) => server.close(r)); }
    });
  }
  await withConfig({ vertical: 'banking', cast: { brand: 'Test Bank', personName: 'Noah Reyes', agentId: 'teller-agent', host: 'testbank' } }, () => {
    const s = storyOf();
    assert.equal(s.brand, 'Test Bank');
    assert.match(s.captureStory, /^Noah Reyes asks teller-agent /);
    assert.equal(cast().downstream, 'https://api.testbank.example');
  });
});

test('an unknown or malformed vertical falls back to airlines and never crashes', async () => {
  for (const content of [{ vertical: 'mining' }, { vertical: 7 }, { vertical: '__proto__' }, { vertical: 'constructor' }, '{not json', {}]) {
    await withConfig(content, () => {
      assert.equal(cast().vertical, 'airlines');
      assert.equal(storyOf().brand, AIRLINE.name);
    });
  }
});

test('a config that overrides the airline cast keeps the airline pack', () => withConfig({ cast: { brand: 'Test Wings', personName: 'Noah Reyes', agentId: 'rebooking-specialist', host: 'testwings' } }, () => {
  const s = storyOf();
  assert.equal(s.brand, 'Test Wings');
  assert.match(s.captureStory, /^Noah Reyes asks rebooking-specialist /);
  assert.equal(cast().downstream, 'https://api.testwings.example');
}));

test('a story that names a token the cast does not define fails the undefined-token check', () => {
  const { verticals } = JSON.parse(fs.readFileSync(new URL('../data/stories.json', import.meta.url), 'utf8'));
  const c = cast();
  const defined = new Set(Object.keys(c).map((k) => `{{cast.${k}}}`));
  for (const [name, v] of Object.entries(verticals)) for (const t of JSON.stringify(v).match(/\{\{[^}]*\}\}/g) ?? []) assert.ok(defined.has(t), `${name}: undefined token ${t}`);
  const bad = JSON.stringify({ x: '{{cast.flightNumber}}' }).match(/\{\{[^}]*\}\}/g);
  assert.ok(bad.some((t) => !defined.has(t)), 'the check catches an undefined token');
});

test('the Real-mode default scope is untouched (it is a real tenant scope, not a Mock label)', () => {
  const real = fs.readFileSync(new URL('../src/realPingOne.js', import.meta.url), 'utf8');
  assert.match(real, /OBO_LAB_SCOPE \|\| 'checking:read transfer:write'/);
});
