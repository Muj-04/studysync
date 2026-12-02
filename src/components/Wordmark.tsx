/**
 * "StudySync" with "Sync" in brand purple. "Study" inherits the surrounding text
 * colour: white on dark backgrounds, dark on light ones.
 *   tone="dark"  → on a dark background (lighter purple for contrast)
 *   tone="light" → on a light background (brand purple)
 *   tone="auto"  → follows the app theme via --brand-sync (globals.css)
 */
const SYNC_COLOR = {
  dark: '#8B5CF6',
  light: '#7540DF',
  auto: 'var(--brand-sync, #8B5CF6)',
} as const;

export default function Wordmark({ tone = 'auto' }: { tone?: keyof typeof SYNC_COLOR }) {
  return (
    <span className="ss-wordmark" style={{ display: 'inline', whiteSpace: 'nowrap' }}>
      Study<span style={{ display: 'inline', color: SYNC_COLOR[tone] }}>Sync</span>
    </span>
  );
}
