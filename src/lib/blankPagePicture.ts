/**
 * A blank page is stored as one picture. That picture has one shape and one
 * size on every device, in page mode and in scroll mode.
 *
 * It used to be a copy of whatever canvas was on screen: as tall as a letter
 * page in page mode and 9% taller in scroll mode, and as large as the panel,
 * the zoom and the screen's pixel density happened to make it. One stroke at
 * 50% zoom, or on a laptop after an iPad, replaced the whole page with a
 * smaller picture, and the handwriting stayed blurred for good.
 */
export const BLANK_PAGE_W = 816;
export const BLANK_PAGE_H = 1056;
/** Height of a blank page for a given width, wherever it is shown. */
export const BLANK_PAGE_RATIO = BLANK_PAGE_H / BLANK_PAGE_W;
/** Saved pixels per page unit. The same everywhere, so a page is never resampled between devices. */
export const BLANK_PICTURE_SCALE = 2;
export const BLANK_PICTURE_W = BLANK_PAGE_W * BLANK_PICTURE_SCALE;
export const BLANK_PICTURE_H = BLANK_PAGE_H * BLANK_PICTURE_SCALE;

export interface Point { x: number; y: number }

export interface ScreenStroke {
  /** The straight-line tool: one segment from the first point to `lineEnd`. */
  line: boolean;
  /** Where the pen went, in the units of the surface it was drawn on. */
  points: Point[];
  lineEnd: Point | null;
}

/**
 * Repeats, on the full-size picture, a stroke that was drawn on a canvas of
 * another size (scroll mode shows the page as wide as the panel and zoom).
 * It draws the same shapes in the same order as the live stroke, so the saved
 * page shows what the person saw.
 *
 * `style` sets colour, width and blending for one shape, in the units of the
 * surface; the picture's scale is applied here.
 *
 * Returns false when the stroke leaves no mark (a line that was never dragged).
 */
export function paintStrokeOnPicture(
  ctx: CanvasRenderingContext2D,
  surface: { w: number; h: number },
  stroke: ScreenStroke,
  style: (ctx: CanvasRenderingContext2D) => void,
): boolean {
  const first = stroke.points[0];
  if (!first || !(surface.w > 0) || !(surface.h > 0)) return false;
  if (stroke.line && !stroke.lineEnd) return false;
  ctx.save();
  ctx.setTransform(BLANK_PICTURE_W / surface.w, 0, 0, BLANK_PICTURE_H / surface.h, 0, 0);
  const segment = (from: Point, to: Point) => {
    ctx.save();
    style(ctx);
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
    ctx.restore();
  };
  if (stroke.line) {
    segment(first, stroke.lineEnd!);
  } else {
    ctx.save();
    style(ctx);
    ctx.beginPath();
    ctx.arc(first.x, first.y, Math.max(ctx.lineWidth / 2, 1), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    let last = first;
    for (const point of stroke.points.slice(1)) {
      segment(last, point);
      last = point;
    }
  }
  ctx.restore();
  return true;
}
