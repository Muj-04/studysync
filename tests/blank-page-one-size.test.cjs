const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadSource } = require('./load-source.cjs');

const picture = loadSource('src/lib/blankPagePicture.ts');
const read = file => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

/** A 2D context that writes down what is drawn on it, with the transform in force. */
function recordingContext() {
  const calls = [];
  const stack = [];
  let transform = [1, 0, 0, 1, 0, 0];
  const ctx = {
    lineWidth: 1,
    save() { stack.push({ transform, lineWidth: ctx.lineWidth }); },
    restore() { const state = stack.pop(); transform = state.transform; ctx.lineWidth = state.lineWidth; },
    setTransform(...next) { transform = next; },
    beginPath() { calls.push(['begin']); },
    moveTo(x, y) { calls.push(['move', x * transform[0], y * transform[3]]); },
    lineTo(x, y) { calls.push(['line', x * transform[0], y * transform[3]]); },
    arc(x, y, r) { calls.push(['dot', x * transform[0], y * transform[3], r * transform[0]]); },
    stroke() { calls.push(['stroke', ctx.lineWidth * transform[0]]); },
    fill() { calls.push(['fill']); },
  };
  return { ctx, calls, depth: () => stack.length };
}
const pen = width => ctx => { ctx.lineWidth = width; };

test('a blank page has one shape and one saved size', () => {
  assert.equal(picture.BLANK_PAGE_W, 816);
  assert.equal(picture.BLANK_PAGE_H, 1056);
  assert.equal(picture.BLANK_PICTURE_W, 1632);
  assert.equal(picture.BLANK_PICTURE_H, 2112);
  assert.equal(picture.BLANK_PAGE_RATIO, 1056 / 816);
});

test('a stroke drawn on a small scroll-mode canvas lands at the same place on the full-size picture', () => {
  // Half zoom in a narrow panel: the page is 408 wide on screen.
  const surface = { w: 408, h: 408 * picture.BLANK_PAGE_RATIO };
  const { ctx, calls, depth } = recordingContext();
  const marked = picture.paintStrokeOnPicture(ctx, surface,
    { line: false, points: [{ x: 204, y: 264 }, { x: 306, y: 264 }, { x: 306, y: 396 }], lineEnd: null }, pen(3));
  assert.equal(marked, true);
  // The middle of the screen page is the middle of the saved page.
  assert.deepEqual(calls.find(call => call[0] === 'dot').slice(1, 3), [816, 1056]);
  const lines = calls.filter(call => call[0] === 'line').map(call => call.slice(1));
  assert.deepEqual(lines, [[1224, 1056], [1224, 1584]]);
  // A 3px pen on a page shown at a quarter of the saved width is 12 saved pixels wide.
  assert.deepEqual(calls.filter(call => call[0] === 'stroke').map(call => call[1]), [12, 12]);
  assert.equal(depth(), 0, 'the context is left as it was found');
});

test('each part of a stroke is its own shape, as it was while drawing', () => {
  // A marker is see-through: where two parts overlap it gets darker. Drawn
  // live, every move is its own shape. The saved page must match that.
  const { ctx, calls } = recordingContext();
  picture.paintStrokeOnPicture(ctx, { w: 816, h: 1056 },
    { line: false, points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }, { x: 30, y: 0 }], lineEnd: null }, pen(2));
  assert.equal(calls.filter(call => call[0] === 'fill').length, 1, 'one starting dot');
  assert.equal(calls.filter(call => call[0] === 'stroke').length, 3, 'three separate segments');
  assert.equal(calls.filter(call => call[0] === 'begin').length, 4);
});

test('the line tool is one segment, and a line that was never dragged leaves the page alone', () => {
  const drawn = recordingContext();
  assert.equal(picture.paintStrokeOnPicture(drawn.ctx, { w: 816, h: 1056 },
    { line: true, points: [{ x: 10, y: 10 }], lineEnd: { x: 100, y: 50 } }, pen(2)), true);
  assert.deepEqual(drawn.calls.filter(call => call[0] !== 'begin'), [['move', 20, 20], ['line', 200, 100], ['stroke', 4]]);

  const untouched = recordingContext();
  assert.equal(picture.paintStrokeOnPicture(untouched.ctx, { w: 816, h: 1056 },
    { line: true, points: [{ x: 10, y: 10 }], lineEnd: null }, pen(2)), false);
  assert.equal(picture.paintStrokeOnPicture(untouched.ctx, { w: 816, h: 1056 }, { line: false, points: [], lineEnd: null }, pen(2)), false);
  assert.equal(picture.paintStrokeOnPicture(untouched.ctx, { w: 0, h: 0 }, { line: false, points: [{ x: 1, y: 1 }], lineEnd: null }, pen(2)), false);
  assert.deepEqual(untouched.calls, []);
});

test('scroll mode saves the full-size picture, never the canvas on screen', () => {
  const source = read('src/components/PDFScrollViewer.tsx');
  // The only picture a blank page saves is the full-size copy.
  const saves = [...source.matchAll(/(\w+)\.toDataURL\(/g)].map(match => match[1]);
  assert.deepEqual(saves, ['picture']);
  assert.match(source, /picture\.width = BLANK_PICTURE_W;\s+picture\.height = BLANK_PICTURE_H;/);
  assert.match(source, /paintStrokeOnPicture\(pictureCtx, dims,/);
  // The page is as tall in scroll mode as in page mode.
  const blankPart = source.slice(source.indexOf("if (vp.type === 'blank') {"));
  assert.doesNotMatch(blankPart, /1\.414/);
  assert.match(source, /const h = w \* BLANK_PAGE_RATIO;/);
  assert.match(source, /const blankH = pageW \* BLANK_PAGE_RATIO;/);
  // No stroke starts while the saved picture is still being decoded.
  assert.match(source, /if \(vp\.type === 'blank' && !strokeMode && blankLoadingRef\.current\) return;/);
});

test('page mode keeps the saved size on every screen', () => {
  const source = read('src/components/BlankPageCanvas.tsx');
  assert.doesNotMatch(source, /devicePixelRatio/, 'the saved picture must not depend on the screen');
  assert.match(source, /canvas\.width\s+= PAGE_W \* BLANK_PICTURE_SCALE;/);
  assert.match(source, /canvas\.height = PAGE_H \* BLANK_PICTURE_SCALE;/);
  assert.match(source, /ctx\.scale\(BLANK_PICTURE_SCALE, BLANK_PICTURE_SCALE\);/);
});
