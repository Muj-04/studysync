'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ChevronLeft } from 'lucide-react';
import { GhostBtn, PrimaryBtn, StatusMsg } from '@/features/settings/controls';
import { fetchReports, resolveReport } from '@/lib/supabase/moderation';
import { MODERATION_NOTE_MAX, MODERATION_PAGE_SIZE, type ModerationAction, type ModerationReport } from '@/lib/moderation';

// The moderator's screen: reports made by users, with the reported text, and
// the three ways to close one. Only people listed in public.moderators get
// data from the server; everyone else sees the "not available" message.
// English only on purpose: it is a tool for the owner, not part of the product.

const REASONS: Record<string, string> = {
  spam: 'Spam',
  harassment: 'Harassment or bullying',
  hate: 'Hate speech',
  sexual: 'Sexual content',
  self_harm: 'Self-harm',
  illegal: 'Illegal content',
  other: 'Other',
};
const TARGETS: Record<string, string> = { post: 'Post', comment: 'Comment', message: 'Direct message', user: 'User profile' };
const OUTCOMES: Record<string, string> = { actioned: 'Handled', dismissed: 'Dismissed', reviewed: 'Reviewed' };

type Tab = 'open' | 'closed';
type Loaded = { reports: ModerationReport[]; openCount: number };

