'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useLanguage } from '@/contexts/LanguageContext';
import { Check } from 'lucide-react';
import { getUserSettings, saveUserSettings } from '@/lib/supabase/db';
import { getBlockedUsers, unblockUser, type BlockedUser } from '@/lib/supabase/safety';
import { isModerator } from '@/lib/supabase/moderation';
import { FieldLabel, SectionTitle, SubLabel, PrimaryBtn } from './controls';

export function PrivacySection() {
  const { t } = useLanguage();
  const [visibility, setVisibility] = useState<'everyone' | 'friends' | 'only_me'>('everyone');
  const [saved, setSaved] = useState(false);
  const [loading, setLoading] = useState(true);
  // null: not loaded yet · 'failed': could not be read (not the same as "nobody blocked")
  const [blocked, setBlocked] = useState<BlockedUser[] | 'failed' | null>(null);
  const [unblocking, setUnblocking] = useState<string | null>(null);
  const [unblockFailed, setUnblockFailed] = useState(false);
  // Shown only to the people listed as moderators in the database.
  const [moderator, setModerator] = useState(false);

  useEffect(() => {
    let current = true;
    isModerator().then((yes) => { if (current) setModerator(yes); });
    return () => { current = false; };
  }, []);

  useEffect(() => {
    let current = true;
    getBlockedUsers().then((list) => { if (current) setBlocked(list ?? 'failed'); });
    return () => { current = false; };
  }, []);

  const handleUnblock = async (userId: string) => {
    setUnblocking(userId); setUnblockFailed(false);
    const done = await unblockUser(userId);
    setUnblocking(null);
    if (!done) { setUnblockFailed(true); return; }
    setBlocked((prev) => (Array.isArray(prev) ? prev.filter((entry) => entry.userId !== userId) : prev));
  };

  useEffect(() => {
    getUserSettings().then((s) => {
      setVisibility(s.communityVisibility);
      setLoading(false);
    });
  }, []);

  const handleSave = async () => {
    await saveUserSettings({ communityVisibility: visibility });
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  const options = [
    { value: 'everyone' as const, label: t('set_priv_everyone'), desc: t('set_priv_everyone_hint') },
    { value: 'friends' as const,  label: t('set_priv_friends'),  desc: t('set_priv_friends_hint') },
    { value: 'only_me' as const,  label: t('set_priv_only_me'),  desc: t('set_priv_only_me_hint') },
  ];

  return (
    <div>
      <SectionTitle>{t('set_priv_title')}</SectionTitle>

      <div style={{ marginBottom: 28 }}>
        <FieldLabel>{t('set_priv_who_sees')}</FieldLabel>
        <SubLabel>{t('set_priv_hint')}</SubLabel>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 14 }}>
          {options.map(({ value, label, desc }) => (
            <button
              key={value}
              onClick={() => setVisibility(value)}
              disabled={loading}
              style={{
                display: 'flex', alignItems: 'center', gap: 12,
                padding: '12px 16px', borderRadius: 4, textAlign: 'left',
                background: visibility === value ? 'var(--accent-muted)' : 'var(--bg-elevated)',
                border: `1.5px solid ${visibility === value ? 'var(--accent)' : 'var(--border)'}`,
                cursor: 'pointer', fontFamily: 'inherit',
                transition: 'background 0.12s, border-color 0.12s',
              }}
            >
              <div style={{
                width: 18, height: 18, borderRadius: '50%', flexShrink: 0,
                border: `2px solid ${visibility === value ? 'var(--accent)' : 'var(--border)'}`,
                background: visibility === value ? 'var(--accent)' : 'transparent',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}>
                {visibility === value && <div style={{ width: 7, height: 7, borderRadius: '50%', background: '#fff' }} />}
              </div>
              <div>
                <p style={{ margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--text-1)' }}>{label}</p>
                <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--text-3)' }}>{desc}</p>
              </div>
            </button>
          ))}
        </div>
        <div style={{ marginTop: 16 }}>
          <PrimaryBtn onClick={handleSave} disabled={loading}>
            {saved ? <><Check size={13} /> {t('common_done')}</> : t('set_priv_save')}
          </PrimaryBtn>
        </div>
      </div>

      <div style={{ marginBottom: 28 }}>
        <FieldLabel>{t('bl_list_title')}</FieldLabel>
        <SubLabel>{t('bl_list_hint')}</SubLabel>
        <div style={{ marginTop: 14 }}>
          {blocked === 'failed' && <p role="alert" style={{ margin: 0, fontSize: 13, color: 'var(--red)' }}>{t('bl_list_failed')}</p>}
          {Array.isArray(blocked) && blocked.length === 0 && (
            <p style={{ margin: 0, fontSize: 13, color: 'var(--text-3)' }}>{t('bl_list_empty')}</p>
          )}
          {Array.isArray(blocked) && blocked.length > 0 && (
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {blocked.map((entry) => (
                <li key={entry.userId} style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
                  padding: '10px 14px', borderRadius: 4,
                  background: 'var(--bg-elevated)', border: '1px solid var(--border)',
                }}>
                  <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-1)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {entry.username ?? t('bl_unknown_user')}
                  </span>
                  <button
                    onClick={() => handleUnblock(entry.userId)}
                    disabled={unblocking === entry.userId}
                    style={{
                      height: 32, padding: '0 12px', borderRadius: 4, flexShrink: 0,
                      background: 'transparent', border: '1px solid var(--border)',
                      color: 'var(--text-1)', fontSize: 12.5, fontWeight: 600, fontFamily: 'inherit',
                      cursor: unblocking === entry.userId ? 'not-allowed' : 'pointer',
                      opacity: unblocking === entry.userId ? 0.6 : 1,
                    }}
                  >
                    {t('bl_unblock')}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {unblockFailed && <p role="alert" style={{ margin: '10px 0 0', fontSize: 13, color: 'var(--red)' }}>{t('bl_unblock_failed')}</p>}
        </div>
      </div>

      {moderator && (
        <div style={{ marginBottom: 28 }}>
          <FieldLabel>Moderation</FieldLabel>
          <SubLabel>Reports made by users. Only moderators see this.</SubLabel>
          <Link
            href="/settings/reports"
            style={{
              display: 'inline-flex', alignItems: 'center', height: 34, padding: '0 14px', marginTop: 14,
              borderRadius: 4, background: 'var(--bg-elevated)', border: '1px solid var(--border)',
              color: 'var(--text-1)', fontSize: 12.5, fontWeight: 600, textDecoration: 'none',
            }}
          >
            Open reports
          </Link>
        </div>
      )}
    </div>
  );
}
