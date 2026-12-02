import type { CSSProperties } from 'react';

export const BRAND_MARK_SRC = '/brand/studysync-mark.png';

interface BrandMarkProps {
  size?: number;
  className?: string;
  style?: CSSProperties;
}

/**
 * The StudySync logo mark (sync arrows, page and pencil on a dark rounded tile).
 * Decorative: every place it appears already shows the "StudySync" name next to it
 * or has its own aria-label, so the image itself is hidden from screen readers.
 */
export default function BrandMark({ size = 32, className, style }: BrandMarkProps) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- tiny static asset; next/image adds nothing here
    <img
      src={BRAND_MARK_SRC}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={className}
      style={{ display: 'block', flexShrink: 0, borderRadius: Math.round(size * 0.225), ...style }}
    />
  );
}
