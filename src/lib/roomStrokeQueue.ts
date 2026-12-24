import type { RoomStrokePayload } from '@/lib/supabase/db';

export type RoomStrokeSendResult = { seq: number } | { error: 'retry' | 'refused' };

type Options = {
  /** Save one stroke. 'retry': it may work later (connection, timeout). 'refused': it never will (the room ended, the stroke is not valid). */
  send: (pageKey: string, stroke: RoomStrokePayload) => Promise<RoomStrokeSendResult>;
  /** The stroke is saved; `seq` is its place in the room's order. */
  onSaved: (pageKey: string, stroke: RoomStrokePayload, seq: number) => void;
  /** Called whenever the numbers below change. */
  onChange?: (state: { waiting: number; stalled: number; refused: number }) => void;
  /** Pauses between attempts, in milliseconds; the last one repeats. */
  delays?: number[];
  schedule?: (callback: () => void, delay: number) => unknown;
  cancel?: (handle: unknown) => void;
};

/**
 * Strokes drawn in a room that are not saved yet.
 *
 * A stroke that failed to save used to stay on the drawer's own screen only:
 * nobody else saw it, it was gone after a reload, and nothing said so. Here it
 * stays queued and is sent again until it is saved. Strokes are sent one at a
 * time and in the order they were drawn (an eraser must land after the ink it
 * erases). Saving is idempotent: the row id is the stroke id, so a stroke whose
 * first answer was lost is not stored twice.
 */
export function createRoomStrokeQueue({ send, onSaved, onChange, delays = [1500, 4000, 10000, 20000, 30000], schedule = setTimeout, cancel = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) }: Options) {
  const waiting: Array<{ pageKey: string; stroke: RoomStrokePayload }> = [];
  let failures = 0; // attempts in a row that failed, for the stroke at the front
  let refused = 0;
  let sending = false;
  let stopped = false;
  let timer: unknown = null;

  // "Stalled" from the second failure on: one lost request is not worth a warning.
  const report = () => onChange?.({ waiting: waiting.length, stalled: failures >= 2 ? waiting.length : 0, refused });

  async function flush(): Promise<void> {
    if (sending || stopped) return;
    if (timer !== null) { cancel(timer); timer = null; }
    sending = true;
    try {
      while (waiting.length > 0 && !stopped) {
        const next = waiting[0];
        let result: RoomStrokeSendResult;
        try { result = await send(next.pageKey, next.stroke); } catch { result = { error: 'retry' }; }
        if (stopped) return;
        if ('seq' in result) {
          waiting.shift(); failures = 0;
          onSaved(next.pageKey, next.stroke, result.seq);
          report();
        } else if (result.error === 'refused') {
          // It will never be accepted: keeping it would hold every later stroke back.
          waiting.shift(); failures = 0; refused += 1;
          report();
        } else {
          failures += 1;
          report();
          timer = schedule(() => { timer = null; void flush(); }, delays[Math.min(failures - 1, delays.length - 1)]);
          return;
        }
      }
    } finally {
      sending = false;
    }
  }

  return {
    add(pageKey: string, stroke: RoomStrokePayload) {
      if (stopped) return;
      waiting.push({ pageKey, stroke });
      report();
      // While a retry is pending the new stroke waits its turn behind it.
      if (timer === null) void flush();
    },
    /** Try again now (the connection came back, or the user asked). */
    retryNow() { void flush(); },
    waiting: () => waiting.length,
    stop() { stopped = true; if (timer !== null) { cancel(timer); timer = null; } },
  };
}
