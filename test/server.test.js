'use strict';
// Starts the real server on a free port and talks to it the way browsers, phones and broken clients do.
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net'), http = require('node:http'), path = require('node:path'), fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let port, child, log = '';
const open = new Set();

before(async () => {
  port = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env: { ...process.env, PORT: port, PUBLIC_HOST: 'game.test', NO_OPEN: '1' } });
  await new Promise((r, bad) => {
    child.stdout.on('data', d => { log += d; if (log.includes('/pad')) r(); });
    child.stderr.on('data', d => { log += d; });
    child.on('exit', () => bad(new Error('server stopped: ' + log)));
  });
});
after(() => child.kill());
afterEach(async () => {
  for (const c of open) c.close();
  open.clear(); await sleep(60);
  assert.equal(child.exitCode, null, 'the server is still running\n' + log);
});

/** A WebSocket client that keeps what it received. */
async function connect(query) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws?' + query), c = {
    ws, got: [], closed: false,
    send: (m) => ws.send(typeof m === 'string' ? m : JSON.stringify(m)),
    close: () => ws.close(),
    last: (t) => c.got.filter(m => m.t === t).at(-1),
    async until(t, ok = () => true) {
      for (let i = 0; i < 100; i++) { const m = c.last(t); if (m && ok(m)) return m; await sleep(20); }
      assert.fail('no "' + t + '" message like that, got ' + JSON.stringify(c.got));
    },
  };
  ws.onmessage = e => c.got.push(JSON.parse(e.data));
  ws.onclose = () => { c.closed = true; };
  open.add(c);
  await new Promise((r, bad) => { ws.onopen = r; ws.onerror = () => bad(new Error('could not connect')); });
  return c;
}
const host = () => connect('role=host&v=2');
const pad = (id = '', seat = '') => connect('role=pad&seat=' + seat + '&id=' + id);
const seatOf = async (c) => (await c.until('you')).seat;

/** Bytes straight onto the socket. Returns everything that came back. */
const raw = (bytes, then) => new Promise(r => {
  const s = net.connect(port, '127.0.0.1', () => { s.write(bytes); if (then) then(s); }); let got = '';
  s.on('data', d => { got += d.toString('latin1'); }); s.on('error', () => {});
  setTimeout(() => { s.destroy(); r(got); }, 150);
});
const upgrade = (target) => 'GET ' + target + ' HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n';
const status = (target) => new Promise(r => http.get({ port, path: target }, res => { res.resume(); r([res.statusCode, res.headers['content-type']]); }));

// ---------------------------------------------------------------- files
test('serves the game and the controller', async () => {
  for (const [url, type] of [['/', 'text/html'], ['/pad', 'text/html'], ['/game.js', 'text/javascript'], ['/sketch.js?x=1', 'text/javascript']]) {
    const [code, ct] = await status(url); assert.equal(code, 200, url); assert.ok(ct.startsWith(type), url);
  }
  const info = await fetch('http://127.0.0.1:' + port + '/info').then(r => r.json());
  assert.equal(info.join, 'game.test:' + port + '/pad');
});
test('serves nothing else, whatever the path looks like', async () => {
  for (const url of ['/server.js', '/README.md', '/.git/config', '/../server.js', '/..%2fserver.js', '/%2e%2e/%2e%2e/etc/passwd', '/pad/../server.js', '//etc/passwd', '/__proto__', '/constructor']) {
    const got = await raw('GET ' + url + ' HTTP/1.1\r\nHost: x\r\n\r\n');
    assert.match(got, /^HTTP\/1\.1 404/, url);
  }
});

// ---------------------------------------------------------------- broken clients
test('survives addresses that are not URLs', async () => {
  for (const target of ['//', 'http://x:999999/ws', '/ws?seat=%', '/nope']) await raw(upgrade(target));
});
test('survives messages that are not what it expects', async () => {
  const h = await host(), p = await pad();
  for (const m of ['null', '5', '"in"', '[]', '{', '', '{"t":null}', '{"t":"in","a":"north","c":{}}', '{"t":"in","a":1e999}']) p.send(m);
  p.send({ t: 'in', a: 1.5, c: 1 });
  const m = await h.until('in', x => x.a === 1.5);
  assert.deepEqual(m, { t: 'in', p: 0, l: 0, r: 0, c: 1, a: 1.5 });
  assert.ok(h.got.filter(x => x.t === 'in').every(x => x.a === null || typeof x.a === 'number'));
});
test('drops a client that sends broken or huge frames', async () => {
  const p = await pad(); await seatOf(p);
  await raw(upgrade('/ws?role=pad'), s => setTimeout(() => s.write(Buffer.from([0xff, 0xff, 0xff, 0xff, 1, 2, 3, 4])), 30));
  p.send('x'.repeat(9000));
  for (let i = 0; i < 50 && !p.closed; i++) await sleep(20);
  assert.ok(p.closed);
});
test('survives connections that are reset right away', async () => {
  for (const q of ['/ws?role=pad', '/ws?role=host&v=2', '/ws?role=host']) await raw(upgrade(q), s => s.resetAndDestroy());
});

