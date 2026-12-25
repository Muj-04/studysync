'use client';
import { useState, useCallback, useEffect, useRef } from 'react';
import type { PDFDocument } from '@/types';
import { storageGet, storageSet, KEYS } from '@/lib/storage';
import { savePdfBlob, deletePdfBlob, getAllStoredDocIds, getStoredPdf } from '@/lib/pdfStore';

import { isDocumentRecoveryOnly } from '@/lib/documentOutbox';
import { retainDocumentSnapshot } from '@/lib/documentRecovery';
import { identifyPdf } from '@/lib/documentIdentity';
import { closedTabIds, markTabOpen } from '@/lib/closedTabs';
import { fetchDocuments } from '@/lib/supabase/db';

let pdfjsCache: typeof import('pdfjs-dist') | null = null;

async function getPDFJS() {
  if (pdfjsCache) return pdfjsCache;
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.js';
  pdfjsCache = pdfjs;
  return pdfjs;
}

// True if there is any saved annotation data for this document ID.
function hasStoredDataForDoc(docId: string): boolean {
  const prefix = `${docId}:`;

  const drawings = storageGet<Record<string, unknown>>(KEYS.DRAWINGS) ?? {};
  if (Object.keys(drawings).some((k) => k.startsWith(prefix))) return true;

  const blankPages = storageGet<Array<{ documentId: string }>>(KEYS.BLANK_PAGES) ?? [];
  if (blankPages.some((p) => p.documentId === docId)) return true;

  const textNotes = storageGet<Record<string, unknown[]>>(KEYS.TEXT_NOTES) ?? {};
  if (Object.keys(textNotes).some((k) => k.startsWith(prefix) && (textNotes[k]?.length ?? 0) > 0)) return true;

  const voiceNotes = storageGet<Array<{ documentId: string }>>(KEYS.VOICE_NOTES) ?? [];
  if (voiceNotes.some((n) => n.documentId === docId)) return true;

  return false;
}

/** How long to wait for the signed-in owner before showing the empty state. */
const OWNER_WAIT_MS = 10_000;

