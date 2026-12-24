'use client';
import { useEffect, useId, useRef, useState } from 'react';
import { useLanguage } from '@/contexts/LanguageContext';
import type { TranslationKey } from '@/lib/i18n';
import {
  REPORT_REASONS, REPORT_DETAILS_MAX, reportContent, blockUser,
  type ReportReason, type ReportResult, type ReportTargetType,
} from '@/lib/supabase/safety';

const TITLE: Record<ReportTargetType, TranslationKey> = {
  post: 'rp_title_post', comment: 'rp_title_comment', message: 'rp_title_message', user: 'rp_title_user',
};
const REASON: Record<ReportReason, TranslationKey> = {
  spam: 'rp_reason_spam', harassment: 'rp_reason_harassment', hate: 'rp_reason_hate', sexual: 'rp_reason_sexual',
  self_harm: 'rp_reason_self_harm', illegal: 'rp_reason_illegal', other: 'rp_reason_other',
};
const OUTCOME: Record<Exclude<ReportResult, 'sent'>, TranslationKey> = {
  already: 'rp_already', limit: 'rp_limit', gone: 'rp_gone', failed: 'rp_failed',
};

/**
 * Report a post, a comment, a received message or a user, and optionally
 * block its author in the same step.
 */
export default function ReportDialog({ targetType, targetId, authorId, onClose, onBlocked }: {
  targetType: ReportTargetType;
  targetId: string;
  /** The account that wrote the reported content: offered for blocking. */
  authorId: string;
  onClose: () => void;
  onBlocked?: (userId: string) => void;
}) {
  const { t } = useLanguage();
  const titleId = useId();
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [details, setDetails] = useState('');
  const [alsoBlock, setAlsoBlock] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [problem, setProblem] = useState<TranslationKey | null>(null);
  const [blockFailed, setBlockFailed] = useState(false);
  const firstControl = useRef<HTMLInputElement>(null);

  useEffect(() => { firstControl.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const submit = async () => {
    if (!reason || busy) return;
    setBusy(true); setProblem(null); setBlockFailed(false);
    const result = await reportContent({ targetType, targetId, reason, details });
    // A report that was already on file still lets the block go through.
    if (result === 'sent' || result === 'already') {
      if (alsoBlock) {
        if (await blockUser(authorId)) onBlocked?.(authorId);
        else setBlockFailed(true);
      }
      setSent(true);
      if (result === 'already') setProblem('rp_already');
    } else {
      setProblem(OUTCOME[result]);
    }
    setBusy(false);
  };

  const button = {
    height: 36, padding: '0 16px', borderRadius: 4, fontSize: 12.5, fontWeight: 600,
    fontFamily: 'inherit', cursor: 'pointer',
  } as const;

  return (
    <div
      onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}
      style={{
        position: 'fixed', inset: 0, zIndex: 9999,
        background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(4px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
      }}
    >
      <div
        role="dialog" aria-modal="true" aria-labelledby={titleId}
        style={{
          width: '100%', maxWidth: 420, maxHeight: '90vh', overflowY: 'auto',
          background: 'var(--bg-panel)', border: '1px solid var(--border)',
          borderRadius: 8, padding: 22,
        }}
      >
        <h3 id={titleId} style={{ margin: '0 0 14px', fontSize: 15, fontWeight: 700, color: 'var(--text-1)' }}>
          {t(TITLE[targetType])}
        </h3>

        {sent ? (
          <div role="status">
            <p style={{ margin: '0 0 8px', fontSize: 13, color: 'var(--text-2)', lineHeight: 1.6 }}>
              {problem ? t(problem) : t('rp_sent')}
            </p>
            {alsoBlock && (
              <p style={{ margin: '0 0 8px', fontSize: 13, color: blockFailed ? 'var(--red)' : 'var(--text-2)', lineHeight: 1.6 }}>
                {blockFailed ? t('bl_failed') : t('bl_done')}
              </p>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 14 }}>
              <button onClick={onClose} style={{ ...button, background: 'var(--accent)', color: '#fff', border: 'none' }}>
                {t('rp_close')}
              </button>
            </div>
          </div>
        ) : (
          <>
            <fieldset disabled={busy} style={{ border: 'none', margin: 0, padding: 0 }}>
              <legend style={{ padding: 0, marginBottom: 8, fontSize: 12.5, fontWeight: 600, color: 'var(--text-2)' }}>
                {t('rp_why')}
              </legend>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {REPORT_REASONS.map((value, index) => (
                  <label key={value} style={{
                    display: 'flex', alignItems: 'center', gap: 10, minHeight: 36, padding: '0 8px',
                    borderRadius: 6, cursor: 'pointer', fontSize: 13, color: 'var(--text-1)',
                    background: reason === value ? 'var(--accent-muted)' : 'transparent',
                  }}>
                    <input
                      ref={index === 0 ? firstControl : undefined}
                      type="radio" name={titleId} value={value}
                      checked={reason === value} onChange={() => setReason(value)}
                    />
                    {t(REASON[value])}
                  </label>
                ))}
              </div>

              <label style={{ display: 'block', marginTop: 14, fontSize: 12.5, fontWeight: 600, color: 'var(--text-2)' }}>
                {t('rp_details')}
                <textarea
                  value={details}
                  onChange={(event) => setDetails(event.target.value.slice(0, REPORT_DETAILS_MAX))}
                  maxLength={REPORT_DETAILS_MAX}
                  rows={3}
                  style={{
                    display: 'block', width: '100%', marginTop: 6, padding: '8px 10px', resize: 'vertical',
                    background: 'var(--bg-app)', color: 'var(--text-1)', border: '1px solid var(--border)',
                    borderRadius: 6, fontSize: 13, fontFamily: 'inherit', fontWeight: 400, boxSizing: 'border-box',
                  }}
                />
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12, fontSize: 13, color: 'var(--text-1)', cursor: 'pointer' }}>
                <input type="checkbox" checked={alsoBlock} onChange={(event) => setAlsoBlock(event.target.checked)} />
                {t('rp_also_block')}
              </label>
            </fieldset>

            {problem && <p role="alert" style={{ margin: '12px 0 0', fontSize: 13, color: 'var(--red)' }}>{t(problem)}</p>}

            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 18 }}>
              <button onClick={onClose} disabled={busy} style={{ ...button, background: 'transparent', color: 'var(--text-2)', border: '1px solid var(--border)' }}>
                {t('common_cancel')}
              </button>
              <button
                onClick={submit}
                disabled={!reason || busy}
                style={{ ...button, background: 'var(--red)', color: '#fff', border: 'none', opacity: !reason || busy ? 0.6 : 1, cursor: !reason || busy ? 'not-allowed' : 'pointer' }}
              >
                {busy ? t('rp_sending') : t('rp_send')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
