'use strict';
// Runs the real sketch.js and game.js without a browser: the canvas swallows every drawing call, and the
// rules play out on the grids behind it. window.__pps is the hook that game.js leaves for this.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');

const ROOT = path.join(__dirname, '..'), read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const BOX = { x0: 84, y0: 96, x1: 84 + 1160, y1: 96 + 672 }, MID = { x: 664, y: 432 };
let game, listeners, socket, sent, storage;

function canvas() {
  const plain = {
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
  };
  const ctx = new Proxy(plain, { get: (o, k) => k in o ? o[k] : () => {}, set: () => true });
  return { width: 0, height: 0, getContext: () => ctx, addEventListener() {}, focus() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }) };
}
function load() {
  listeners = {}; sent = []; storage = {};
  const box = {
    console, Math: Object.create(Math, Object.getOwnPropertyDescriptors(Math)),
    document: { getElementById: canvas, createElement: canvas }, matchMedia: () => ({ matches: false }),
    localStorage: { getItem: k => storage[k] ?? null, setItem: (k, v) => { storage[k] = v; } },
    location: { protocol: 'http:', host: 'game.test' }, fetch: () => Promise.resolve({ json: () => ({ join: 'game.test/pad' }) }),
    WebSocket: class { constructor() { socket = this; this.readyState = 1; } send(m) { sent.push(JSON.parse(m)); } },
    requestAnimationFrame() {}, setTimeout() {}, addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  let seed = 7; box.Math.random = () => { seed = seed * 16807 % 2147483647; return seed / 2147483647; };      // the same game every time
  box.window = box; vm.createContext(box);
  for (const f of ['sketch.js', 'game.js']) vm.runInContext(read(f), box, { filename: f });
  game = box.__pps;
}
beforeEach(load);

const key = (code) => { listeners.keydown({ code, preventDefault() {} }); listeners.keyup({ code }); };
const phone = (m) => socket.onmessage({ data: JSON.stringify(m) });
const seat = (n) => phone({ t: 'seats', s: Array.from({ length: 12 }, (_, i) => i < n) });
const place = (p, x, y, a) => { p.x = x; p.y = y; p.a = a; };
/** Start a round and put everybody in a corner of their own, heading along the edge. */
function round(players = 2, mode = 0) {
  seat(players); game.setMode(mode); game.startMatch(); game.skipReady();
  game.players.forEach((p, i) => place(p, 140 + i * 80, 120, Math.PI / 2));
  return game.players;
}
/** Let time pass. `each` runs before every frame. */
const run = (seconds, each = () => {}) => game.sim(each, Math.round(seconds * 60));
/** Keep someone in one spot, in the air with a full meter: on the ground they would run into their own ink. */
function hover(p, x, y, a = 0) { place(p, x, y, a); p.meter = 1.4; game.keys[p.keys.c] = true; }
function land(p) { game.keys[p.keys.c] = false; p.cutting = false; }

test('the edge of the box ends your line, and the last one left gets the point', () => {
  const [pen, pencil] = round();
  place(pen, BOX.x1 - 20, 300, 0); place(pencil, 300, 600, 0);
  run(1);
  assert.equal(pen.death, 'out'); assert.equal(pencil.alive, true);
  assert.equal(game.state, 'over'); assert.deepEqual([pen.score, pencil.score], [0, 1]);
});

test('ink ends your line, your own as well', () => {
  let [pen, pencil] = round();
  place(pen, 300, 300, 0); place(pencil, 350, 200, Math.PI / 2);          // pencil comes down across the line that pen draws
  run(1.5);
  assert.equal(pencil.death, 'crash'); assert.equal(pen.alive, true);

  load(); [pen, pencil] = round();
  place(pen, 600, 400, 0); place(pencil, 200, 200, 0); game.keys.KeyD = true;                // a full circle ends where it began
  run(4);
  assert.equal(pen.death, 'crash'); assert.equal(pencil.alive, true);
});

test('a jump clears a line, lasts 1.4 seconds and refills', () => {
  const [pen, pencil] = round();
  place(pen, 300, 300, 0); place(pencil, 200, 700, 0);
  run(1);
  const y = 300, x = 340;                                                    // on pen's line; cross it in the air
  place(pencil, x, y - 30, Math.PI / 2); game.keys.ArrowUp = true;
  run(0.6);
  assert.ok(pencil.y > y + 20 && pencil.alive && pencil.cutting);
  run(0.7); assert.equal(pencil.cutting, true);
  run(0.2); assert.equal(pencil.cutting, false);                             // out of air, although the key is still held
  const empty = pencil.meter; run(1);
  assert.equal(pencil.cutting, false); assert.ok(Math.abs(pencil.meter - empty - 0.28) < 0.02);
});

test('scissors drop the smaller side, with everyone on it, after 1.7 seconds', () => {
  const [pen, pencil] = round(), y = 300;
  place(pen, 500, y, 0); game.forcePill(505, y, 1);                          // heading right: the page is cut from left to right at 300
  place(pencil, 700, 200, 0);                                                // above the cut, the smaller side
  run(0.2); assert.equal(game.snip.side, 1);                                 // 1 shades the side to the left of the cut: up here
  run(1.3, () => hover(pencil, 700, 200)); assert.equal(pencil.alive, true); assert.equal(game.state, 'play');
  run(0.4, () => hover(pencil, 700, 200));
  assert.equal(pencil.death, 'fall'); assert.equal(pen.alive, true);         // being in the air does not help
  const paperAt = (px, py) => game.paper[(py / 4 | 0) * 320 + (px / 4 | 0)];
  assert.deepEqual([paperAt(700, 200), paperAt(700, 500)], [0, 1]);
});

test('fire warns, then burns whoever is inside, also in the air', () => {
  const [pen, pencil] = round();
  place(pencil, 700, 500, 0); game.forcePill(320, 200, 0); place(pen, 300, 200, 0);
  run(0.3);
  const f = game.fire; assert.ok(f, 'the match started a fire');
  assert.ok(Math.hypot(f.x - pen.x, f.y - pen.y) > 135, 'somewhere else');
  f.x = 900; f.y = 400;
  const stay = () => { hover(pen, 200, 200); hover(pencil, 900, 400); };
  run(0.9, stay); assert.equal(pencil.alive, true);                          // still only the dashed ring
  run(1, stay);
  assert.equal(pencil.death, 'burn'); assert.equal(pen.alive, true);
});

test('fire burns the ink away, and the scorched paper is safe again', () => {
  const [pen, pencil] = round();
  place(pencil, 820, 400, 0); game.forcePill(320, 200, 0); place(pen, 300, 200, 0);
  run(1.2);                                                                  // pencil draws a line from 820 to 950 at y = 400
  const cross = () => { land(pencil); place(pencil, 880, 380, Math.PI / 2); run(0.4, () => hover(pen, 200, 200)); };
  Object.assign(game.fire, { x: 880, y: 400 });
  run(5.5, () => { hover(pen, 200, 200); hover(pencil, 1200, 700); });
  assert.equal(game.fire, null); assert.equal(game.state, 'play');
  cross(); assert.equal(pencil.alive, true); assert.ok(pencil.y > 410);
});

test('the ruler takes the curves away from everyone else for 7 seconds', () => {
  const [pen, pencil] = round();
  game.forcePill(320, 200, 2); place(pen, 300, 200, 0); place(pencil, 700, 500, 0);
  run(0.3);
  assert.equal(pen.ruler, 0); assert.ok(pencil.ruler > 6.5);
  game.keys.ArrowRight = true; run(0.1);
  assert.ok(Math.abs(pencil.a - Math.PI / 2) < 1e-9);                        // one square corner, however long the key is held
  game.keys.ArrowRight = false;
  run(7, () => { hover(pen, 200, 200); hover(pencil, 700, 500); }); assert.ok(pencil.ruler <= 0);
  game.keys.ArrowRight = true; const a = pencil.a; run(0.1);
  assert.ok(pencil.a > a && pencil.a < a + 0.4);                             // and round again
});

test('pickups appear by themselves and take turns', () => {
  const [pen, pencil] = round(), kinds = [];
  while (kinds.length < 6) {
    run(12, (i) => {
      hover(pencil, 1230, 750);
      if (game.pill) { kinds.push(game.pill.kind); land(pen); place(pen, game.pill.x, game.pill.y, 0); return; }
      hover(pen, 100, 110);
      if (game.fire) game.fire.t = 99;                                       // not interested in what they do here
      if (game.snip) game.snip.ax = game.snip.bx = game.snip.ay = game.snip.by = 0;
    });
    assert.equal(game.state, 'play');
  }
  kinds.forEach((k, i) => { if (i) assert.equal(k, (kinds[i - 1] + 1) % 3); });
});

test('nobody scores when the last lines end together', () => {
  const [pen, pencil] = round();
  place(pen, BOX.x1 - 20, 300, 0); place(pencil, BOX.x1 - 20, 500, 0);
  run(1);
  assert.equal(game.state, 'over'); assert.deepEqual([pen.score, pencil.score], [0, 0]);
});

test('first to 5 wins the match, and a rematch starts from zero', () => {
  round();
  for (let n = 1; n <= 5; n++) {
    const [pen, pencil] = game.players;
    game.skipReady(); place(pen, BOX.x1 - 5, 300, 0); place(pencil, 300, 600, 0);
    run(1); assert.equal(pencil.score, n);
    key('KeyA'); assert.equal(game.state, 'over');                           // steering does not skip the result
    key('Space'); game.update(1); key('Space');                              // the first one ends the pause that sim() leaves behind
    assert.equal(game.state, 'ready');
    assert.equal(game.players[1].score, n < 5 ? n : 0);
  }
  assert.ok(game.ALL.every(p => p.score === 0));
});

test('duet ends with the first line that ends, and keeps the best time', () => {
  const [pen, pencil] = round(2, 1);
  place(pen, BOX.x1 - 120, 300, 0); place(pencil, 300, 600, 0);
  run(5);
  assert.equal(game.state, 'over'); assert.equal(pencil.alive, true); assert.equal(pencil.score, 0);
  assert.ok(+storage['pps-duet-best'] > 0.9 && +storage['pps-duet-best'] < 1.3);
});

test('up to twelve phones play, everyone starts inside the box and apart', () => {
  seat(12); game.startMatch();
  assert.equal(game.players.length, 12);
  for (const p of game.players) {
    assert.ok(p.x > BOX.x0 + 40 && p.x < BOX.x1 - 40 && p.y > BOX.y0 + 40 && p.y < BOX.y1 - 40);
    for (const q of game.players) assert.ok(p === q || Math.hypot(p.x - q.x, p.y - q.y) > 60);
  }
  game.skipReady(); game.players.forEach((p, i) => { if (i < 11) p.alive = false; });
  run(0.1); assert.equal(game.state, 'over'); assert.equal(game.ALL[11].score, 1);
});

test('a phone steers toward where the stick points, and turning is limited', () => {
  const [pen] = round(); place(pen, MID.x, MID.y, 0);
  phone({ t: 'in', p: 0, l: 0, r: 0, c: 0, a: Math.PI / 2 });
  run(0.2); assert.ok(Math.abs(pen.a - 2.79 * 0.2) < 0.05);
  run(0.6); assert.ok(Math.abs(pen.a - Math.PI / 2) < 0.01);
});

test('when one phone leaves, only its own controls are let go', () => {
  round(3);
  phone({ t: 'in', p: 0, c: 0, a: 1 }); phone({ t: 'in', p: 2, c: 1, a: 2 });
  phone({ t: 'seats', s: [true, true, false] });
  assert.equal(game.pad[0].aim, 1); assert.equal(game.pad[2].aim, null); assert.equal(game.pad[2].c, 0);
  assert.equal(game.players.length, 3);                                      // the line itself plays on until it ends
});

test('ignores network messages it does not know, and stops when another screen takes over', () => {
  for (const data of ['{', 'null', '5', '{"t":"in","p":99}', '{"t":"in","p":"__proto__"}', '{"t":"new"}']) socket.onmessage({ data });
  phone({ t: 'bye' }); socket.onclose();
  assert.equal(game.state, 'title');
});
