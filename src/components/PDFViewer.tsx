'use client';
import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy, PDFPageProxy, PageViewport, RenderTask } from 'pdfjs-dist';
import type { PDFDocument } from '@/types';
import {
  createTwoFingerGestureState,
  handleTwoFingerPanZoom,
  resetTwoFingerGesture,
  seedTwoFingerGesture,
} from '@/lib/touchGestures';

let pdfjsCache: typeof import('pdfjs-dist') | null = null;

async function getPDFJS() {
  if (pdfjsCache) return pdfjsCache;
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.js';
  pdfjsCache = pdfjs;
  return pdfjs;
}

export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 2.0;

export function clampZoom(z: number) {
  return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z)) * 100) / 100;
}

export interface HighlightRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Props {
  document: PDFDocument;
  zoom?: number;
  onZoomChange?: (zoom: number) => void;
  onCanvasDimensions?: (cssW: number, cssH: number) => void;
  overlay?: React.ReactNode;
  /** Called after each successful page render with the page object and CSS-scale viewport. */
  onPageReady?: (page: PDFPageProxy, cssViewport: PageViewport) => void;
  /** Highlight rectangles to render over the PDF (in CSS pixels, relative to canvas top-left). */
  searchHighlights?: HighlightRect[];
  /** Index of the currently active highlight (orange vs yellow). */
  searchActiveIndex?: number;
  allowPinchZoom?: boolean;
}

/** How long the page area must keep its new width before the page is drawn again. */
const REFIT_AFTER_MS = 250;

