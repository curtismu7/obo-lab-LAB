// customer.config.json (optional, git-ignored) overrides the default cast. Read on every request so
// an edit shows on reload. Only the cast values (and the vertical id) are read; everything else is ignored.
// Values are cleaned text, never markup. The shared airline brand supplies the default names, host and
// booking; banking, healthcare and retail stay selectable with "vertical".

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanText } from './safety.js';
import { AIRLINE, flightNumber } from './brand/airlineBrand.js';

const DEFAULT_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../customer.config.json');
const configFile = () => process.env.CUSTOMER_CONFIG || DEFAULT_FILE;

export const DEFAULT_VERTICAL = 'airlines';
const PACKS = JSON.parse(fs.readFileSync(new URL('../data/stories.json', import.meta.url), 'utf8')).verticals;
const airlineCast = PACKS[AIRLINE.vertical].world.cast;
Object.assign(airlineCast, { brand: AIRLINE.name, host: AIRLINE.host });
const AIRLINE_BOOKING = `Your booking ${flightNumber(214)} to Lisbon departs 09:40 on 3 Dec.`;
PACKS[AIRLINE.vertical].world.visibleToModel.unshift(AIRLINE_BOOKING);
export const verticalIds = () => Object.keys(PACKS);
// An unknown or missing vertical id falls back to the airline default; it never throws.
const verticalOf = (v) => (typeof v === 'string' && Object.hasOwn(PACKS, v) ? v : DEFAULT_VERTICAL);
// Each pack carries its own Mock world: the cast defaults (a config cast overrides them), the client id,
// the scopes and the lines the model may see. The Mock persona, agent and downstream follow the chosen pack.
export const worldOf = (c = cast()) => PACKS[c.vertical].world;

export function cast() {
  try {
    const j = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    const c = j.cast ?? {};
    return build(j.vertical, c);
  } catch { return build(DEFAULT_VERTICAL, {}); }
}

function build(v, c) {
  const vertical = verticalOf(v);
  const D = PACKS[vertical].world.cast;
  const hostOk = (x) => typeof x === 'string' && /^[a-z0-9-]{1,40}$/.test(x);
  const host = hostOk(c.host) ? c.host : D.host;
  return {
    brand: cleanText(c.brand, 60) || D.brand,
    agentId: hostOk(c.agentId) ? c.agentId : D.agentId,
    personName: cleanText(c.personName, 60) || D.personName,
    host,
    vertical,
    downstream: `https://api.${host}.example`,
  };
}

// The story for the cast's vertical: every pack is filled from the cast ({{cast.*}} tokens), so a config cast override applies to all of them.
export function storyOf(c = cast()) {
  const pack = PACKS[c.vertical];
  const fill = (t) => String(t).replace(/\{\{cast\.(\w+)\}\}/g, (_m, k) => String(c[k]));
  return { vertical: c.vertical, brand: fill(pack.brand), person: fill(pack.person), agent: fill(pack.agent), captureStory: fill(pack.captureStory) };
}
