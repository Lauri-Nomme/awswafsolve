'use strict';
const vm = require('vm');
const { buildEnvironment } = require('./waf-solver');

const fakeChallenge = `
(function(){
  var log = [];
  if (navigator.userAgent.indexOf('Chrome') === -1) throw new Error('bad ua');
  if (screen.width !== 1920) throw new Error('bad screen');
  if (typeof window !== 'object' || window.document !== document) throw new Error('window alias broken');
  var c = document.createElement('canvas');
  var ctx = c.getContext('2d');
  ctx.fillStyle = '#f60';
  ctx.fillRect(0, 0, 100, 30);
  ctx.font = '16px Arial';
  var m = ctx.measureText('hello').width;
  var data = c.toDataURL();
  if (data.indexOf('data:image/png') !== 0) throw new Error('canvas broken');
  var arr = new Uint32Array(8);
  crypto.getRandomValues(arr);
  var t0 = performance.now();
  var acc = 0;
  for (var i = 0; i < 200000; i++) acc += i * m;
  localStorage.setItem('probe', String(acc));
  sessionStorage.setItem('x', 'y');
  var xhr = new XMLHttpRequest();
  xhr.open('POST', 'https://httpbin.org/post');
  xhr.setRequestHeader('Content-Type', 'application/json');
  xhr.onload = function () {
    if (xhr.status !== 200) { document.title = 'xhr-failed:' + xhr.status; return; }
    setTimeout(function () {
      requestAnimationFrame(function () {
        document.cookie = 'aws-waf-token=TESTTOKEN-' + Math.abs(acc) % 100000 + '; path=/; secure';
      });
    }, 50);
  };
  xhr.onerror = function () { document.title = 'xhr-network-error'; };
  xhr.send(JSON.stringify({ ua: navigator.userAgent, lang: navigator.language, ms: performance.now() }));
})();
`;

(async () => {
  const pageUrl = 'https://www.goodreads.com/book/show/376895';
  const env = buildEnvironment(pageUrl, 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36', console.error);
  const ctx = vm.createContext(env.sandbox);
  try {
    vm.runInContext(fakeChallenge, ctx, { filename: 'fake-challenge.js' });
  } catch (e) {
    console.log('EVAL ERROR:', e.message);
    process.exit(1);
  }
  const start = Date.now();
  while (Date.now() - start < 15000) {
    await new Promise(r => setTimeout(r, 250));
    const tok = env.cookies.find(c => c.name === 'aws-waf-token');
    if (tok) {
      console.log('TOKEN CAPTURED:', tok.value);
      console.log('network calls:', JSON.stringify(env.netLog.map(n => n.method + ' ' + n.url)));
      console.log('elapsed:', Date.now() - start, 'ms');
      process.exit(0);
    }
    if (env.sandbox.document.title.startsWith('xhr-')) {
      console.log('XHR PATH FAILED:', env.sandbox.document.title);
      process.exit(1);
    }
  }
  console.log('TIMEOUT - no token. cookies:', JSON.stringify(env.cookies), 'net:', JSON.stringify(env.netLog));
  process.exit(1);
})();
