'use client';
import { useEffect, useRef, useState, type CSSProperties, type MouseEventHandler, type ReactNode } from 'react';

/** How long the button waits for the second press before it goes back. */
export const CONFIRM_DELETE_MS = 4000;

interface Props {
  /** Runs on the second press. */
  onConfirm: () => void;
  /** What is deleted, for screen readers and the tooltip: "Delete voice note". */
  label: string;
  /** The button's normal content (usually an icon). */
  children: ReactNode;
  /** Shown after the first press. */
  confirmText?: string;
  className?: string;
  style?: CSSProperties;
  /** Extra style while it waits for the second press. */
  armedStyle?: CSSProperties;
  /** Keep the click from reaching a parent (cards that open on click). */
  stopPropagation?: boolean;
  onMouseOver?: MouseEventHandler<HTMLButtonElement>;
  onMouseOut?: MouseEventHandler<HTMLButtonElement>;
}

/**
 * A delete button that needs two presses. The first press turns it into a red
 * "Delete?"; a second press within a few seconds deletes. Anything else (time,
 * moving focus away) puts it back. Deleting used to happen on the first press,
 * with no way back, on buttons as small as 14 px.
 */
export default function ConfirmDeleteButton({
  onConfirm, label, children, confirmText = 'Delete?', className, style, armedStyle, stopPropagation = false,
  onMouseOver, onMouseOut,
}: Props) {
  const [armed, setArmed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const disarm = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setArmed(false);
  };

  return (
    <button
      type="button"
      className={className}
      title={armed ? `${label}: press again to confirm` : label}
      aria-label={armed ? `${label}: press again to confirm` : label}
      data-armed={armed ? 'true' : undefined}
      onClick={(event) => {
        if (stopPropagation) event.stopPropagation();
        if (!armed) {
          setArmed(true);
          timer.current = setTimeout(disarm, CONFIRM_DELETE_MS);
          return;
        }
        disarm();
        onConfirm();
      }}
      onBlur={disarm}
      onMouseOver={armed ? undefined : onMouseOver}
      onMouseOut={armed ? undefined : onMouseOut}
      style={{
        ...style,
        ...(armed ? {
          width: 'auto', minWidth: style?.width, padding: '0 8px',
          background: 'var(--red)', color: '#fff', borderColor: 'var(--red)',
          fontSize: 11, fontWeight: 700, fontFamily: 'inherit', whiteSpace: 'nowrap',
          opacity: 1,
          ...armedStyle,
        } : null),
      }}
    >
      {armed ? confirmText : children}
    </button>
  );
}
