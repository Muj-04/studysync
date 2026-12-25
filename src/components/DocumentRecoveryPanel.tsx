'use client';
import { useEffect, useState, useRef, type CSSProperties } from 'react';
import { AlertTriangle, ChevronDown, ChevronUp, X } from 'lucide-react';
import type { VoiceNote } from '@/types';
import { hasMemoryOnlyDocumentWrites, listDocumentWrites, subscribeDocumentOutbox, type DocumentWrite } from '@/lib/documentOutbox';
import { discardDocumentRecovery, hasMemoryOnlyRecovery, listLocalDocumentRecovery, recoveryDocumentIds, subscribeDocumentRecovery, type LocalDocumentRecovery } from '@/lib/documentRecovery';
import { createDocumentRecoveryCopy } from '@/lib/documentRecoveryCopy';
import { getStoredPdf } from '@/lib/pdfStore';
import { discardLocalDocumentEdits } from '@/lib/documentLocalData';
import { isRecordingInProgress } from '@/hooks/useRecordingLifetime';
import { discardRecoveryAudio, readRecoveryAudio } from '@/lib/recoveryAudio';
import { assertDocumentOwner } from '@/lib/supabase/documentProtocol';
import { retryPendingDocumentWrites } from '@/lib/supabase/documentCollections';
import { useLanguage } from '@/contexts/LanguageContext';
import { hasSaveProblem } from '@/lib/saveProblem';

