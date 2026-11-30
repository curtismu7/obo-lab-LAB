import { installNetguard } from './netguard.js';
import { createApp } from './app.js';
import { allPassed, runChecks } from './doctor.js';
import { assertBindAllowed, bindHost, resolvePort } from './safety.js';

installNetguard(); // before anything else can open a socket

const checks = await runChecks();
if (!allPassed(checks)) {
  for (const c of checks.filter((x) => x.level === 'fail')) console.error(`[obo-lab] refusing to start: ${c.id}: ${c.detail}`);
  process.exit(1);
}
const host = assertBindAllowed(bindHost(), process.env);
const port = resolvePort();
const server = createApp().listen(port, host, () => {
  console.log(`[obo-lab] delegation lab at http://${host}:${port} (Mock and Real; loopback bind; Mock makes no outbound call, a Real run reaches only your PingOne auth host and downstream, and only while it runs)`);
  console.log(`[obo-lab] health: /api/health | catalog: /api/catalog | judge: POST /api/judge | bakeoff: POST /api/bakeoff`);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
