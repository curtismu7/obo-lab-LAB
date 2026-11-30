# Safety

- Loopback bind only unless `OBOL_BIND` is set on purpose. Docker publishes `127.0.0.1:` only.
- Host header must be a loopback name (DNS-rebinding defence); writes must be same-origin.
- Mock makes zero outbound calls: the netguard blocks fetch, socket, DNS and UDP to non-loopback hosts and self-tests at startup. Only a Real run takes a netguard permit, for exactly the PingOne auth host and the host of `OBO_LAB_DOWNSTREAM`, only while it runs, released when it ends (also on failure). The lab calls no LLM API.
- Every host in shipped text is reserved (`.invalid` / `.example` / `example.com`); the doctor checks this on every run.
- No key-looking strings and no literal JWTs in shipped text; scanKeys enforces it.
- Mock needs no tenant and no credentials. Real uses the owner's own PingOne settings from `~/Development/.env`: the Worker secret and token bodies stay on the server and are never returned. No real identifiers are shipped. Reset is epoch-bump only; the lab holds no personal state.

## What is simulated

**The decision model.** It is a deterministic feature scorer (override phrasing, sensitive targets, urgency, new-payee, gift-card, off-topic markers), pinned by tests and mutation checks. It is not Jev, not a neural network, not an API. The UI labels every model score SIMULATED and the Real-or-mock modal says so when the page opens. No claim is made about any product's accuracy, latency or cost.

## UNVERIFIED

Vendor claims about real decision-model products (latency, cost, behaviour) are NOT reproduced or verified here. This lab teaches the shape of the decision — typed verdicts vs prose, score-as-policy-input, the two mistake kinds — with its own simulated scorer.
