/**
 * Which touch draws: Apple Pencil and palm handling for the drawing surfaces.
 *
 * Safari on iPad reports a pencil as a touch with touchType "stylus" and a
 * finger or palm as "direct". The drawing code used to treat them alike: one
 * touch draws, a second touch ends the stroke. Resting a palm while writing
 * therefore cut every stroke short, and a palm that landed first drew a mark.
 *
 * The rules here:
 * - A pencil on the surface draws. Other touches are ignored while it is down:
 *   they neither end its stroke nor draw.
 * - For a short time after a pencil was used, fingers and palms do not draw
 *   (a palm lands before the pencil between words).
 * - With no pencil involved nothing changes: one finger draws, a second touch
 *   ends the stroke (two fingers pan and zoom).
 *
 * Browsers without touchType (everything but Safari) never report a stylus, so
 * they always take the last rule.
 */
export interface TouchPoint {
  identifier: number;
  clientX: number;
  clientY: number;
  /** Safari only: "stylus" for a pencil, "direct" for a finger or palm. */
  touchType?: string;
}

export type TouchStep =
  | { type: 'start'; touch: TouchPoint }
  | { type: 'move'; touch: TouchPoint }
  | { type: 'stop' };

/** After a pencil was used, fingers and palms do not draw for this long. */
export const PEN_ONLY_MS = 30_000;

export function isStylus(touch: TouchPoint): boolean {
  return touch.touchType === 'stylus';
}

/** True when one of the touches is a pencil. */
export function hasStylus(touches: ArrayLike<TouchPoint>): boolean {
  for (let i = 0; i < touches.length; i++) if (isStylus(touches[i])) return true;
  return false;
}

// When a pencil last touched any drawing surface. Shared: split view has two
// surfaces, and a palm on one must not draw while the pencil writes on the other.
let lastStylusAt = Number.NEGATIVE_INFINITY;

/** For tests. */
export function forgetStylus() {
  lastStylusAt = Number.NEGATIVE_INFINITY;
}

export interface TouchDrawing {
  /** touchstart: the touches on this surface, and all touches on the screen. */
  start(onSurface: ArrayLike<TouchPoint>, all: ArrayLike<TouchPoint>): TouchStep[];
  /** touchmove. */
  move(onSurface: ArrayLike<TouchPoint>, all: ArrayLike<TouchPoint>): TouchStep[];
  /** touchend: the touches still on the screen. */
  end(remaining: ArrayLike<TouchPoint>): TouchStep[];
  /** touchcancel: forget the touch without ending the stroke (as before, when it was not handled). */
  cancel(remaining: ArrayLike<TouchPoint>): void;
}

/** One per drawing surface. */
export function createTouchDrawing(now: () => number = Date.now): TouchDrawing {
  let drawingId: number | null = null;
  let drawingWithStylus = false;

  function pick(onSurface: ArrayLike<TouchPoint>, all: ArrayLike<TouchPoint>): TouchPoint | null {
    for (let i = 0; i < onSurface.length; i++) {
      if (isStylus(onSurface[i])) { lastStylusAt = now(); return onSurface[i]; }
    }
    // A pencil is writing somewhere else: what touches this surface is a palm.
    if (hasStylus(all)) { lastStylusAt = now(); return null; }
    if (now() - lastStylusAt < PEN_ONLY_MS) return null;
    return all.length === 1 ? all[0] : null;
  }

  function contains(touches: ArrayLike<TouchPoint>, identifier: number): boolean {
    for (let i = 0; i < touches.length; i++) if (touches[i].identifier === identifier) return true;
    return false;
  }

  return {
    start(onSurface, all) {
      const touch = pick(onSurface, all);
      if (!touch) { drawingId = null; return [{ type: 'stop' }]; }
      // Another touch landed (a palm): the pencil carries on.
      if (touch.identifier === drawingId) return [];
      // A pencil takes over from a finger or palm that was drawing.
      const steps: TouchStep[] = drawingId !== null ? [{ type: 'stop' }] : [];
      drawingId = touch.identifier;
      drawingWithStylus = isStylus(touch);
      return [...steps, { type: 'start', touch }];
    },
    move(onSurface, all) {
      const touch = pick(onSurface, all);
      if (!touch) { drawingId = null; return [{ type: 'stop' }]; }
      if (touch.identifier !== drawingId) return [];
      return [{ type: 'move', touch }];
    },
    end(remaining) {
      // The palm lifted: the pencil carries on.
      if (drawingId !== null && contains(remaining, drawingId)) return [];
      if (drawingWithStylus && drawingId !== null) lastStylusAt = now();
      drawingId = null;
      drawingWithStylus = false;
      return [{ type: 'stop' }];
    },
    cancel(remaining) {
      if (drawingId !== null && contains(remaining, drawingId)) return;
      drawingId = null;
      drawingWithStylus = false;
    },
  };
}
