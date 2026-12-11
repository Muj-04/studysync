const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./load-source.cjs');

const V = loadSource('src/lib/vectorDrawing.ts');
const stroke = (over = {}) => ({ tool: 'pen', penType: 'normal', color: '#3b82f6', size: 3, w: 800, h: 1000, pts: [10, 10, 20, 20], ...over });

test('empty, older PNG and stroke drawings all read back', () => {
  assert.deepEqual(V.parseDrawing(''), { v: 1, strokes: [] });
  assert.deepEqual(V.parseDrawing(undefined), { v: 1, strokes: [] });
  assert.deepEqual(V.parseDrawing('data:image/png;base64,AAAA'), { v: 1, base: 'data:image/png;base64,AAAA', strokes: [] });
  const d = { v: 1, strokes: [stroke()] };
  assert.deepEqual(V.parseDrawing(JSON.stringify(d)), d);
});

test('garbage or broken strokes never break a page', () => {
  assert.deepEqual(V.parseDrawing('{not json'), { v: 1, strokes: [] });
  assert.deepEqual(V.parseDrawing('hello'), { v: 1, strokes: [] });
  assert.deepEqual(V.parseDrawing(JSON.stringify({ v: 2, strokes: [] })), { v: 1, strokes: [] });
  const bad = [stroke({ pts: [1] }), stroke({ tool: 'laser' }), stroke({ w: 0 }), stroke({ pts: [1, 'x'] }), null, stroke()];
  assert.equal(V.parseDrawing(JSON.stringify({ v: 1, strokes: bad })).strokes.length, 1);
  // A base that isn't an image is dropped, strokes kept.
  const parsed = V.parseDrawing(JSON.stringify({ v: 1, base: 'javascript:alert(1)', strokes: [stroke()] }));
  assert.equal(parsed.base, undefined);
  assert.equal(parsed.strokes.length, 1);
});

test('serializing: empty is "", an older PNG with strokes keeps the PNG underneath', () => {
  assert.equal(V.serializeDrawing({ v: 1, strokes: [] }), '');
  const png = 'data:image/png;base64,AAAA';
  const withNew = V.withStroke(V.parseDrawing(png), stroke());
  const round = V.parseDrawing(V.serializeDrawing(withNew));
  assert.equal(round.base, png);
  assert.equal(round.strokes.length, 1);
});

test('withStroke does not change the earlier state (undo relies on that)', () => {
  const before = { v: 1, strokes: [stroke()] };
  const after = V.withStroke(before, stroke({ color: '#000' }));
  assert.equal(before.strokes.length, 1);
  assert.equal(after.strokes.length, 2);
});

test('points are rounded to 0.5 px (the stored precision), near-duplicates dropped, the last point kept', () => {
  assert.deepEqual(V.compactPoints([{ x: 1.234, y: 5.678 }]), [1, 5.5]);
  assert.deepEqual(V.compactPoints([{ x: 0, y: 0 }, { x: 0.2, y: 0.2 }, { x: 0.3, y: 0.1 }, { x: 10, y: 10 }]), [0, 0, 10, 10]);
  assert.deepEqual(V.compactPoints([{ x: 0, y: 0 }, { x: 0.4, y: 0 }]), [0, 0, 0.5, 0], 'a short last segment is kept');
  assert.deepEqual(V.compactPoints([{ x: 5, y: 5 }, { x: 5, y: 5 }]), [5, 5], 'a tap is a single point (a dot)');
  assert.deepEqual(V.compactPoints([]), []);
});

test('a typical page of handwriting is a few KB, not hundreds', () => {
  // 120 strokes of 60 points each: a dense page of notes.
  const strokes = Array.from({ length: 120 }, (_, i) => {
    const pts = []; for (let j = 0; j < 60; j++) pts.push({ x: 50 + j * 4.37, y: 30 + i * 7.91 + Math.sin(j) * 3.3 });
    return stroke({ pts: V.compactPoints(pts) });
  });
  const size = V.serializeDrawing({ v: 1, strokes }).length;
  assert.ok(size < 150_000, `got ${size} chars`);
  assert.ok(size < V.MAX_VECTOR_DRAWING_CHARS);
});