// ---------------------------------------------------------------- seats
test('gives phones seats in order and tells the game', async () => {
  const h = await host(), a = await pad(), b = await pad();
  assert.deepEqual([await seatOf(a), await seatOf(b)], [0, 1]);
  await h.until('seats', m => m.s[0] && m.s[1] && !m.s[2]);
  a.close();
  await h.until('seats', m => !m.s[0] && m.s[1]);
  assert.equal(await seatOf(await pad()), 0);
});
test('a phone that comes back before its old connection has died keeps its seat', async () => {
  const a = await pad('phone-a'), b = await pad('phone-b'); await seatOf(a); assert.equal(await seatOf(b), 1);
  const again = await pad('phone-b', 1);                 // the old connection is still open, as after a change of wifi
  assert.equal(await seatOf(again), 1);
  await b.until('moved');                                // and if it was not dead but a second tab, it is told to be someone else
  const h = await host();
  assert.deepEqual((await h.until('seats')).s.filter(Boolean).length, 2);
  again.send({ t: 'in', a: 2 });
  assert.equal((await h.until('in', m => m.a === 2)).p, 1);
});
test('a phone gets its old seat back after a clean disconnect', async () => {
  const phones = [await pad('p0'), await pad('p1'), await pad('p2')]; for (const p of phones) await seatOf(p);
  phones[0].close(); phones[2].close(); await sleep(60);
  assert.equal(await seatOf(await pad('p2', 2)), 2);
});
test('a phone that is cut off without a goodbye frees its seat at once', async () => {
  const h = await host(); await raw(upgrade('/ws?role=pad'), s => setTimeout(() => s.end(), 40));
  await h.until('seats', m => !m.s[0]);
  assert.equal(h.got.filter(m => m.t === 'seats' && m.s[0]).length, 1);
});
test('the thirteenth phone waits, and joins when a seat frees up', async () => {
  const phones = []; for (let i = 0; i < 12; i++) phones.push(await pad('n' + i));
  const late = await pad('late'); await late.until('full');
  phones[7].close();
  assert.equal(await seatOf(late), 7);
});
test('frees the seat of a phone that goes quiet', { timeout: 12000 }, async () => {
  const h = await host(), a = await pad(), b = await pad(); await seatOf(b);
  const alive = setInterval(() => a.send({ t: 'in' }), 1000);
  await sleep(6500); clearInterval(alive);
  assert.deepEqual(h.last('seats').s.slice(0, 2), [true, false]);
});

// ---------------------------------------------------------------- two games
test('the newest game screen takes over and the old one is told', async () => {
  const one = await host(), p = await pad(); await seatOf(p);
  one.send({ t: 'st', s: 'title' }); await p.until('st', m => m.s === 'title');
  const two = await host(); await one.until('bye');
  assert.ok((await two.until('seats')).s[0]);
  if (!one.closed) one.send({ t: 'st', s: 'stale' });
  two.send({ t: 'st', s: 'play' }); await p.until('st', m => m.s === 'play');
  const before = one.got.length;
  p.send({ t: 'go' }); await two.until('go');
  assert.equal(one.got.length, before);
  assert.ok(!p.got.some(m => m.s === 'stale'));
});
test('a game page from an older version is turned away', async () => {
  const old = await connect('role=host'); for (let i = 0; i < 50 && !old.closed; i++) await sleep(20);
  assert.ok(old.closed);
});

test('needs no packages', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const wanted = [...src.matchAll(/require\('([^']+)'\)/g)].map(m => m[1]);
  for (const name of wanted) assert.ok(require('node:module').isBuiltin(name), name);
});

// ---------------------------------------------------------------- other websites
test('only the game\'s own pages may connect', async () => {
  const from = (origin, hostName) => raw(upgrade('/ws?role=pad&seat=&id=').replace('Host: x', 'Host: ' + hostName + '\r\nOrigin: ' + origin));
  const h = await host();
  for (const origin of ['https://evil.example', 'http://192.168.1.5:80', 'null', 'http://192.168.1.5:4747.evil.example']) {
    assert.match(await from(origin, '192.168.1.5:4747'), /^HTTP\/1\.1 403/, origin);
  }
  assert.match(await from('http://192.168.1.5:4747', '192.168.1.5:4747'), /^HTTP\/1\.1 101/);
  assert.match(await from('http://Game.local:4747', 'game.local:4747'), /^HTTP\/1\.1 101/);
  assert.equal(h.closed, false);
});