/** How long a save problem must last before the banner shows. */
const SHOW_AFTER_MS = 4000;
export function DocumentRecoveryPanel({ ownerId, voiceNotes, openCopy }: { ownerId: string | null; voiceNotes: VoiceNote[]; openCopy: (file: File, id: string) => Promise<unknown> }) {
  const { t } = useLanguage();
  const [listing, setListing] = useState<{ ownerId: string | null; memoryOnly?: boolean; items: { id: string; local?: LocalDocumentRecovery; pending: DocumentWrite[] }[] }>({ ownerId: null, items: [] });
  // When the current save problem started (null: none). Re-checked every two
  // seconds while anything is waiting, so a save that gets stuck is noticed.
  const [problemSince, setProblemSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const items = listing.ownerId === ownerId ? listing.items : [];
  const memoryOnly = listing.ownerId === ownerId && listing.memoryOnly === true;
  const lifetime = useRef({ ownerId, active: false });
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState<string | null>(null);
  useEffect(() => {
    if (!ownerId) return;
    let active = true;
    const token = { ownerId, active: true }; lifetime.current = token;
    const refresh = () => { if (active) { try {
      const nextItems = recoveryDocumentIds(ownerId).map(id => ({ id, local: listLocalDocumentRecovery(ownerId).find(entry => entry.documentId === id), pending: listDocumentWrites(ownerId).filter(entry => entry.documentId === id) }));
      setListing({ ownerId, memoryOnly: hasMemoryOnlyDocumentWrites(ownerId) || hasMemoryOnlyRecovery(ownerId), items: nextItems });
      setNow(Date.now());
    } catch (error) { setMessage(String(error)); } } };
    const retry = () => { void retryPendingDocumentWrites(ownerId).catch(error => { if (active) setMessage(String(error)); }); refresh(); };
    refresh(); retry();
    const unsubscribe = subscribeDocumentOutbox(refresh);
    const unsubscribeLocal = subscribeDocumentRecovery(refresh);
    window.addEventListener('online', retry);
    window.addEventListener('storage', refresh);
    // Saves queued while offline or during a failed request must go out on their
    // own: when the tab comes back to the front, and every 30 seconds while any
    // write is still waiting (the browser's 'online' event is not always fired).
    const onVisible = () => { if (document.visibilityState === 'visible' && navigator.onLine !== false) retry(); };
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(() => {
      if (navigator.onLine === false) return;
      if (listDocumentWrites(ownerId).some(entry => entry.status === 'pending')) retry();
    }, 30_000);
    return () => { active = false; token.active = false; unsubscribe(); unsubscribeLocal(); window.removeEventListener('online', retry); window.removeEventListener('storage', refresh); document.removeEventListener('visibilitychange', onVisible); window.clearInterval(timer); };
  }, [ownerId]);
  const waiting = items.length > 0;
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => setNow(Date.now()), 2000);
    return () => window.clearInterval(timer);
  }, [waiting]);
  const problem = hasSaveProblem(items, now, typeof navigator !== 'undefined' && navigator.onLine === false);
  // Track when the problem started: render-time state update, as React allows.
  if (problem && problemSince === null) setProblemSince(now);
  if (!problem && problemSince !== null) setProblemSince(null);
  const needsAction = memoryOnly || items.some(item => item.pending.some(entry => entry.status === 'conflict'));
  if (!ownerId || dismissed || items.length === 0) return null;
  if (!needsAction && (problemSince === null || now - problemSince < SHOW_AFTER_MS)) return null;
  const owner = ownerId;
  const action = async (run: () => Promise<string>) => {
    const token = lifetime.current;
    setBusy(true); setMessage('');
    try { const result = await run(); if (token.active && token.ownerId === owner) setMessage(result); }
    catch (error) { if (token.active && token.ownerId === owner) setMessage(error instanceof Error ? error.message : String(error)); }
    finally { if (token.active && token.ownerId === owner) setBusy(false); }
  };
  const exportDocument = async (id: string) => {
    await assertDocumentOwner(owner);
    const JSZip = (await import('jszip')).default;
    const zip = new JSZip();
    const writes = listDocumentWrites(owner).filter(entry => entry.documentId === id);
    const local = listLocalDocumentRecovery(owner).find(entry => entry.documentId === id);
    zip.file('recovery.json', JSON.stringify({ format: 'studysync-recovery-v1', ownerId: owner, originalDocumentId: id, local, writes }, null, 2));
    const source = await getStoredPdf(id, owner);
    if (source) zip.file('source.pdf', await source.blob.arrayBuffer());
    const audio = new Map((await readRecoveryAudio(owner, id)).map(entry => [entry.id, entry.blob]));
    for (const note of voiceNotes) if (note.documentId === id && note.audioBlob?.size) audio.set(note.id, note.audioBlob);
    for (const [audioId, blob] of audio) zip.file(`audio/${audioId}.${blob.type.includes('ogg') ? 'ogg' : blob.type.includes('mp4') ? 'mp4' : 'webm'}`, await blob.arrayBuffer());
    zip.file('README.txt', `Local recovery archive. Original document ID must not be reused. ${source ? 'Source PDF included.' : 'Source PDF unavailable on this device.'} ${audio.size} local audio files included. Remote recordings are not automatically downloaded. Import the source as a new recovery document; recovery.json preserves annotation content.`);
    const blob = await zip.generateAsync({ type: 'blob' });
    await assertDocumentOwner(owner);
    if (!lifetime.current.active || lifetime.current.ownerId !== owner) throw new Error('Recovery view changed; export cancelled.');
    const url = URL.createObjectURL(blob); const link = document.createElement('a');
    link.href = url; link.download = `studysync-recovery-${id}.zip`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return 'Backup downloaded. Your unsaved changes are still kept here.';
  };
  const changeCount = (item: { local?: LocalDocumentRecovery; pending: DocumentWrite[] }) =>
    item.pending.length || Object.keys(item.local?.snapshots ?? {}).length || 1;
  const total = items.reduce((sum, item) => sum + changeCount(item), 0);
  const discard = (id: string, name: string) => void action(async () => {
    await assertDocumentOwner(owner);
    const queued = listDocumentWrites(owner).filter(entry => entry.documentId === id)
      .map(entry => ({ collection: entry.collection, pageKey: entry.pageKey }));
    discardDocumentRecovery(owner, id);
    await discardRecoveryAudio(owner, id).catch(() => undefined);
    setConfirmDiscard(null);
    // The discarded edits are still on screen and still marked as unsynced in
    // this browser. Drop them and load the page again, so the document shows
    // what the cloud holds and its pages can be saved again. A reload would
    // lose work that exists only in this tab's memory (other unsaved changes
    // when storage is full, a recording in progress): then the page is left
    // as it is and the user is told.
    if (hasMemoryOnlyDocumentWrites(owner) || hasMemoryOnlyRecovery(owner)) {
      return `Discarded unsaved changes for "${name}". Reload the page once your other changes are saved.`;
    }
    discardLocalDocumentEdits(id, queued);
    if (isRecordingInProgress()) {
      return `Discarded unsaved changes for "${name}". Reload the page after you stop the recording.`;
    }
    window.location.reload();
    return `Discarded unsaved changes for "${name}".`;
  });
  const saveCopy = (id: string, name: string) => void action(async () => {
    const copy = await createDocumentRecoveryCopy(owner, id, name);
    await assertDocumentOwner(owner);
    if (!lifetime.current.active || lifetime.current.ownerId !== owner) throw new Error('Your account changed. The copy is saved in your library.');
    if (copy.file) await openCopy(copy.file, copy.id);
    return copy.incomplete ? 'Copy saved, but some changes still need to sync. Try again in a moment.'
      : copy.file ? 'Copy saved and opened.' : 'Copy saved. Add its PDF again to view it.';
  });

  return <section aria-label="Unsaved changes" style={bar}>
    {memoryOnly && <p role="status" style={{ margin: '0 0 8px', fontSize: 12.5, color: '#f59e0b' }}>{t('rec_storage_full')}</p>}
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
      <AlertTriangle size={15} aria-hidden="true" style={{ color: '#f59e0b', flexShrink: 0 }} />
      <span style={{ flex: '1 1 260px', minWidth: 0, color: 'var(--text-1)', fontWeight: 500 }}>
        {t('rec_title')}
        <span style={{ color: 'var(--text-3)', fontWeight: 400 }}> · {t('rec_summary')
          .replace('{changes}', t(total === 1 ? 'rec_change' : total > 10 ? 'rec_changes_many' : 'rec_changes').replace('{n}', String(total)))
          .replace('{docs}', t(items.length === 1 ? 'rec_document' : items.length > 10 ? 'rec_documents_many' : 'rec_documents').replace('{n}', String(items.length)))}</span>
      </span>
      <button type="button" disabled={busy} style={primary} onClick={() => void action(async () => {
        await retryPendingDocumentWrites(owner);
        return t('rec_tried');
      })}>{busy ? t('rec_working') : t('rec_try_again')}</button>
      <button type="button" style={ghost} aria-expanded={open} onClick={() => setOpen(!open)}>
        {t('rec_review')} {open ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
      </button>
      <button type="button" style={iconBtn} aria-label={t('rec_hide')} title={t('rec_hide')} onClick={() => setDismissed(true)}>
        <X size={14} aria-hidden="true" />
      </button>
    </div>

    {open && <ul style={{ listStyle: 'none', margin: '10px 0 2px', padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
      {items.map(item => {
        const name = item.local?.name ?? t('rec_untitled');
        const count = changeCount(item);
        const confirming = confirmDiscard === item.id;
        return <li key={item.id} style={row}>
          <div style={{ flex: '1 1 220px', minWidth: 0 }}>
            <div style={{ color: 'var(--text-1)', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</div>
            <div style={{ color: 'var(--text-3)', fontSize: 12 }}>{count === 1 ? t('rec_kept_one') : t(count > 10 ? 'rec_kept_many' : 'rec_kept').replace('{n}', String(count))}</div>
          </div>
          {confirming ? <div role="alertdialog" aria-label={`Discard changes for ${name}`} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ color: 'var(--text-2)', fontSize: 12.5 }}>{t('rec_confirm')}</span>
            <button type="button" style={ghost} disabled={busy} onClick={() => setConfirmDiscard(null)}>{t('rec_cancel')}</button>
            <button type="button" style={danger} disabled={busy} onClick={() => discard(item.id, name)}>{t('rec_discard')}</button>
          </div> : <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" style={ghost} disabled={busy} onClick={() => saveCopy(item.id, name)}>{t('rec_save_copy')}</button>
            <button type="button" style={ghost} disabled={busy} onClick={() => void action(() => exportDocument(item.id))}>{t('rec_download')}</button>
            <button type="button" style={dangerGhost} disabled={busy} onClick={() => setConfirmDiscard(item.id)}>{t('rec_discard')}</button>
          </div>}
        </li>;
      })}
    </ul>}
    {message && <p role="status" style={{ margin: '8px 0 0', color: 'var(--text-2)', fontSize: 12.5 }}>{message}</p>}
  </section>;
}

const bar: CSSProperties = { margin: '8px 16px 0', padding: '10px 12px', borderRadius: 10, border: '1px solid rgba(245,158,11,0.35)', background: 'rgba(245,158,11,0.07)', fontSize: 13.5 };
const row: CSSProperties = { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '10px 12px', borderRadius: 8, background: 'var(--bg-surface)', border: '1px solid var(--border)' };
const btnBase: CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 4, minHeight: 32, padding: '0 12px', borderRadius: 7, fontSize: 12.5, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap' };
const primary: CSSProperties = { ...btnBase, border: 'none', background: 'var(--accent)', color: '#fff' };
const ghost: CSSProperties = { ...btnBase, border: '1px solid var(--border-strong, var(--border))', background: 'transparent', color: 'var(--text-1)' };
const dangerGhost: CSSProperties = { ...ghost, color: '#ef4444' };
const danger: CSSProperties = { ...btnBase, border: 'none', background: '#dc2626', color: '#fff' };
const iconBtn: CSSProperties = { display: 'grid', placeItems: 'center', width: 32, height: 32, borderRadius: 7, border: 'none', background: 'transparent', color: 'var(--text-3)', cursor: 'pointer' };
