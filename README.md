# awswafsolve

A dependency-free Node.js **AWS WAF challenge solver** — mints real
`aws-waf-token` cookies without a browser, by executing Goodreads' own
obfuscated `challenge.js` inside a hand-built fake browser environment
running in `vm.createContext`.

**Status: working, validated end-to-end.** A solver-minted token merged into
the readgood cookie jar turns Goodreads' fake-404 write rejection back into
`200 {"updatedAt":...,"currentPosition":...}`. Verified against production
Goodreads on 2026-08-24.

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

# refresh readgood's cookie jar with a solver-minted token:
node refresh-readgood.js
CHALLENGE_JS=challenge.js CHALLENGE_URL='...' node refresh-readgood.js

# end-to-end proof: solve + authenticated write probe (no-op % write):
CHALLENGE_JS=... CHALLENGE_URL=... node verify_e2e.js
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
| 7 | `POST mp_verify` → 400 *"Invalid boundary"* | their FormData serialized as `[object Object]` string | real `FormData` class + multipart serializer (boundary, binary parts) |
| 8 | mp_verify → 400 *"Invalid request"*; fd.append is literally `() => {}` | **the ghost stub**: a leftover duplicate `FormData: function(){this.append=()=>{}}` key later in the sandbox literal silently overrode the real class (last-key-wins) — and the non-writable freeze then *locked the stub in* | deleted the stale key; audited all sandbox keys for duplicates |
| 9 | Still empty entries after fix #8 | two more layers: (a) their ArrayBuffer came from the **vm realm**, so host `instanceof` checks misrouted it to `String()` coercion — a "20-byte" blob that was really `[object ArrayBuffer]`.length; (b) prototype methods needed lazy `_entries` init for delegation, plus cross-realm-safe byte handling everywhere | duck-typed byteLength handling in Blob/toBuffer; lazy-init methods; Symbol.toStringTag brands; native-looking `Function.prototype.toString`; `Object.create(FormData.prototype)` interception |
| 10 | **Success.** PoW completes, `mp_verify` accepted, token minted and written to cookie; solver even runs their token-refresh loop (`telemetry` POST with `existing_token` → fresh token) indefinitely | — | validated against production: merged token → authenticated write → `200 OK` |

Phase 2 ended with correct multipart envelopes reaching `mp_verify`
(server moved from *"Invalid boundary"* to `{"code":400,"message":"Invalid
request"}` — format accepted, payload missing).

### Phase 3 — the ghost in the sandbox

Iteration 8 deserves its own paragraph because it consumed the most time and
is the most instructive: after adding a real FormData class, probes still saw
`function () { this.append = () => {} }` as the global. That string exists
nowhere in challenge.js — it was **our own abandoned stub from an early
edit**, left behind as a duplicate key in the sandbox literal where
last-key-wins made it clobber the real class. Every "their anti-tamper decoy"
theory built on top of that observation was wrong; the adversary we were
fighting for an hour was ourselves. (The freeze added to fix it then locked
the stub in, compounding the joke.) Lesson recorded: audit duplicate object
keys *first* when injected globals misbehave.

Real findings that did hold up:
- Their ArrayBuffer/TypedArray instances come from the **vm realm**;
  host-realm `instanceof` fails, so all binary plumbing must duck-type on
  `byteLength`/`buffer`.
- `Function.prototype.toString` nativeness and `Symbol.toStringTag` brands
  are worth faking regardless (`[object FormData]` etc.).
- After success the script keeps running a **token refresh loop**: POST
  `/telemetry` with `existing_token`, receive rotated token, rewrite cookie.
  Our solver can ride that loop indefinitely.

### Phase 4 — validation

`verify_e2e.js`: solve → merge token into readgood's jar → read current
progress → no-op write probe → **HTTP 200** with
`{"updatedAt":...,"currentPosition":80,"positionType":"percent"}`.
Then a real `readgood set pendulum 81` through the refreshed jar succeeded,
confirming the integration outside the test harness.

## Files

- `waf-solver.js` — solver library + CLI (pure Node stdlib, zero deps)
- `test_env.js` — synthetic fingerprinting harness validating the sandbox
  end-to-end (canvas → PoW loop → XHR → cookie capture) in <1 s
- `verify_e2e.js` — solve → merge token → authenticated no-op write probe
  against production Goodreads
- `refresh-readgood.js` — mint + merge a fresh token into readgood's config
- `README.md` — this document

Environment faked today includes: window/document (+cookie jar capture,
lifecycle events, listener registries), navigator (page & worker scopes),
screen, location/history, localStorage/sessionStorage, performance, crypto
(getRandomValues/subtle), canvas 2D + WebGL stubs, fetch/XHR with binary and
multipart bodies (cross-realm-safe), Blob/File/FileReader with full
semantics, Workers via blob URLs on nested vm contexts, timers +
requestAnimationFrame, window.chrome and friends.

## Honest assessment

The solver works today against production Goodreads. Expect drift: AWS
rotates challenge.js regularly, so individual probes may need re-tuning; the
architecture (run their script, fake the environment, harvest the cookie)
survives drift better than any static reimplementation. Operational notes:

- The saved `challenge.js`/URL pair is deployment-specific (`ea457862827c…`
  ids). When tokens stop validating, capture a fresh 202 challenge page once
  (any browser, or wait until Goodreads' behavioral rules issue one) and
  feed it via `CHALLENGE_JS`/`--file`.
- Tokens appear bound to IP + UA class; reuse both when presenting one.
- The refresh loop means one solve can serve many requests until expiry.