function when(iso: string | null) {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export default function ReportsPage() {
  const [tab, setTab] = useState<Tab>('open');
  // null: loading · 'forbidden': not a moderator · 'failed': could not be read
  const [state, setState] = useState<Loaded | 'forbidden' | 'failed' | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const load = useCallback(async (which: Tab) => {
    setState(null);
    setState(await fetchReports(which));
  }, []);

  useEffect(() => {
    let current = true;
    fetchReports(tab).then((result) => { if (current) setState(result); });
    return () => { current = false; };
  }, [tab]);

  const switchTab = (next: Tab) => {
    if (next === tab) return;
    setState(null); setMessage(null); setConfirmRemove(null); setTab(next);
  };

  const close = async (report: ModerationReport, action: ModerationAction) => {
    setBusy(report.id); setMessage(null);
    const result = await resolveReport(report.id, action, notes[report.id] ?? '');
    setBusy(null); setConfirmRemove(null);
    if (result === 'forbidden') { setState('forbidden'); return; }
    if (result === 'failed') {
      setMessage({ type: 'err', text: 'That did not go through. The list was reloaded so you can see what is still open.' });
    } else if (result === 'closed') {
      setMessage({ type: 'ok', text: 'That report was already closed.' });
    } else {
      setMessage({
        type: 'ok',
        text: action === 'remove' ? 'The content was removed and its reports were closed.'
          : action === 'handled' ? 'The report was marked as handled.' : 'The report was dismissed.',
      });
    }
    // Always re-read: removing one item can close several reports.
    await load(tab);
  };

  const shell = (children: React.ReactNode) => (
    <div style={{ minHeight: '100dvh', background: 'var(--bg-app)', color: 'var(--text-1)', fontFamily: 'inherit' }}>
      <div style={{
        height: 52, borderBottom: '1px solid var(--border-subtle)',
        display: 'flex', alignItems: 'center', padding: '0 20px', gap: 14,
        background: 'var(--bg-panel)',
      }}>
        <Link href="/settings" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 500, color: 'var(--text-3)', textDecoration: 'none' }}>
          <ChevronLeft size={14} />
          Settings
        </Link>
        <div style={{ width: 1, height: 16, background: 'var(--border)' }} />
        <span style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--text-1)', letterSpacing: '-0.02em' }}>Reports</span>
      </div>
      <main style={{ maxWidth: 760, margin: '0 auto', padding: '28px 20px 60px' }}>{children}</main>
    </div>
  );

  if (state === 'forbidden') {
    return shell(
      <p role="alert" style={{ fontSize: 14, color: 'var(--text-2)' }}>
        This page is only available to moderators.
      </p>,
    );
  }

  const tabButton = (id: Tab, label: string) => (
    <button
      type="button"
      onClick={() => switchTab(id)}
      aria-pressed={tab === id}
      style={{
        height: 32, padding: '0 14px', borderRadius: 4, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5,
        fontWeight: tab === id ? 600 : 400,
        background: tab === id ? 'var(--bg-active)' : 'transparent',
        border: `1px solid ${tab === id ? 'var(--border-strong)' : 'var(--border)'}`,
        color: tab === id ? 'var(--text-1)' : 'var(--text-2)',
      }}
    >
      {label}
    </button>
  );

  const loaded = state !== null && state !== 'failed' ? state : null;

  return shell(
    <>
      <div style={{ display: 'flex', gap: 8, marginBottom: 18, alignItems: 'center', flexWrap: 'wrap' }}>
        {tabButton('open', loaded ? `Open (${loaded.openCount})` : 'Open')}
        {tabButton('closed', 'Closed')}
      </div>

      {message && <div style={{ marginBottom: 14 }}><StatusMsg type={message.type}>{message.text}</StatusMsg></div>}

      {state === null && <p style={{ fontSize: 13, color: 'var(--text-3)' }}>Loading…</p>}
      {state === 'failed' && (
        <div role="alert">
          <p style={{ fontSize: 13, color: 'var(--red)', margin: '0 0 10px' }}>The reports could not be loaded.</p>
          <GhostBtn onClick={() => { void load(tab); }}>Try again</GhostBtn>
        </div>
      )}
      {loaded && loaded.reports.length === 0 && (
        <p style={{ fontSize: 13, color: 'var(--text-3)' }}>
          {tab === 'open' ? 'No open reports. Nothing to do.' : 'No closed reports yet.'}
        </p>
      )}
      {loaded && loaded.reports.length === MODERATION_PAGE_SIZE && (
        <p style={{ fontSize: 12, color: 'var(--text-3)', margin: '0 0 12px' }}>
          Showing the first {MODERATION_PAGE_SIZE}. Close some to see the rest.
        </p>
      )}

      {loaded && loaded.reports.map((report) => {
        const removable = report.targetType !== 'user' && report.targetExists;
        const working = busy === report.id;
        return (
          <article
            key={report.id}
            style={{ border: '1px solid var(--border)', borderRadius: 6, padding: 16, marginBottom: 14, background: 'var(--bg-panel)' }}
          >
            <header style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', alignItems: 'baseline', marginBottom: 10 }}>
              <strong style={{ fontSize: 13.5 }}>{REASONS[report.reason] ?? report.reason}</strong>
              <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{TARGETS[report.targetType] ?? report.targetType}</span>
              <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{when(report.createdAt)}</span>
            </header>

            <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '4px 12px', margin: '0 0 12px', fontSize: 12.5 }}>
              <dt style={{ color: 'var(--text-3)' }}>Reported user</dt>
              <dd style={{ margin: 0 }}>
                {report.reportedUser ? (
                  <Link href={`/community/profile/${report.reportedUser.id}`} style={{ color: 'var(--text-1)' }}>{report.reportedUser.name}</Link>
                ) : 'Deleted user'}
                {report.openAgainstUser > 1 && (
                  <span style={{ color: 'var(--text-3)' }}> · {report.openAgainstUser} open reports against this user</span>
                )}
              </dd>
              <dt style={{ color: 'var(--text-3)' }}>Reported by</dt>
              <dd style={{ margin: 0 }}>{report.reporter?.name ?? 'Deleted user'}</dd>
            </dl>

            <p style={{ margin: '0 0 4px', fontSize: 11.5, fontWeight: 600, color: 'var(--text-3)' }}>
              Reported text{report.targetType !== 'user' && !report.targetExists ? ' (the original has been deleted)' : ''}
            </p>
            <blockquote style={{
              margin: '0 0 12px', padding: '10px 12px', borderRadius: 4, fontSize: 13, lineHeight: 1.5,
              background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
              whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 260, overflowY: 'auto',
            }}>
              {report.snapshot || '(empty)'}
            </blockquote>

            {report.details && (
              <>
                <p style={{ margin: '0 0 4px', fontSize: 11.5, fontWeight: 600, color: 'var(--text-3)' }}>What the reporter wrote</p>
                <p style={{ margin: '0 0 12px', fontSize: 13, lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{report.details}</p>
              </>
            )}

            {report.status === 'open' ? (
              <>
                <label style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-3)', marginBottom: 4 }} htmlFor={`note-${report.id}`}>
                  Note for your records (optional)
                </label>
                <input
                  id={`note-${report.id}`}
                  type="text"
                  value={notes[report.id] ?? ''}
                  maxLength={MODERATION_NOTE_MAX}
                  disabled={working}
                  onChange={(event) => setNotes((prev) => ({ ...prev, [report.id]: event.target.value }))}
                  style={{
                    width: '100%', height: 34, padding: '0 10px', marginBottom: 12, boxSizing: 'border-box',
                    background: 'var(--bg-elevated)', color: 'var(--text-1)', border: '1px solid var(--border)',
                    borderRadius: 4, fontSize: 12.5, fontFamily: 'inherit',
                  }}
                />
                {confirmRemove === report.id ? (
                  <div role="alertdialog" aria-label="Confirm removal" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 12.5 }}>Delete this {(TARGETS[report.targetType] ?? 'item').toLowerCase()} for everyone? This cannot be undone.</span>
                    <GhostBtn danger disabled={working} onClick={() => { void close(report, 'remove'); }}>Yes, remove it</GhostBtn>
                    <GhostBtn disabled={working} onClick={() => setConfirmRemove(null)}>Cancel</GhostBtn>
                  </div>
                ) : (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {removable && <GhostBtn danger disabled={working} onClick={() => setConfirmRemove(report.id)}>Remove content</GhostBtn>}
                    <PrimaryBtn loading={working} onClick={() => { void close(report, 'handled'); }}>Mark as handled</PrimaryBtn>
                    <GhostBtn disabled={working} onClick={() => { void close(report, 'dismiss'); }}>Dismiss</GhostBtn>
                  </div>
                )}
              </>
            ) : (
              <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-2)' }}>
                {OUTCOMES[report.status] ?? report.status}{report.resolvedAt ? ` · ${when(report.resolvedAt)}` : ''}
                {report.resolutionNote ? ` · ${report.resolutionNote}` : ''}
              </p>
            )}
          </article>
        );
      })}
    </>,
  );
}
