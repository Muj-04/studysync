'use client';
import { useEffect, useState, useCallback } from 'react';
import { useLanguage } from '@/contexts/LanguageContext';
import { Sun, Moon, Globe2 } from 'lucide-react';
import { KEYS, storageGet, storageSet } from '@/lib/storage';
import { loadUserPreferences, saveUserPreferences, getUserSettings, saveUserSettings } from '@/lib/supabase/db';
import { applyPreferences, FONT_STACKS } from '@/lib/preferences';
import { Divider, FieldLabel, SectionTitle, SubLabel, ChipRow, Chip } from './controls';

export function AppearanceSection() {
  const { lang: language, setLang, t } = useLanguage();
  const [loading, setLoading] = useState(true);

  const [isDark, setIsDark] = useState(true);
  const [fontSize, setFontSize]     = useState<'small' | 'medium' | 'large'>('medium');
  const [fontFamily, setFontFamily] = useState<'default' | 'serif' | 'mono'>('default');

  // Load from Supabase on mount
  useEffect(() => {
    getUserSettings().then((s) => {
      setLang(s.language as 'en' | 'ar');
    });
    loadUserPreferences().then((prefs) => {
      const dark = (prefs?.theme ?? storageGet<string>(KEYS.THEME) ?? 'dark') !== 'light';
      setIsDark(dark);
      setFontSize((prefs?.font_size ?? storageGet<string>(KEYS.FONT_SIZE) ?? 'medium') as 'small' | 'medium' | 'large');
      setFontFamily((prefs?.font_family ?? storageGet<string>(KEYS.FONT_FAMILY) ?? 'default') as 'default' | 'serif' | 'mono');
      setLoading(false);
    });
  }, [setLang]);

  const save = useCallback((partial: Parameters<typeof saveUserPreferences>[0]) => {
    saveUserPreferences(partial);
  }, []);

  const handleTheme = useCallback((dark: boolean) => {
    setIsDark(dark);
    storageSet(KEYS.THEME, dark ? 'dark' : 'light');
    applyPreferences({ theme: dark ? 'dark' : 'light' });
    save({ theme: dark ? 'dark' : 'light' });
  }, [save]);

  const handleFontSize = useCallback((size: 'small' | 'medium' | 'large') => {
    setFontSize(size);
    storageSet(KEYS.FONT_SIZE, size);
    applyPreferences({ fontSize: size });
    save({ font_size: size });
  }, [save]);

  const handleFontFamily = useCallback((ff: 'default' | 'serif' | 'mono') => {
    setFontFamily(ff);
    storageSet(KEYS.FONT_FAMILY, ff);
    applyPreferences({ fontFamily: ff });
    save({ font_family: ff });
  }, [save]);

  const handleLanguage = useCallback((lang: 'en' | 'ar') => {
    setLang(lang);
    saveUserSettings({ language: lang });
  }, [setLang]);

  if (loading) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 200 }}>
        <span className="spinner" style={{ width: 20, height: 20, borderRadius: '50%', border: '2.5px solid var(--border-strong)', borderTopColor: 'var(--accent)', display: 'block' }} />
      </div>
    );
  }

  return (
    <div>
      <SectionTitle>{t('set_app_title')}</SectionTitle>

      {/* ── Language ── */}
      <div style={{ marginBottom: 24 }}>
        <FieldLabel>{t('set_app_language')}</FieldLabel>
        <ChipRow>
          <Chip active={language === 'en'} onClick={() => handleLanguage('en')}>
            <Globe2 size={13} /> {t('set_app_lang_en')}
          </Chip>
          <Chip active={language === 'ar'} onClick={() => handleLanguage('ar')}>
            <Globe2 size={13} /> {t('set_app_lang_ar')}
          </Chip>
        </ChipRow>
        <SubLabel>{t('set_app_lang_hint')}</SubLabel>
      </div>

      <Divider />

      {/* ── Theme ── */}
      <div style={{ marginBottom: 24 }}>
        <FieldLabel>{t('set_app_theme')}</FieldLabel>
        <ChipRow>
          <Chip active={!isDark} onClick={() => handleTheme(false)}>
            <Sun size={13} /> {t('set_app_light')}
          </Chip>
          <Chip active={isDark} onClick={() => handleTheme(true)}>
            <Moon size={13} /> {t('set_app_dark')}
          </Chip>
        </ChipRow>
      </div>

      <Divider />

      {/* ── Font size ── */}
      <div style={{ marginBottom: 24 }}>
        <FieldLabel>{t('set_app_font_size')}</FieldLabel>
        <ChipRow>
          <Chip active={fontSize === 'small'} onClick={() => handleFontSize('small')}>{t('set_app_small')}</Chip>
          <Chip active={fontSize === 'medium'} onClick={() => handleFontSize('medium')}>{t('set_app_medium')}</Chip>
          <Chip active={fontSize === 'large'} onClick={() => handleFontSize('large')}>{t('set_app_large')}</Chip>
        </ChipRow>
        <SubLabel>{t('set_app_font_size_hint')}</SubLabel>
      </div>

      {/* ── Font family ── */}
      <div style={{ marginBottom: 0 }}>
        <FieldLabel>{t('set_app_font_family')}</FieldLabel>
        <ChipRow>
          {(Object.keys(FONT_STACKS) as ('default' | 'serif' | 'mono')[]).map((ff) => (
            <Chip key={ff} active={fontFamily === ff} onClick={() => handleFontFamily(ff)}>
              <span style={{ fontFamily: FONT_STACKS[ff], fontSize: ff === 'mono' ? 11 : 13 }}>
                {ff === 'default' ? t('set_app_font_default') : ff === 'serif' ? t('set_app_font_serif') : t('set_app_font_mono')}
              </span>
            </Chip>
          ))}
        </ChipRow>
        <SubLabel>{t('set_app_font_hint')}</SubLabel>
      </div>

    </div>
  );
}
