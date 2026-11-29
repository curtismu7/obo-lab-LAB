import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { cast } from '../src/cast.js';

test('stories: four vertical packs, every {{token}} is defined by the cast', () => {
  const { verticals } = JSON.parse(fs.readFileSync(new URL('../data/stories.json', import.meta.url), 'utf8'));
  assert.equal(Object.keys(verticals).length, 4);
  assert.ok(verticals.airlines, 'the airlines pack exists');
  const c = cast();
  const defined = {
    '{{cast.brand}}': c.brand, '{{cast.personName}}': c.personName, '{{cast.agentId}}': c.agentId, '{{cast.host}}': c.host,
  };
  const allowed = new Set(Object.keys(defined));
  for (const v of Object.values(verticals)) for (const t of JSON.stringify(v).match(/\{\{[^}]*\}\}/g) ?? []) assert.ok(allowed.has(t), `undefined token ${t}`);
  for (const [name, v] of Object.entries(verticals)) {
    for (const field of ['brand', 'person', 'agent', 'captureStory']) {
      for (const [token, value] of Object.entries(defined)) {
        if (String(v[field]).includes(token)) assert.ok(value !== undefined, `${name}/${field}: undefined token ${token}`);
      }
    }
    assert.match(v.captureStory, /\S/, `${name}: empty capture story`);
  }
});
