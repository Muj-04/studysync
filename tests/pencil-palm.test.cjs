// Apple Pencil and palm handling on the drawing surfaces (iPad).
// A pencil is a touch with touchType "stylus"; a finger or palm is "direct".
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadSource } = require('./load-source.cjs');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const pen = loadSource('src/lib/penInput.ts');

const pencil = { identifier: 1, clientX: 100, clientY: 100, touchType: 'stylus' };
const palm   = { identifier: 2, clientX: 300, clientY: 400, touchType: 'direct' };
const finger = { identifier: 3, clientX: 50,  clientY: 60,  touchType: 'direct' };
const types = (steps) => steps.map((step) => step.type + (step.touch ? ':' + step.touch.identifier : ''));

let time;
const surface = () => pen.createTouchDrawing(() => time);
beforeEach(() => { time = 1_000_000; pen.forgetStylus(); });

test('without a pencil nothing changes: one finger draws, a second touch ends the stroke', () => {
  const s = surface();
  assert.deepEqual(types(s.start([finger], [finger])), ['start:3']);
  assert.deepEqual(types(s.move([finger], [finger])), ['move:3']);
  assert.deepEqual(types(s.end([])), ['stop']);
  // Second finger lands mid-stroke (two fingers pan and zoom).
  assert.deepEqual(types(s.start([finger], [finger])), ['start:3']);
  assert.deepEqual(types(s.start([finger, palm], [finger, palm])), ['stop']);
  assert.deepEqual(types(s.move([finger, palm], [finger, palm])), ['stop']);
  // One of them lifts; the other moving on does not draw.
  assert.deepEqual(types(s.end([finger])), ['stop']);
  assert.deepEqual(types(s.move([finger], [finger])), []);
});

test('a browser that does not report touchType behaves the same', () => {
  const s = surface();
  const plain = { identifier: 7, clientX: 1, clientY: 2 };
  assert.deepEqual(types(s.start([plain], [plain])), ['start:7']);
  assert.deepEqual(types(s.move([plain], [plain])), ['move:7']);
  assert.deepEqual(types(s.end([])), ['stop']);
});

test('a palm that lands while the pencil writes does not end the stroke', () => {
  const s = surface();
  assert.deepEqual(types(s.start([pencil], [pencil])), ['start:1']);
  assert.deepEqual(types(s.start([pencil, palm], [pencil, palm])), [], 'palm lands');
  assert.deepEqual(types(s.move([pencil, palm], [pencil, palm])), ['move:1']);
  assert.deepEqual(types(s.move([palm, pencil], [palm, pencil])), ['move:1'], 'order does not matter');
  assert.deepEqual(types(s.end([pencil])), [], 'palm lifts');
  assert.deepEqual(types(s.move([pencil], [pencil])), ['move:1']);
  assert.deepEqual(types(s.end([])), ['stop'], 'pencil lifts');
});

test('the pencil lifts and the palm stays: the stroke ends, the palm does not draw', () => {
  const s = surface();
  s.start([pencil], [pencil]);
  s.start([pencil, palm], [pencil, palm]);
  assert.deepEqual(types(s.end([palm])), ['stop']);
  assert.deepEqual(types(s.move([palm], [palm])), ['stop'], 'a stop with no stroke open does nothing');
  // Next word: the pencil comes down again beside the resting palm.
  assert.deepEqual(types(s.start([palm, pencil], [palm, pencil])), ['start:1']);
});

test('right after pencil use a palm that lands first does not draw', () => {
  const s = surface();
  s.start([pencil], [pencil]);
  s.end([]);
  time += 2_000;
  assert.deepEqual(types(s.start([palm], [palm])), ['stop']);
  assert.deepEqual(types(s.move([palm], [palm])), ['stop']);
  assert.deepEqual(types(s.start([palm, pencil], [palm, pencil])), ['start:1']);
});

test('some time after the pencil was last used a finger draws again', () => {
  const s = surface();
  s.start([pencil], [pencil]);
  s.end([]);
  time += pen.PEN_ONLY_MS - 1;
  assert.deepEqual(types(s.start([finger], [finger])), ['stop']);
  s.end([]);
  time += 2;
  assert.deepEqual(types(s.start([finger], [finger])), ['start:3']);
});