export default function PDFViewer({
  document, zoom = 1, onZoomChange, onCanvasDimensions, overlay,
  onPageReady, searchHighlights, searchActiveIndex, allowPinchZoom = false,
}: Props) {
  const canvasRef    = useRef<HTMLCanvasElement>(null);
  const scrollRef    = useRef<HTMLDivElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const pdfRef      = useRef<PDFDocumentProxy | null>(null);
  const pdfUrlRef   = useRef<string>('');
  const renderTaskRef = useRef<RenderTask | null>(null);
  // Holds a cancel fn for any in-progress TextLayer render so we can abort it
  // before starting a new one (avoids stale spans from a previous page appearing).
  const textLayerInstanceRef = useRef<{ cancel: () => void } | null>(null);
  const onDimsRef       = useRef(onCanvasDimensions);
  const onZoomChangeRef = useRef(onZoomChange);
  const onPageReadyRef  = useRef(onPageReady);
  const liveZoomRef     = useRef(zoom);
  const allowPinchZoomRef = useRef(allowPinchZoom);
  const twoFingerGestureRef = useRef(createTwoFingerGestureState());
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // null = not yet checked; true = has text; false = no text (scanned/image page)
  const [hasText, setHasText] = useState<boolean | null>(null);
  // CSS canvas dimensions — used to size the wrapper div for highlight positioning
  const [cssDims, setCssDims] = useState<{ w: number; h: number } | null>(null);
  // Ref map for scrolling active highlight into view
  const highlightRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  useEffect(() => { onDimsRef.current      = onCanvasDimensions; });
  useEffect(() => { onZoomChangeRef.current = onZoomChange; });
  useEffect(() => { onPageReadyRef.current  = onPageReady; });
  useEffect(() => { liveZoomRef.current     = zoom; });
  useEffect(() => { allowPinchZoomRef.current = allowPinchZoom; });
  useEffect(() => { return () => { pdfRef.current?.loadingTask.destroy(); }; }, []);

  // Scroll active highlight into view when it changes
  useEffect(() => {
    if (searchActiveIndex == null) return;
    const el = highlightRefs.current.get(searchActiveIndex);
    el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [searchActiveIndex]);

  // The page is drawn to fit the width it has. When that width changes (an iPad
  // is turned, a side panel opens or closes) draw it again; before, it kept the
  // old size until the next page turn. offsetWidth, not clientWidth, so that a
  // scrollbar appearing cannot start a loop; and only once the size has settled.
  const [fitWidth, setFitWidth] = useState(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let known = el.offsetWidth;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const observer = new ResizeObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const now = el.offsetWidth;
        if (now === 0 || now === known) return;
        known = now;
        setFitWidth(now);
      }, REFIT_AFTER_MS);
    });
    observer.observe(el);
    return () => { observer.disconnect(); if (timer) clearTimeout(timer); };
  }, []);

  // PDF render — re-runs on page, url, or zoom change, and when the width changes
  useEffect(() => {
    const canvas   = canvasRef.current;
    const scrollEl = scrollRef.current;
    if (!canvas || !scrollEl) return;

    let cancelled = false;
    setIsLoading(true);
    setError(null);
    setHasText(null); // reset per-page text status immediately

    async function render() {
      try {
        const pdfjs = await getPDFJS();

        if (pdfUrlRef.current !== document.url) {
          if (pdfRef.current) { await pdfRef.current.loadingTask.destroy(); pdfRef.current = null; }
          const loaded = await pdfjs.getDocument({ url: document.url }).promise;
          if (cancelled) { await loaded.loadingTask.destroy(); return; }
          pdfRef.current = loaded;
          pdfUrlRef.current = document.url;
        }

        if (!pdfRef.current || cancelled) return;

        const page = await pdfRef.current.getPage(document.currentPage);
        if (cancelled) return;

        renderTaskRef.current?.cancel();

        const dpr        = window.devicePixelRatio || 1;
        const panelWidth = (scrollRef.current?.clientWidth ?? 400) - 48;
        const baseVp     = page.getViewport({ scale: 1 });
        // CSS-scale viewport — used for search coordinate mapping
        const cssScale   = (panelWidth / baseVp.width) * zoom;
        const cssVp      = page.getViewport({ scale: cssScale });
        // High-DPR viewport — used for canvas rendering
        const viewport   = page.getViewport({ scale: cssScale * dpr });

        canvas!.width        = viewport.width;
        canvas!.height       = viewport.height;
        canvas!.style.width  = `${cssVp.width}px`;
        canvas!.style.height = `${cssVp.height}px`;

        renderTaskRef.current = page.render({ canvas: canvas!, viewport });
        await renderTaskRef.current.promise;

        if (cancelled) return;

        setIsLoading(false);
        setCssDims({ w: cssVp.width, h: cssVp.height });
        onDimsRef.current?.(cssVp.width, cssVp.height);
        onPageReadyRef.current?.(page, cssVp);

        // ── Text layer ──────────────────────────────────────────────────────
        // Cancel any in-progress text layer from the previous page to prevent
        // its spans from appearing after we've already cleared the container.
        textLayerInstanceRef.current?.cancel();
        textLayerInstanceRef.current = null;

        const tlContainer = textLayerRef.current;
        if (!tlContainer) return;

        tlContainer.innerHTML = '';
        tlContainer.style.setProperty('--total-scale-factor', String(cssScale));

        try {
          // Use getTextContent (promise-based) rather than streamTextContent so
          // we can inspect the result before rendering and catch encoding errors
          // that silently produce no items on some PDFs.
          const textContent = await page.getTextContent({ includeMarkedContent: true });
          if (cancelled) return;

          // Count text items that actually contain non-whitespace characters.
          // TextMarkedContent items don't have a `str` field — skip them.
          const nonEmptyCount = textContent.items.filter(
            (item) => 'str' in item && (item as { str: string }).str.trim().length > 0,
          ).length;
          const totalTextItems = textContent.items.filter((item) => 'str' in item).length;

          console.log(
            `[TextLayer] Page ${document.currentPage}: ` +
            `${totalTextItems} text item(s), ${nonEmptyCount} non-empty — ` +
            (nonEmptyCount > 0 ? 'text layer enabled' : 'no extractable text (image/scanned page)'),
          );

          if (nonEmptyCount === 0) {
            setHasText(false);
            return;
          }

          setHasText(true);

          const layer = new pdfjs.TextLayer({
            textContentSource: textContent,
            container: tlContainer,
            viewport: cssVp,
          });
          textLayerInstanceRef.current = { cancel: () => layer.cancel() };
          await layer.render();
          if (!cancelled) textLayerInstanceRef.current = null;
        } catch (err) {
          console.warn(
            `[TextLayer] Page ${document.currentPage} failed to render:`,
            err,
          );
          if (!cancelled) setHasText(false);
        }
      } catch (err) {
        if (cancelled) return;
        if ((err as Error).name === 'RenderingCancelledException') return;
        setError('Failed to render this page.');
        setIsLoading(false);
      }
    }

    render();
    return () => {
      cancelled = true;
      renderTaskRef.current?.cancel();
      textLayerInstanceRef.current?.cancel();
      textLayerInstanceRef.current = null;
    };
  }, [document.url, document.currentPage, zoom, fitWidth]);

  // Ctrl / Cmd + scroll zoom
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const handleWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.1 : -0.1;
      const next  = clampZoom(liveZoomRef.current + delta);
      liveZoomRef.current = next;
      onZoomChangeRef.current?.(next);
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, []);

  // Two-finger pan stays active even while drawing so iPad users can
  // navigate without leaving the pen tool. Pinch zoom is only enabled by
  // cursor mode callers, where the user is intentionally navigating.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) seedTwoFingerGesture(e, twoFingerGestureRef.current);
    };
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 2) return;
      handleTwoFingerPanZoom(e, twoFingerGestureRef.current, {
        scrollEl: el,
        getZoom: () => liveZoomRef.current,
        onZoomChange: (next) => {
          liveZoomRef.current = next;
          onZoomChangeRef.current?.(next);
        },
        clampZoom,
        allowPinchZoom: allowPinchZoomRef.current,
      });
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) resetTwoFingerGesture(twoFingerGestureRef.current);
    };
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove',  onTouchMove,  { passive: false });
    el.addEventListener('touchend',   onTouchEnd);
    el.addEventListener('touchcancel', onTouchEnd);
    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove',  onTouchMove);
      el.removeEventListener('touchend',   onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
    };
  }, []);

  return (
    <div
      ref={scrollRef}
      style={{ flex: 1, minHeight: 0, overflow: 'auto', position: 'relative' }}
    >
      {/* ── Skeleton overlay ─────────────────────────────────────────────────
          Positioned relative to scrollRef (flex:1 → always has full height).
          The inner flex div has width:max-content / no explicit height, so
          absolute children inside it collapse to nearly 0 px on first load.
          Here we correctly overlay the entire scroll area. ────────────────── */}
      {isLoading && (
        <div
          className="animate-fade-in"
          style={{
            position: 'absolute', inset: 0, zIndex: 10,
            display: 'flex', justifyContent: 'center', alignItems: 'flex-start',
            padding: 24, pointerEvents: 'none',
            background: 'var(--bg-app)',
          }}
        >
          <div style={{
            ...(cssDims
              ? { width: cssDims.w, height: cssDims.h }
              : { width: '100%', maxWidth: 560, aspectRatio: '0.707 / 1' }),
            flexShrink: 0,
            background: 'var(--bg-panel)',
            borderRadius: 3,
            boxShadow: '0 8px 32px rgba(0,0,0,0.5), 0 2px 8px rgba(0,0,0,0.3)',
            padding: '9% 12%',
            display: 'flex', flexDirection: 'column', gap: 11,
            overflow: 'hidden', boxSizing: 'border-box',
          }}>
            {/* animate-pulse is a Tailwind built-in → always works */}
            <div className="animate-pulse" style={{ height: 17, width: '52%', background: 'var(--bg-active)', borderRadius: 4, marginBottom: 10, flexShrink: 0 }} />
            <div className="animate-pulse" style={{ height: 10, width: '100%', background: 'var(--bg-active)', borderRadius: 3, flexShrink: 0 }} />
            <div className="animate-pulse" style={{ height: 10, width: '97%',  background: 'var(--bg-active)', borderRadius: 3, flexShrink: 0 }} />
            <div className="animate-pulse" style={{ height: 10, width: '89%',  background: 'var(--bg-active)', borderRadius: 3, flexShrink: 0 }} />
            <div className="animate-pulse" style={{ height: 10, width: '94%',  background: 'var(--bg-active)', borderRadius: 3, flexShrink: 0 }} />
            <div style={{ height: 6, flexShrink: 0 }} />
            <div className="animate-pulse" style={{ height: 10, width: '100%', background: 'var(--bg-active)', borderRadius: 3, flexShrink: 0 }} />
            <div className="animate-pulse" style={{ height: 10, width: '93%',  background: 'var(--bg-active)', borderRadius: 3, flexShrink: 0 }} />
            <div className="animate-pulse" style={{ height: 10, width: '98%',  background: 'var(--bg-active)', borderRadius: 3, flexShrink: 0 }} />
            <div className="animate-pulse" style={{ height: 10, width: '82%',  background: 'var(--bg-active)', borderRadius: 3, flexShrink: 0 }} />
            <div style={{ height: 6, flexShrink: 0 }} />
            <div className="animate-pulse" style={{ height: 10, width: '100%', background: 'var(--bg-active)', borderRadius: 3, flexShrink: 0 }} />
            <div className="animate-pulse" style={{ height: 10, width: '96%',  background: 'var(--bg-active)', borderRadius: 3, flexShrink: 0 }} />
            <div className="animate-pulse" style={{ height: 10, width: '75%',  background: 'var(--bg-active)', borderRadius: 3, flexShrink: 0 }} />
            <div style={{ height: 6, flexShrink: 0 }} />
            <div className="animate-pulse" style={{ height: 10, width: '100%', background: 'var(--bg-active)', borderRadius: 3, flexShrink: 0 }} />
            <div className="animate-pulse" style={{ height: 10, width: '88%',  background: 'var(--bg-active)', borderRadius: 3, flexShrink: 0 }} />
            <div className="animate-pulse" style={{ height: 10, width: '70%',  background: 'var(--bg-active)', borderRadius: 3, flexShrink: 0 }} />
          </div>
        </div>
      )}

      <div
        style={{
          display: 'flex', justifyContent: 'center', alignItems: 'flex-start',
          padding: 24,
          minWidth: '100%', width: 'max-content', boxSizing: 'border-box',
          position: 'relative',
        }}
      >
        {error && (
          <div style={{
            position: 'absolute', inset: 0, zIndex: 10,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <div style={{
              display: 'flex', alignItems: 'center', gap: 8,
              padding: '10px 16px', borderRadius: 8,
              background: 'var(--red-muted)',
              border: '1px solid rgba(229,72,77,.25)',
            }}>
              <p style={{ fontSize: 12.5, color: 'var(--red)', fontWeight: 500 }}>{error}</p>
            </div>
          </div>
        )}

        {/* Canvas wrapper — gives a positioning context for highlight rects and text layer */}
        <div style={{ position: 'relative', display: 'inline-block', flexShrink: 0 }}>
          <canvas
            ref={canvasRef}
            style={{
              display: 'block',
              borderRadius: 3,
              boxShadow: '0 8px 32px rgba(0,0,0,0.5), 0 2px 8px rgba(0,0,0,0.3)',
              opacity: isLoading ? 0 : 1,
              transition: 'opacity 0.25s ease',
            }}
          />

          <div ref={textLayerRef} className="pdf-text-layer" />

          {/* Scanned-page notice */}
          {!isLoading && hasText === false && (
            <div
              style={{
                position: 'absolute',
                bottom: 14,
                left: '50%',
                transform: 'translateX(-50%)',
                zIndex: 3,
                pointerEvents: 'none',
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '5px 13px',
                borderRadius: 20,
                background: 'rgba(0,0,0,0.55)',
                border: '1px solid rgba(255,255,255,0.1)',
                backdropFilter: 'blur(6px)',
                WebkitBackdropFilter: 'blur(6px)',
                whiteSpace: 'nowrap',
              }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none"
                stroke="rgba(255,255,255,0.55)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <path d="M3 9h18M9 21V9" />
              </svg>
              <span style={{ fontSize: 11.5, color: 'rgba(255,255,255,0.6)', fontWeight: 500 }}>
                This page has no selectable text
              </span>
            </div>
          )}

          {/* Search highlights */}
          {cssDims && searchHighlights && searchHighlights.length > 0 && searchHighlights.map((h, i) => {
            const isActive = i === searchActiveIndex;
            return (
              <div
                key={i}
                ref={(el) => {
                  if (el) highlightRefs.current.set(i, el);
                  else highlightRefs.current.delete(i);
                }}
                style={{
                  position: 'absolute',
                  left: h.x, top: h.y,
                  width: h.w, height: h.h,
                  background: isActive
                    ? 'rgba(255, 110, 20, 0.55)'
                    : 'rgba(255, 210, 0, 0.38)',
                  borderRadius: 2,
                  outline: isActive ? '1.5px solid rgba(255,110,20,0.7)' : 'none',
                  pointerEvents: 'none',
                  zIndex: 4,
                  mixBlendMode: 'multiply',
                }}
              />
            );
          })}
        </div>

        {overlay}
      </div>
    </div>
  );
}
