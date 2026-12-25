'use client';
import { useCallback, useEffect, useRef, useState } from 'react';

type Hydration = { complete(): boolean | void; cancel(): void };
/**
 * Certification follows the render applying the queued annotation seeds.
 * `afterCertified` runs right after a read was certified, so editors can
 * compare what they hold with what the read returned (see
 * resolveEditedDocumentScope). It does not run for a cancelled read.
 */
export function useDocumentHydrationCommit() {
  const pending = useRef(new Map<Hydration, (() => void) | undefined>());
  const [committed, setCommitted] = useState<Hydration[]>([]);
  useEffect(() => {
    // Use this render's tokens, not every pending token: another event may have
    // queued more seeds since this render, before its passive effects run.
    for (const hydration of committed) {
      if (!pending.current.has(hydration)) continue;
      const afterCertified = pending.current.get(hydration);
      pending.current.delete(hydration);
      if (hydration.complete() !== false) afterCertified?.();
    }
  }, [committed]);
  useEffect(() => () => { for (const hydration of pending.current.keys()) hydration.cancel(); pending.current.clear(); }, []);
  return useCallback((hydration: Hydration, afterCertified?: () => void) => {
    pending.current.set(hydration, afterCertified);
    setCommitted(previous => [...previous.filter(entry => pending.current.has(entry)), hydration]);
  }, []);
}