export function usePDF({ persist = true, ownerId }: { persist?: boolean; ownerId?: string | null } = {}) {
  const [documents, setDocuments] = useState<PDFDocument[]>([]);
  const [activeDocumentId, setActiveDocumentId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  // isRestoring is true until the restore for the current owner has finished, so
  // the workspace can show "opening" instead of an empty "No documents" screen.
  // It is derived rather than set: a new owner has not been restored yet, so it
  // turns true again by itself when the owner changes. While the owner is still
  // unknown (null) it stays true only for OWNER_WAIT_MS, so a session that never
  // resolves ends on the empty state instead of an endless spinner.
  const [restoredOwner, setRestoredOwner] = useState<string | null>(null);
  const [ownerWaitExpired, setOwnerWaitExpired] = useState(false);
  const ownerKey = ownerId === null ? null : ownerId ?? '';
  // Forget the previous owner's restore (and wait) as soon as the owner changes,
  // even if it later changes back, so the new owner always starts as restoring.
  const [trackedOwner, setTrackedOwner] = useState(ownerKey);
  if (trackedOwner !== ownerKey) {
    setTrackedOwner(ownerKey);
    setRestoredOwner(null);
    setOwnerWaitExpired(false);
  }
  const isRestoring = persist && (ownerKey === null ? !ownerWaitExpired : restoredOwner !== ownerKey);
  useEffect(() => {
    if (!persist || ownerId !== null) return;
    const timer = setTimeout(() => setOwnerWaitExpired(true), OWNER_WAIT_MS);
    return () => clearTimeout(timer);
  }, [persist, ownerId]);

  const ownerLifetime = useRef({ ownerId, version: 0 });
  useEffect(() => {
    if (ownerLifetime.current.ownerId && ownerLifetime.current.ownerId !== ownerId) {
      ownerLifetime.current.version++;
      setDocuments(previous => { for (const doc of previous) URL.revokeObjectURL(doc.url); return []; });
      setActiveDocumentId(null);
    }
    ownerLifetime.current.ownerId = ownerId;
  }, [ownerId]);

  const activeDocument = documents.find((d) => d.id === activeDocumentId) ?? null;

  // Auto-restore previously opened PDFs from IndexedDB on mount
  useEffect(() => {
    if (!persist) return; // isRestoring is always false when nothing is restored
    if (ownerId === null) return;
    let cancelled = false;
    (async () => {
      const docMap = storageGet<Record<string, string>>(KEYS.DOC_MAP) ?? {};
      const storedIds = await getAllStoredDocIds(ownerId ?? undefined);
      if (cancelled || storedIds.length === 0) return;

      // Only ask the server for names when a stored file has none (old entries).
      let cloudDocuments: Awaited<ReturnType<typeof fetchDocuments>> | null = null;
      const cloudName = async (docId: string) => {
        cloudDocuments ??= await fetchDocuments().catch(() => []);
        return cloudDocuments.find((d) => d.id === docId)?.name;
      };
      const pdfjs = await getPDFJS();
      const restored: PDFDocument[] = [];
      // Tabs the user closed stay closed. (Read here, after the first pause:
      // by now the workspace has re-opened the one it was asked to show.)
      const closed = closedTabIds();

      for (const docId of storedIds) {
        if (ownerId && isDocumentRecoveryOnly(ownerId, docId)) continue;
        if (closed.has(docId)) continue;
        const stored = await getStoredPdf(docId, ownerId ?? undefined);
        const blob = stored?.blob;
        if (!blob || cancelled) continue;
        const filename = stored?.filename ?? Object.keys(docMap).find((k) => docMap[k] === docId) ?? await cloudName(docId);
        if (filename && !stored?.filename) await savePdfBlob(docId, blob, { filename, fingerprint: stored?.fingerprint }, ownerId ?? undefined);
        const url = URL.createObjectURL(blob);
        try {
          const pdf = await pdfjs.getDocument({ url }).promise;
          const pageCount = pdf.numPages;
          await pdf.loadingTask.destroy();
          restored.push({
            id: docId,
            name: filename?.replace(/\.pdf$/i, '') ?? 'Document',
            url,
            pageCount,
            currentPage: 1,
            type: 'pdf',
          });
        } catch {
          URL.revokeObjectURL(url);
        }
      }

      if (!cancelled && restored.length > 0) {
        setDocuments((prev) => {
          const existingIds = new Set(prev.map((d) => d.id));
          const newDocs = restored.filter((d) => !existingIds.has(d.id));
          return [...prev, ...newDocs];
        });
        // Activate last session doc if nothing is active yet
        const session = storageGet<{ docId: string }>(KEYS.SESSION);
        if (session?.docId && restored.some((d) => d.id === session.docId)) {
          setActiveDocumentId((prev) => prev ?? session.docId);
        }
      }
    })().catch(console.error).finally(() => { if (!cancelled) setRestoredOwner(ownerId ?? ''); });
    return () => { cancelled = true; };
  }, [persist, ownerId]);

  const addDocument = useCallback(async (file: File, explicitId?: string): Promise<{ isRestored: boolean; id: string; pageCount?: number }> => {
    const version = ownerLifetime.current.version;
    const assertCurrent = () => { if (version !== ownerLifetime.current.version) throw new Error('Account changed while opening the source file'); };
    setIsLoading(true);
    try {
      const isPPTX = file.name.toLowerCase().endsWith('.pptx');
      const { id, fingerprint } = persist && !isPPTX
        ? await identifyPdf(file, explicitId, ownerId ?? undefined)
        : { id: explicitId ?? crypto.randomUUID(), fingerprint: undefined };
      const isRestored = hasStoredDataForDoc(id);
      // Adding a file again opens its tab again.
      markTabOpen(id);

      let pageCount: number | undefined;
      if (isPPTX) {
        const doc: PDFDocument = {
          id,
          name: file.name.replace(/\.pptx$/i, ''),
          url: '',
          pageCount: 1,
          currentPage: 1,
          type: 'pptx',
          slides: [],
        };
        setDocuments((prev) => [...prev, doc]);
        setActiveDocumentId(doc.id);
      } else {
        const url = URL.createObjectURL(file);
        const pdfjs = await getPDFJS();
        const pdf = await pdfjs.getDocument({ url }).promise;
        pageCount = pdf.numPages;
        await pdf.loadingTask.destroy();
        if (persist) await savePdfBlob(id, file, { filename: file.name, fingerprint }, ownerId ?? undefined);
        assertCurrent();
        const doc: PDFDocument = {
          id,
          name: file.name.replace(/\.pdf$/i, ''),
          url,
          pageCount,
          currentPage: 1,
          type: 'pdf',
        };
        setDocuments((prev) => {
          // Replace if already loaded from IndexedDB restore
          const exists = prev.find((d) => d.id === id);
          if (exists) {
            URL.revokeObjectURL(exists.url);
            return prev.map((d) => d.id === id ? doc : d);
          }
          return [...prev, doc];
        });
        setActiveDocumentId(doc.id);
      }

      if (persist && ownerId) retainDocumentSnapshot(ownerId, id, 'source', { filename: file.name }, file.name.replace(/\.(pdf|pptx)$/i, ''));
      return { isRestored, id, pageCount };
    } finally {
      setIsLoading(false);
    }
  }, [persist, ownerId]);

  // Called when Supabase returns a canonical ID different from the locally-generated one.
  const updateDocumentId = useCallback((oldId: string, newId: string) => {
    setDocuments((prev) => prev.map((d) => d.id === oldId ? { ...d, id: newId } : d));
    setActiveDocumentId((prev) => prev === oldId ? newId : prev);
    const docMap = storageGet<Record<string, string>>(KEYS.DOC_MAP) ?? {};
    const filename = Object.keys(docMap).find((k) => docMap[k] === oldId);
    if (filename) {
      docMap[filename] = newId;
      storageSet(KEYS.DOC_MAP, docMap);
    }
    // Migrate IndexedDB blob to new ID
    getStoredPdf(oldId, ownerId ?? undefined).then((stored) => {
      if (stored) {
        savePdfBlob(newId, stored.blob, { filename: stored.filename, fingerprint: stored.fingerprint }, ownerId ?? undefined).then(() => deletePdfBlob(oldId, ownerId ?? undefined)).catch(console.error);
      }
    }).catch(console.error);
  }, [ownerId]);

  const removeDocument = useCallback(
    (id: string, retainSource = false) => {
      setDocuments((prev) => {
        const doc = prev.find((d) => d.id === id);
        if (doc) URL.revokeObjectURL(doc.url);
        return prev.filter((d) => d.id !== id);
      });
      setActiveDocumentId((prev) => {
        if (prev !== id) return prev;
        const remaining = documents.filter((d) => d.id !== id);
        return remaining[remaining.length - 1]?.id ?? null;
      });
      if (persist && !retainSource) deletePdfBlob(id, ownerId ?? undefined).catch(console.error);
    },
    [documents, persist, ownerId]
  );

  const reorderDocuments = useCallback((newDocs: PDFDocument[]) => {
    setDocuments(newDocs);
  }, []);

  const goToPage = useCallback(
    (page: number) => {
      setDocuments((prev) =>
        prev.map((d) =>
          d.id === activeDocumentId
            ? { ...d, currentPage: Math.max(1, Math.min(page, d.pageCount)) }
            : d
        )
      );
    },
    [activeDocumentId]
  );

  const nextPage = useCallback(() => {
    if (activeDocument) goToPage(activeDocument.currentPage + 1);
  }, [activeDocument, goToPage]);

  const prevPage = useCallback(() => {
    if (activeDocument) goToPage(activeDocument.currentPage - 1);
  }, [activeDocument, goToPage]);

  return {
    documents,
    activeDocument,
    activeDocumentId,
    isLoading,
    isRestoring,
    addDocument,
    removeDocument,
    updateDocumentId,
    reorderDocuments,
    setActiveDocument: setActiveDocumentId,
    goToPage,
    nextPage,
    prevPage,
  };
}