test('a pencil takes over from a palm that had started a stroke', () => {
  const s = surface();
  assert.deepEqual(types(s.start([palm], [palm])), ['start:2'], 'no pencil seen yet: it looks like a finger');
  assert.deepEqual(types(s.start([palm, pencil], [palm, pencil])), ['stop', 'start:1']);
  assert.deepEqual(types(s.move([palm, pencil], [palm, pencil])), ['move:1']);
});

test('split view: a palm on one page does not draw while the pencil writes on the other', () => {
  const left = surface();
  const right = surface();
  assert.deepEqual(types(left.start([pencil], [pencil])), ['start:1']);
  // The palm lands on the right page; the pencil is not one of that page's touches.
  assert.deepEqual(types(right.start([palm], [pencil, palm])), ['stop']);
  assert.deepEqual(types(right.move([palm], [pencil, palm])), ['stop']);
  assert.deepEqual(types(left.move([pencil], [pencil, palm])), ['move:1']);
  // And for a while after, as on one page.
  left.end([palm]);
  assert.deepEqual(types(right.move([palm], [palm])), ['stop']);
});

test('a cancelled touch is forgotten without ending a stroke', () => {
  const s = surface();
  s.start([finger], [finger]);
  s.cancel([]);
  // The next touch starts cleanly, without a stop for the forgotten one.
  assert.deepEqual(types(s.start([finger], [finger])), ['start:3']);
});

test('a pencil with a resting palm is not a two-finger pan', () => {
  const gestures = loadSource('src/lib/touchGestures.ts', { '@/lib/penInput': pen });
  const scrollEl = { scrollLeft: 100, scrollTop: 100 };
  const options = { scrollEl, getZoom: () => 1, clampZoom: (z) => z, allowPinchZoom: false };
  const event = (a, b) => ({ touches: [a, b], preventDefault() {} });
  const at = (touch, x, y) => ({ ...touch, clientX: x, clientY: y });

  const state = gestures.createTwoFingerGestureState();
  gestures.seedTwoFingerGesture(event(at(pencil, 100, 100), at(palm, 300, 400)), state);
  gestures.handleTwoFingerPanZoom(event(at(pencil, 100, 160), at(palm, 300, 400)), state, options);
  gestures.handleTwoFingerPanZoom(event(at(pencil, 100, 220), at(palm, 300, 400)), state, options);
  assert.deepEqual(scrollEl, { scrollLeft: 100, scrollTop: 100 }, 'the page stays put while writing');

  // Two fingers still pan.
  const fingers = gestures.createTwoFingerGestureState();
  gestures.seedTwoFingerGesture(event(at(finger, 100, 100), at(palm, 300, 100)), fingers);
  gestures.handleTwoFingerPanZoom(event(at(finger, 100, 140), at(palm, 300, 140)), fingers, options);
  gestures.handleTwoFingerPanZoom(event(at(finger, 100, 180), at(palm, 300, 180)), fingers, options);
  assert.ok(scrollEl.scrollTop < 100, 'two fingers moved the page');
});

test('every drawing surface takes its touches through these rules', () => {
  for (const file of ['src/components/PDFWithDrawing.tsx', 'src/components/PDFScrollViewer.tsx', 'src/components/BlankPageCanvas.tsx']) {
    const source = read(file);
    const canvases = file.endsWith('PDFScrollViewer.tsx') ? 2 : 1;
    assert.equal(source.match(/touches\.start\(e\.targetTouches, e\.touches\)/g).length, canvases, file);
    assert.equal(source.match(/touches\.move\(e\.targetTouches, e\.touches\)/g).length, canvases, file);
    assert.equal(source.match(/touches\.end\(e\.touches\)/g).length, canvases, file);
    // The old rule: any second touch ended the stroke.
    assert.doesNotMatch(source, /if \(e\.touches\.length !== 1\) \{\s+stopDraw\(\);/, file);
  }
});
