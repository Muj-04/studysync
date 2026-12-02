// Shared preference types + DOM application utilities.
// Used by settings page, workspace, dashboard, and the anti-FOUC layout script.

export interface UserPreferences {
  theme?: 'dark' | 'light';
  fontSize?: 'small' | 'medium' | 'large';
  fontFamily?: 'default' | 'serif' | 'mono';
  viewMode?: 'page' | 'scroll';
  defaultZoom?: number;
  defaultBg?: 'white' | 'dark';
  notifRoomJoin?: boolean;
}

export const FONT_STACKS: Record<string, string> = {
  default: "'Geist', 'Inter', system-ui, -apple-system, sans-serif",
  serif:   "Georgia, 'Times New Roman', serif",
  mono:    "'JetBrains Mono', 'Fira Code', Consolas, monospace",
};

/** CSS variables that old builds let users override. Always cleared now. */
export const LEGACY_COLOR_PROPS = ['--accent', '--accent-hover', '--accent-muted', '--violet', '--violet-muted', '--bg-app', '--bg-panel', '--bg-sidebar'] as const;

export function applyPreferences(prefs: UserPreferences) {
  if (typeof document === 'undefined') return;
  const r = document.documentElement;

  // ── Theme ──────────────────────────────────────────────────────────────────
  if (prefs.theme === 'light') r.setAttribute('data-theme', 'light');
  else if (prefs.theme === 'dark') r.removeAttribute('data-theme');

  // ── Font size ──────────────────────────────────────────────────────────────
  if (prefs.fontSize === 'small') document.body.style.fontSize = '11px';
  else if (prefs.fontSize === 'large') document.body.style.fontSize = '16px';
  else if (prefs.fontSize === 'medium') document.body.style.fontSize = '';

  // ── Brand colours ──────────────────────────────────────────────────────────
  // Accent, background and sidebar colours are no longer user-customisable:
  // StudySync always uses its brand palette from globals.css. Clear any inline
  // overrides an older build may have set so everyone gets the brand look.
  for (const prop of LEGACY_COLOR_PROPS) r.style.removeProperty(prop);

  // ── Font family ────────────────────────────────────────────────────────────
  if (prefs.fontFamily && FONT_STACKS[prefs.fontFamily]) {
    r.style.setProperty('--font-body', FONT_STACKS[prefs.fontFamily]);
  }
}

export function getInitials(nameOrEmail: string): string {
  const name = nameOrEmail.split('@')[0].trim();
  const parts = name.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}