function fakeCtx(log) {
  return new Proxy({ log }, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return (...args) => { log.push([prop, ...args]); };
    },
    set(target, prop, value) { log.push(['set', prop, value]); return true; },
  });
}

test('strokes are drawn scaled to the current canvas size (sharp at any zoom)', () => {
  const log = [];
  V.drawStroke(fakeCtx(log), stroke({ w: 400, h: 500, size: 2, pts: [100, 100, 200, 50] }), 800, 1000);
  assert.deepEqual(log.find((e) => e[0] === 'moveTo'), ['moveTo', 200, 200]);
  assert.deepEqual(log.find((e) => e[0] === 'lineTo'), ['lineTo', 400, 100]);
  assert.deepEqual(log.find((e) => e[0] === 'set' && e[1] === 'lineWidth'), ['set', 'lineWidth', 4], 'line width scales with the page');
});

test('eraser strokes erase, and a single point draws a dot', () => {
  const log = [];
  V.drawStroke(fakeCtx(log), stroke({ tool: 'eraser', pts: [10, 10, 20, 20] }), 800, 1000);
  assert.ok(log.some((e) => e[0] === 'set' && e[1] === 'globalCompositeOperation' && e[2] === 'destination-out'));
  const dot = [];
  V.drawStroke(fakeCtx(dot), stroke({ pts: [10, 10] }), 800, 1000);
  assert.ok(dot.some((e) => e[0] === 'arc') && dot.some((e) => e[0] === 'fill'));
});

test('render draws every stroke in order after clearing, synchronously', () => {
  const log = [];
  const ok = V.renderDrawing(fakeCtx(log), { v: 1, strokes: [stroke({ color: '#a' }), stroke({ color: '#b' })] }, 800, 1000);
  assert.equal(ok, true);
  assert.equal(log[0][0], 'clearRect');
  const colors = log.filter((e) => e[0] === 'set' && e[1] === 'strokeStyle').map((e) => e[2]);
  assert.deepEqual(colors, ['#a', '#b']);
});

test('compactDrawing leaves normal drawings alone', () => {
  const d = { v: 1, strokes: [stroke()] };
  assert.equal(V.compactDrawing(d, 800, 1000), d);
});

test('stored points are half-pixel steps from the previous point, and read back exactly', () => {
  assert.deepEqual(V.encodePoints([10, 20, 10.5, 21, 9, 21]), [20, 40, 1, 2, -3, 0]);
  assert.deepEqual(V.decodePoints([20, 40, 1, 2, -3, 0]), [10, 20, 10.5, 21, 9, 21]);
  const d = { v: 1, strokes: [stroke({ pts: [100.5, 200, 101, 202.5, 140, 150] })] };
  const text = V.serializeDrawing(d);
  assert.ok(text.includes('"d":['), 'stored as d');
  assert.ok(!text.includes('"pts"'), 'not stored as absolute points');
  assert.deepEqual(V.parseDrawing(text).strokes[0].pts, [100.5, 200, 101, 202.5, 140, 150]);
});

test('drawings saved with absolute points still read back', () => {
  const text = JSON.stringify({ v: 1, strokes: [stroke({ pts: [10, 10, 20, 20] })] });
  assert.deepEqual(V.parseDrawing(text).strokes[0].pts, [10, 10, 20, 20]);
});

test('size: a 300-point stroke is about 1.5 KB, and a busy page of 150 such strokes fits under the cap', () => {
  const longStroke = () => {
    const pts = []; let x = 100, y = 100;
    for (let j = 0; j < 300; j++) { x += 2 + Math.sin(j / 3) * 3; y += Math.cos(j / 4) * 3; pts.push({ x, y }); }
    return stroke({ pts: V.compactPoints(pts) });
  };
  const one = V.serializeDrawing({ v: 1, strokes: [longStroke()] }).length;
  assert.ok(one < 2000, `one 300-point stroke: ${one} chars`);
  const page = V.serializeDrawing({ v: 1, strokes: Array.from({ length: 150 }, longStroke) }).length;
  assert.ok(page < V.MAX_VECTOR_DRAWING_CHARS, `150 strokes: ${page} chars`);
  assert.equal(V.MAX_VECTOR_DRAWING_CHARS, 250000);
});
