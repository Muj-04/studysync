import type { PenType, Tool } from '@/lib/drawing';

/**
 * Page drawings stored as strokes (points) instead of a full-page PNG.
 *
 * A PNG of the whole page was re-encoded on every stroke (twice, with undo),
 * which froze the page for hundreds of milliseconds on large or high-DPI
 * canvases, filled the ~5 MB browser storage after a few pages, and made the
 * scroll view flicker while the saved image was decoded again.
 *
 * Stored in the same `canvas_data` text as before:
 * - ''                       → nothing drawn
 * - 'data:image/…'           → an older drawing (PNG). Still shown, as the
 *                              base layer under any new strokes.
 * - '{"v":1,…}'              → this format.
 *
 * Coordinates are in the canvas' CSS pixels at the time of drawing (w × h);
 * they are scaled to the current canvas size when drawn, so strokes stay
 * sharp at any zoom. In memory a stroke's points are `pts` (absolute);
 * stored, they are `d`: whole numbers in half-pixel steps, each point as the
 * difference from the previous one, which is about half the size.
 */

export type StrokeTool = Extract<Tool, 'pen' | 'line' | 'eraser'>;

export interface VectorStroke {
  tool: StrokeTool;
  penType: PenType;
  color: string;
  size: number;
  /** Canvas CSS size when the stroke was drawn. */
  w: number;
  h: number;
  /** Flat list of points: x0, y0, x1, y1, … */
  pts: number[];
}

export interface VectorDrawing {
  v: 1;
  /** An older PNG drawing kept underneath the strokes. */
  base?: string;
  strokes: VectorStroke[];
}

export const EMPTY_DRAWING: VectorDrawing = Object.freeze({ v: 1, strokes: [] }) as VectorDrawing;

/** Serialized size above which strokes are merged into a PNG base layer. */
export const MAX_VECTOR_DRAWING_CHARS = 250_000;

/** Stored point precision: half a CSS pixel. */
const STEPS_PER_PX = 2;

/** Points → stored form: half-pixel integers, each relative to the previous point. */
export function encodePoints(pts: readonly number[]): number[] {
  const out: number[] = [];
  let px = 0, py = 0;
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const x = Math.round(pts[i] * STEPS_PER_PX), y = Math.round(pts[i + 1] * STEPS_PER_PX);
    out.push(x - px, y - py);
    px = x; py = y;
  }
  return out;
}

/** Stored form → absolute points in CSS pixels. */
export function decodePoints(d: readonly number[]): number[] {
  const out: number[] = [];
  let x = 0, y = 0;
  for (let i = 0; i + 1 < d.length; i += 2) {
    x += d[i]; y += d[i + 1];
    out.push(x / STEPS_PER_PX, y / STEPS_PER_PX);
  }
  return out;
}

const TOOLS = new Set(['pen', 'line', 'eraser']);
const PEN_TYPES = new Set(['normal', 'marker', 'highlighter']);

const validNumbers = (a: unknown): a is number[] =>
  Array.isArray(a) && a.length >= 2 && a.length % 2 === 0 && a.every((n) => typeof n === 'number' && Number.isFinite(n));

/** A stored stroke (points in `d`, or absolute `pts`) → in-memory stroke, or null if invalid. */
function readStroke(value: unknown): VectorStroke | null {
  if (!value || typeof value !== 'object') return null;
  const s = value as Record<string, unknown>;
  const ok = TOOLS.has(s.tool as string) && PEN_TYPES.has(s.penType as string)
    && typeof s.color === 'string' && typeof s.size === 'number' && Number.isFinite(s.size)
    && typeof s.w === 'number' && s.w > 0 && typeof s.h === 'number' && s.h > 0;
  if (!ok) return null;
  const pts = validNumbers(s.d) ? decodePoints(s.d) : validNumbers(s.pts) ? s.pts : null;
  if (!pts) return null;
  return { tool: s.tool as StrokeTool, penType: s.penType as PenType, color: s.color as string, size: s.size as number, w: s.w as number, h: s.h as number, pts };
}

