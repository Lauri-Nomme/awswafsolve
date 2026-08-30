'use strict';

// Mints a fresh aws-waf-token (pure Node, no browser) and merges it into
// ~/.config/readgood/config.json so `readgood set ...` works again.
//
// readgood itself now keeps its csrf_token fresh (it captures the token from
// every HTML response), so this script only has to deal with the WAF token.
//
// Usage:
//   node refresh-readgood.js                       # live: fetch goodreads until challenged
//   CHALLENGE_JS=/path/challenge.js \
//   CHALLENGE_URL='https://<id>.<region>.token.awswaf.com/<id>/<a>/<b>/challenge.js' \
//   node refresh-readgood.js                      # offline: solve a saved challenge

const fs = require('fs');
const path = require('path');
const { solveForSite, runChallengeScript } = require('./waf-solver');

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';
const CFG_PATH = process.env.READGOOD_CONFIG ||
  path.join(process.env.HOME, '.config', 'readgood', 'config.json');

(async () => {
  const cfg = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));
  let out;

  if (process.env.CHALLENGE_JS) {
    const js = fs.readFileSync(process.env.CHALLENGE_JS, 'utf8');
    out = await runChallengeScript(js, 'https://www.goodreads.com/', {
      userAgent: UA,
      timeoutMs: 60000,
      scriptUrl: process.env.CHALLENGE_URL,
    });
    if (!out.token) throw new Error('no token captured');
    cfg.cookie = mergeToken(cfg, out.token);
  } else {
    out = await solveForSite('https://www.goodreads.com/', { userAgent: UA, timeoutMs: 60000 });
    if (!out.challenged) {
      console.log('Goodreads did not issue a challenge — existing cookies may still be fine.');
      console.log('(If writes still fail, try again later or use CHALLENGE_JS mode.)');
      process.exit(0);
    }
    if (!out.token) throw new Error('no token captured');
    cfg.cookie = mergeToken(cfg, out.token);
  }

  fs.copyFileSync(CFG_PATH, CFG_PATH + '.bak');
  fs.writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2));
  console.log('✓ merged fresh aws-waf-token into', CFG_PATH);
  process.exit(0);
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });

function mergeToken(cfg, token) {
  const jar = {};
  for (const pair of (cfg.cookie || '').split(';')) {
    const i = pair.indexOf('=');
    if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  jar['aws-waf-token'] = decodeURIComponent(token);
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}
