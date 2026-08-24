# awswafsolve

A dependency-free Node.js attempt to solve AWS WAF JS challenges (the
`aws-waf-token` cookie) without a real browser, by executing Goodreads' own
obfuscated `challenge.js` inside a hand-built fake browser environment.

**Current status: research prototype — reaches the token-verification
endpoint with correct multipart encoding, but the final `solution` payload
is still not being captured. Details and full journey below.**

## Why this exists

The `readgood` CLI (~/dev/readgood) drives private Goodreads endpoints with a
captured browser cookie. In August 2026 its write command started failing
with a misleading `404 'Page not found'`. Investigation showed:

1. Reads (homepage, shelves, reading sessions) work fine without any WAF
   cookie.
2. Writes (`POST /user_status.json`) are gated by AWS WAF Bot Control.
   Without a valid `aws-waf-token` cookie the backend answers an app-level
   JSON `404 'Page not found'` instead of a proper 401/403.
3. A logged-out POST gets a clean `403 {"redirect":"/user/new"}` — proving
   the route exists and only *authenticated-but-tokenless* requests get the
   fake 404.
4. Running headless Chrome once, letting it solve the challenge, then
   harvesting the resulting 18-cookie jar (which now contains
   `aws-waf-token`) makes writes work again from plain urllib/curl.

So the recurring maintenance burden is: *get a fresh aws-waf-token*. Doing
that normally requires a browser. This project tries to remove the browser.

## Approach

Reimplementing AWS WAF's proof-of-work from scratch is not realistic: the
challenge script is ~700 KB of rotating obfuscated bytecode VM whose exact
fingerprint checks change regularly. Instead the solver executes **their own
challenge.js** inside `vm.createContext` with a synthetic DOM/browser
environment and harvests the token when their code writes it to
`document.cookie`.

```
   goodreads 202 challenge page
            │  <script src=...token.awswaf.com/.../challenge.js>
            ▼
   download challenge.js
            ▼
   vm sandbox: window/document/navigator/screen/
   crypto/performance/timers/fetch/XHR/Blob/Worker...
            ▼
   their code fingerprints env → PoW in Web Worker
            ▼
   POST .../mp_verify (multipart) + .../report
            ▼
   document.cookie = "aws-waf-token=..." ← harvested here
```

## Usage

```bash
# solve for a site by fetching it until challenged:
node waf-solver.js https://www.goodreads.com/

# run a saved challenge page:
node waf-solver.js --file challenge.html https://www.goodreads.com/

# run a saved challenge.js directly:
node waf-solver.js --js challenge.js https://www.goodreads.com/ '<script src url>'

# synthetic environment self-test (no network needed):
node test_env.js

# verbose internals:
DEBUG=1 node waf-solver.js ...
```

Library use:

```js
const { solveForSite } = require('./waf-solver');
const { challenged, token, cookieHeader } =
  await solveForSite('https://www.goodreads.com/', { cookie: jarString });
```

## The journey, step by step

### Phase 0 — the readgood mystery (context)

| Probe | Result |
|---|---|
| GET `/`, shelf pages, `/home/load_reading_sessions` | 200, personalized (session healthy) |
| POST `/user_status.json`, logged out | 403 `{"redirect":"/user/new"}` (route alive) |
| POST `/user_status.json`, our session | 404 body `'Page not found'`, `Content-Type: application/json`, X-Runtime present (app-rendered refusal) |
| Same via curl HTTP/2 with full Chrome header set | identical 404 (client fingerprint ruled out) |
| Cookie bisection | auth rides entirely on Amazon federation cookies (`x-main`, `at-main`, …); `_session_id2` alone = anonymous even for reads |
| Headless Chrome + injected cookies, in-page fetch POST | **200 OK** — and the harvested jar now has `aws-waf-token` |