/** Read any stored drawing (empty, older PNG, or strokes). Never throws. */
export function parseDrawing(data: string | null | undefined): VectorDrawing {
  if (!data) return EMPTY_DRAWING;
  if (data.startsWith('data:image/')) return { v: 1, base: data, strokes: [] };
  if (data.startsWith('{')) {
    try {
      const parsed = JSON.parse(data) as { v?: unknown; base?: unknown; strokes?: unknown };
      if (parsed.v === 1 && Array.isArray(parsed.strokes)) {
        const base = typeof parsed.base === 'string' && parsed.base.startsWith('data:image/') ? parsed.base : undefined;
        const strokes = parsed.strokes.map(readStroke).filter((x): x is VectorStroke => x !== null);
        return { v: 1, ...(base ? { base } : {}), strokes };
      }
    } catch { /* fall through */ }
  }
  return EMPTY_DRAWING;
}

/** Text to store. An empty drawing is '' (the row is removed). */
export function serializeDrawing(drawing: VectorDrawing): string {
  if (!drawing.base && drawing.strokes.length === 0) return '';
  const strokes = drawing.strokes.map(({ pts, ...rest }) => ({ ...rest, d: encodePoints(pts) }));
  return JSON.stringify(drawing.base ? { v: 1, base: drawing.base, strokes } : { v: 1, strokes });
}

/**
 * True when `local` holds everything `remote` holds: the same base layer and
 * the same strokes in the same order, possibly followed by more. Strokes are
 * only ever appended (the eraser is a stroke too), so this is what a page
 * looks like after drawing on top of `remote`. Saving such a page over
 * `remote` loses nothing. False whenever that cannot be shown (undo, a merge
 * into the base layer, an older PNG that differs).
 */
export function drawingExtends(local: string | null | undefined, remote: string | null | undefined): boolean {
  if (!local || !remote) return false;
  if (local === remote) return true;
  const mine = parseDrawing(local);
  const theirs = parseDrawing(remote);
  if ((mine.base ?? '') !== (theirs.base ?? '') || mine.strokes.length < theirs.strokes.length) return false;
  if (isDrawingEmpty(theirs)) return false; // unreadable remote data: nothing can be shown
  return theirs.strokes.every((stroke, index) => JSON.stringify(stroke) === JSON.stringify(mine.strokes[index]));
}

export function isDrawingEmpty(drawing: VectorDrawing): boolean {
  return !drawing.base && drawing.strokes.length === 0;
}

export function withStroke(drawing: VectorDrawing, stroke: VectorStroke): VectorDrawing {
  return { ...drawing, strokes: [...drawing.strokes, stroke] };
}

const round1 = (n: number) => Math.round(n * STEPS_PER_PX) / STEPS_PER_PX;

/**
 * Points for a stroke: rounded to 0.5 px (the stored precision), and points closer than `minDistance`
 * to the previous kept point are dropped (the last point is always kept).
 */
export function compactPoints(points: ReadonlyArray<{ x: number; y: number }>, minDistance = 0.75): number[] {
  const out: number[] = [];
  let lastX = NaN, lastY = NaN;
  points.forEach((p, i) => {
    const x = round1(p.x), y = round1(p.y);
    const isLast = i === points.length - 1;
    if (out.length && !isLast && Math.hypot(x - lastX, y - lastY) < minDistance) return;
    if (out.length && isLast && x === lastX && y === lastY) return;
    out.push(x, y);
    lastX = x; lastY = y;
  });
  return out;
}

/** Same look as the live drawing tools (pen / marker / highlighter / eraser). */
export function applyDrawingStyle(
  ctx: CanvasRenderingContext2D, tool: Tool, penType: PenType, color: string, strokeSize: number,
) {
  if (tool === 'eraser') {
    ctx.globalCompositeOperation = 'destination-out';
    ctx.globalAlpha = 1;
    ctx.strokeStyle = 'rgba(0,0,0,1)';
    ctx.fillStyle = 'rgba(0,0,0,1)';
    ctx.lineWidth = strokeSize * 4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  } else if (penType === 'normal') {
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = strokeSize;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  } else if (penType === 'marker') {
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 0.55;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = strokeSize * 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  } else {
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 0.28;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = strokeSize * 7;
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';
  }
}

