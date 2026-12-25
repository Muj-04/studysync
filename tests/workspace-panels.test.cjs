const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./load-source.cjs');
const { createHookHarness } = require('./hook-harness.cjs');

test('resizing respects each panel direction, collapse thresholds, and listener cleanup', t => {
  const harness = createHookHarness();
  const previousDocument = global.document;
  const listeners = new Map();
  global.document = {
    addEventListener: (name, handler) => listeners.set(name, handler),
    removeEventListener: (name, handler) => { if (listeners.get(name) === handler) listeners.delete(name); },
  };
  t.after(() => { harness.unmount(); global.document = previousDocument; });
  const { useResizablePanels } = loadSource('src/app/(app)/workspace/useResizablePanels.ts', { react: harness.react });
  let leftOpen = true, rightOpen = true;
  const setLeft = open => { leftOpen = open; };
  const setRight = open => { rightOpen = open; };
  const render = () => harness.render(() => useResizablePanels(setLeft, setRight));
  let panels = render();
  panels.startLeftDrag({ clientX: 256, preventDefault() {} });
  render();
  listeners.get('pointermove')({ clientX: 500 });
  panels = render();
  assert.equal(panels.sidebarWidth, 350);
  listeners.get('pointermove')({ clientX: 100 });
  panels = render();
  assert.equal(leftOpen, false);
  assert.equal(panels.sidebarWidth, 256);
  listeners.get('pointerup')();
  panels = render();
  assert.equal(listeners.size, 0);
  panels.startRightDrag({ clientX: 500, preventDefault() {} });
  render();
  listeners.get('pointermove')({ clientX: 450 });
  panels = render();
  assert.equal(panels.rightPanelWidth, 270);
  assert.equal(rightOpen, true);
  listeners.get('pointermove')({ clientX: 600 });
  panels = render();
  assert.equal(rightOpen, false);
  assert.equal(panels.rightPanelWidth, 220);
  harness.unmount();
  assert.equal(listeners.size, 0);
});

test('a finger or pencil resizes the panels, and a cancelled touch ends the drag', t => {
  const harness = createHookHarness();
  const previousDocument = global.document;
  const listeners = new Map();
  global.document = {
    addEventListener: (name, handler) => listeners.set(name, handler),
    removeEventListener: (name, handler) => { if (listeners.get(name) === handler) listeners.delete(name); },
  };
  t.after(() => { harness.unmount(); global.document = previousDocument; });
  const { useResizablePanels } = loadSource('src/app/(app)/workspace/useResizablePanels.ts', { react: harness.react });
  const render = () => harness.render(() => useResizablePanels(() => {}, () => {}));
  let panels = render();
  panels.startLeftDrag({ clientX: 256, pointerType: 'touch', preventDefault() {} });
  render();
  // Pointer events cover mouse, touch and pen; mouse events alone never fire for a finger drag.
  assert.deepEqual([...listeners.keys()].sort(), ['pointercancel', 'pointermove', 'pointerup']);
  listeners.get('pointermove')({ clientX: 300, pointerType: 'touch' });
  panels = render();
  assert.equal(panels.sidebarWidth, 300);
  // The system takes the touch away (a notification, a gesture): the drag must not stay stuck.
  listeners.get('pointercancel')();
  panels = render();
  assert.equal(panels.isDraggingLeft, false);
  assert.equal(listeners.size, 0);
  assert.equal(panels.sidebarWidth, 300, 'the width reached so far is kept');
});