Conclusion: writes need a solved WAF token; everything else was red
herrings (stale tokens explain why reads tolerated us but writes didn't).

### Phase 1 — can we even see a challenge?

The WAF challenges *behaviorally*: after the browser solved one, our IP went
quiet — repeated bursts of h1.1 requests with bot-ish fingerprints returned
plain 200s / CloudFront 403 hard-blocks (empty UA), never a live `202
x-amzn-waf-action: challenge`.

Workaround: the earlier puppeteer session's disk cache still contained the
real challenge URL:

```
https://ea457862827c.<region>.token.awswaf.com/ea457862827c/ca63136f72fb/b63fc4339d15/challenge.js
```

Found via `strings` over Chrome's Cache_Data. That gave a live 695 KB
challenge.js to develop against offline.

### Phase 2 — building the fake browser

First runs stalled silently. Each stall was diagnosed by instrumenting the
sandbox (timer logging, unhandledRejection hooks, console forwarding,
property-access traps). Iteration log:

| # | Symptom | Root cause found | Fix |
|---|---|---|---|
| 1 | Script evaluates, nothing happens | waits for lifecycle events; reads `document.currentScript.src`; reads `window.awsWafCookieDomainList` | listener registry + fire `DOMContentLoaded`/`load`; set `currentScript` to stub `<script>`; predefine cookie-domain list |
| 2 | Registers `message`+`visibilitychange`, then idles on a 10 ms timer chain | spawns a probe **Web Worker** from a Blob URL | implemented `Blob`/`URL.createObjectURL`/functional `Worker` backed by nested `vm` contexts |
| 3 | `new Worker(blob) — SOURCE MISSING` | blob-id extraction bug (`blob:` prefix stripping) | key blobs by trailing segment id |
| 4 | Worker eval fails: `[object Object]` as source | duplicate `Blob:` key in sandbox literal — old no-op stub shadowed the real one | removed stale stub |
| 5 | Probe worker returns `{"hc":8}` — missing `pl` | worker-scoped `navigator.platform` undefined | enriched worker navigator |
| 6 | After probe: `new Blob([ArrayBuffer], octet-stream)` then silence | Blob API conformance check — stub lacked `.arrayBuffer()/.text()/.slice()` | real Blob semantics (byte buffers, text/arrayBuffer/slice/stream) + working FileReader |
| 7 | `POST mp_verify` → 400 *"Invalid boundary"* | their FormData serialized as `[object Object]` string | discovered their FormData instances are built via **`Object.create(FormData.prototype)`** + `Object.defineProperty(fd,'append',…)` — constructor AND accessor setters are bypassed; data lives in closure slots |

Phase 2 ended with correct multipart envelopes reaching `mp_verify`
(server moved from *"Invalid boundary"* to `{"code":400,"message":"Invalid
request"}` — format accepted, payload missing).

### Phase 3 — where it currently stands

Their capability check apparently wraps/replaces FormData with a closure-
based shim whose storage is unreachable from outside (no constructor call to
intercept, `defineProperty` bypasses setter traps, non-writable-global lock
tried without effect). The `solution` field therefore serializes empty.

Candidate next moves (roughly in order of promise):

1. **Intercept `Object.create`** inside the vm when the prototype is
   `FormData.prototype` and substitute a real capturing instance.
2. **Proxy the prototype object itself** so `defineProperty(fd, …)` with
   proto-originated descriptors can be observed (requires making the
   prototype a Proxy before eval).
3. Let their wrapper keep its slots but find where the *serialized* body is
   produced for native fetch — patch at Response/body-consumption time.
4. Compare against a fresh capture (the analyzed challenge.js may already be
   one generation behind; ids rotate).

## Files

- `waf-solver.js` — solver library + CLI (pure Node stdlib, zero deps)
- `test_env.js` — synthetic fingerprinting harness validating the sandbox
  end-to-end (canvas → PoW loop → XHR → cookie capture) in <1 s
- `README.md` — this document

Environment faked today includes: window/document (+cookie jar capture),
navigator (page & worker scopes), screen, location/history, localStorage /
sessionStorage, performance, crypto.getRandomValues/subtle, canvas 2D +
WebGL stubs, fetch/XHR with binary bodies and multipart serialization,
Blob/File/FileReader, Workers via blob URLs on nested vm contexts, timers +
requestAnimationFrame, event listener registries with lifecycle firing.

## Honest assessment

The plumbing works and taught us the challenge's full anatomy (probe worker
→ Blob conformance → cookie scan → multipart mp_verify + report telemetry).
The remaining blocker is one deliberate anti-tamper layer around FormData.
AWS rotates these scripts; any fix must expect drift. For reliable unattended
operation today, the puppeteer fallback (~40 lines, see readgood session
notes) remains the pragmatic choice; this project is the path toward not
needing it.
