import type { RoomStrokePayload } from '@/lib/supabase/db';

/** Upgrade optimistic strokes with server sequence numbers and converge on one order. */
export function mergeRoomStroke(strokes: RoomStrokePayload[], incoming: RoomStrokePayload) {
  const existing = strokes.find((stroke) => stroke.id === incoming.id);
  if (existing && (incoming.seq === undefined || existing.seq === incoming.seq)) return strokes;
  const merged = existing ? strokes.map((stroke) => stroke.id === incoming.id ? incoming : stroke) : [...strokes, incoming];
  return merged.sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity) || a.id.localeCompare(b.id));
}

// The same limits the database applies (see the room_strokes trigger). They
// are far above anything the drawing tools produce.
export const ROOM_STROKE_LIMITS = { points: 20000, coordinate: 1_000_000, size: 1000, canvas: 100_000, color: 64 } as const;

const finite = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;

/**
 * A stroke as it arrives from the database or another member, checked before
 * it is drawn. Every member's canvas replays every stroke of the room, so one
 * malformed row ("points": [null]) used to throw inside the replay and take
 * the room down for everyone, on every join. Returns null for anything that
 * is not a drawable stroke.
 *
 * `rowId` is the id of the database row. It is the stroke's identity: a
 * payload that names another stroke's id must not replace that stroke.
 */
export function checkedRoomStroke(value: unknown, rowId?: string): RoomStrokePayload | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = rowId ?? raw.id;
  if (typeof id !== 'string' || id.length === 0 || id.length > 64) return null;
  if (raw.tool !== 'pen' && raw.tool !== 'eraser' && raw.tool !== 'line') return null;
  const penType = raw.penType === undefined || raw.penType === null ? 'normal' : raw.penType;
  if (penType !== 'normal' && penType !== 'marker' && penType !== 'highlighter') return null;
  if (typeof raw.color !== 'string' || raw.color.length > ROOM_STROKE_LIMITS.color) return null;
  if (!finite(raw.size, 0, ROOM_STROKE_LIMITS.size) || raw.size === 0) return null;
  if (!finite(raw.canvasW, 1, ROOM_STROKE_LIMITS.canvas) || !finite(raw.canvasH, 1, ROOM_STROKE_LIMITS.canvas)) return null;
  if (raw.compositeMode !== undefined && raw.compositeMode !== null && raw.compositeMode !== 'source-over' && raw.compositeMode !== 'destination-out') return null;
  if (!Array.isArray(raw.points) || raw.points.length === 0 || raw.points.length > ROOM_STROKE_LIMITS.points) return null;
  const points: Array<{ x: number; y: number }> = [];
  for (const point of raw.points as unknown[]) {
    if (typeof point !== 'object' || point === null) return null;
    const { x, y } = point as { x?: unknown; y?: unknown };
    if (!finite(x, -ROOM_STROKE_LIMITS.coordinate, ROOM_STROKE_LIMITS.coordinate) || !finite(y, -ROOM_STROKE_LIMITS.coordinate, ROOM_STROKE_LIMITS.coordinate)) return null;
    points.push({ x, y });
  }
  const seq = Number(raw.seq);
  return {
    ...(raw.seq !== undefined && raw.seq !== null && Number.isFinite(seq) ? { seq } : {}),
    id, tool: raw.tool, penType, color: raw.color, size: raw.size, points,
    ...(raw.compositeMode ? { compositeMode: raw.compositeMode } : {}),
    canvasW: raw.canvasW, canvasH: raw.canvasH,
  };
}