/** Draw one stroke scaled from its own canvas size to the target size. */
export function drawStroke(ctx: CanvasRenderingContext2D, stroke: VectorStroke, w: number, h: number) {
  const sx = w / stroke.w, sy = h / stroke.h;
  const pts = stroke.pts;
  if (pts.length < 2) return;
  ctx.save();
  applyDrawingStyle(ctx, stroke.tool, stroke.penType, stroke.color, stroke.size * ((sx + sy) / 2));
  ctx.beginPath();
  if (pts.length === 2) {
    ctx.arc(pts[0] * sx, pts[1] * sy, Math.max(ctx.lineWidth / 2, 1), 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.moveTo(pts[0] * sx, pts[1] * sy);
    for (let i = 2; i < pts.length; i += 2) ctx.lineTo(pts[i] * sx, pts[i + 1] * sy);
    ctx.stroke();
  }
  ctx.restore();
}

// ── Older PNG drawings used as a base layer ───────────────────────────────────

const baseImages = new Map<string, HTMLImageElement>();
const baseWaiters = new Map<string, Set<() => void>>();
const MAX_CACHED_BASES = 24;

/**
 * The decoded image for a PNG base, or null while it loads. `onReady` is
 * called once when a not-yet-loaded image becomes available.
 */
export function getBaseImage(src: string, onReady?: () => void): HTMLImageElement | null {
  const cached = baseImages.get(src);
  if (cached) {
    // Keep recently used bases: re-insert to the end of the Map.
    baseImages.delete(src); baseImages.set(src, cached);
    return cached;
  }
  let waiters = baseWaiters.get(src);
  if (!waiters) {
    waiters = new Set();
    baseWaiters.set(src, waiters);
    const img = new Image();
    img.onload = () => {
      baseImages.set(src, img);
      while (baseImages.size > MAX_CACHED_BASES) baseImages.delete(baseImages.keys().next().value as string);
      const done = baseWaiters.get(src);
      baseWaiters.delete(src);
      done?.forEach((fn) => fn());
    };
    img.onerror = () => { baseWaiters.delete(src); };
    img.src = src;
  }
  if (onReady) waiters.add(onReady);
  return null;
}

/**
 * Clear the canvas and draw the whole drawing (synchronous: no blank frame).
 * Returns false if the PNG base is still loading; `onBaseReady` then fires
 * once it can be drawn, so the caller can draw again.
 */
export function renderDrawing(
  ctx: CanvasRenderingContext2D, drawing: VectorDrawing, w: number, h: number, onBaseReady?: () => void,
): boolean {
  ctx.clearRect(0, 0, w, h);
  let complete = true;
  if (drawing.base) {
    const img = getBaseImage(drawing.base, onBaseReady);
    if (img) ctx.drawImage(img, 0, 0, w, h);
    else complete = false;
  }
  for (const stroke of drawing.strokes) drawStroke(ctx, stroke, w, h);
  return complete;
}

/**
 * Keep a page's stored drawing bounded: when it grows past
 * MAX_VECTOR_DRAWING_CHARS (thousands of strokes), merge everything into a
 * PNG base layer once. Returns the drawing unchanged if it is small enough,
 * or if the base image hasn't loaded yet (try again on a later stroke).
 */
export function compactDrawing(drawing: VectorDrawing, w: number, h: number, scale = 1): VectorDrawing {
  if (serializeDrawing(drawing).length <= MAX_VECTOR_DRAWING_CHARS || typeof document === 'undefined') return drawing;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return drawing;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  if (!renderDrawing(ctx, drawing, w, h)) return drawing;
  return { v: 1, base: canvas.toDataURL('image/png'), strokes: [] };
}
