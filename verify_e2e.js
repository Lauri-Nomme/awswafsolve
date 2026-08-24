'use strict';
const { solveForSite, runChallengeScript } = require('./waf-solver');
const https = require('https');
const fs = require('fs');

const CFG = JSON.parse(fs.readFileSync(process.env.HOME + '/.config/readgood/config.json', 'utf8'));
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';

function post(url, headers, body) {
  return new Promise((resolve, reject) => {
    const r = https.request(url, { method: 'POST', headers }, res => {
      let b = '';
      res.on('data', d => (b += d));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

(async () => {
  let out;
  if (process.env.CHALLENGE_JS) {
    console.log('solving from saved challenge.js ...');
    const js = fs.readFileSync(process.env.CHALLENGE_JS, 'utf8');
    const scriptUrl = process.env.CHALLENGE_URL;
    const r = await runChallengeScript(js, 'https://www.goodreads.com/', {
      debug: !!process.env.DEBUG,
      userAgent: UA,
      timeoutMs: 60000,
      ...(scriptUrl ? { scriptUrl } : {}),
    });
    out = { token: r.token, cookieHeader: r.cookieHeader };
  } else {
    console.log('solving challenge via live site ...');
    out = await solveForSite('https://www.goodreads.com/', {
      debug: !!process.env.DEBUG,
      userAgent: UA,
      timeoutMs: 60000,
    });
  }
  if (!out.token) {
    console.log('NOT CHALLENGED or no token obtained:', out.status);
    process.exit(1);
  }
  console.log('token obtained:', out.token.slice(0, 60) + '...');
  fs.writeFileSync('/tmp/opencode/solved_token.txt', out.cookieHeader);

  // merge into session jar
  const jar = {};
  for (const pair of CFG.cookie.split(';')) {
    const i = pair.indexOf('=');
    if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  const tokVal = out.cookieHeader.split('=')[1] || out.token;
  jar['aws-waf-token'] = tokVal;
  const cookieStr = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');

  // read current percent so the write is a no-op
  function get(url, headers) {
    return new Promise((resolve, reject) => {
      const r = https.request(url, { method: 'GET', headers }, res => {
        let b = '';
        res.on('data', d => (b += d));
        res.on('end', () => resolve(JSON.parse(b)));
      });
      r.on('error', reject);
      r.end();
    });
  }
  const rs = await get('https://www.goodreads.com/home/load_reading_sessions', {
    'User-Agent': UA, Cookie: cookieStr, Accept: 'application/json',
  });
  const target = rs.readingSessions.find(s => s.book && s.book.bookId === '376895') || rs.readingSessions[0];
  const curPct = target.currentPosition;
  console.log(`current percent of target book: ${curPct} (${target.positionType})`);

  const body = new URLSearchParams({
    'user_status[book_id]': String(target.book.bookId),
    'user_status[body]': '',
    [`user_status[${target.positionType}]`]: String(curPct),
  }).toString();

  const home = await new Promise((resolve, reject) => {
    const r = https.request('https://www.goodreads.com/', { method: 'GET', headers: { 'User-Agent': UA, Cookie: cookieStr, Accept: 'text/html' } }, res => {
      let b = '';
      res.on('data', d => (b += d));
      res.on('end', () => resolve(b));
    });
    r.on('error', reject);
    r.end();
  });
  const csrf = (home.match(/<meta name="csrf-token" content="([^"]+)"/) || [])[1];

  const wr = await post('https://www.goodreads.com/user_status.json', {
    'User-Agent': UA,
    Cookie: cookieStr,
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    Origin: 'https://www.goodreads.com',
    Referer: 'https://www.goodreads.com/',
    'X-Requested-With': 'XMLHttpRequest',
    ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
    Accept: '*/*',
  }, body);
  console.log('WRITE PROBE ->', wr.status, wr.body.slice(0, 160));

  if (!csrf) {
    console.log('(no csrf on homepage; retrying with header-only attempt done)');
  }
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
