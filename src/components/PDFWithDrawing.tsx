'use client';
import { forwardRef, useRef, useEffect, useLayoutEffect, useState, useCallback, useImperativeHandle } from 'react';
import { applyDrawingStyle, compactDrawing, compactPoints, EMPTY_DRAWING, getBaseImage, parseDrawing, renderDrawing, serializeDrawing, withStroke, type StrokeTool, type VectorDrawing } from '@/lib/vectorDrawing';
import PDFViewer from './PDFViewer';
import { createTouchDrawing, type TouchDrawing, type TouchStep } from '@/lib/penInput';
import PDFSearchBar from './PDFSearchBar';
import TextNotesLayer from './TextNotesLayer';
import type { HighlightRect } from './PDFViewer';
import type { PDFDocument, TextNote, PDFPageImage } from '@/types';
import { getDrawingCursor, MAX_UNDO_HISTORY } from '@/lib/drawing';
import type { Tool, PenType } from '@/lib/drawing';
import type { PDFPageProxy, PageViewport } from 'pdfjs-dist';

interface TextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  dir: string;
  fontName: string;
  hasEOL: boolean;
}

// ── Drawing helpers ───────────────────────────────────────────────────────────

type LineState =
  | { phase: 'idle' }
  | { phase: 'active'; start: { x: number; y: number } };

function constrainToAngle(
  start: { x: number; y: number },
  end: { x: number; y: number },
): { x: number; y: number } {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const angle = Math.atan2(dy, dx) * (180 / Math.PI);
  const snapped = Math.round(angle / 45) * 45;
  const snapRad = snapped * (Math.PI / 180);
  const dist = Math.sqrt(dx * dx + dy * dy);
  return { x: start.x + dist * Math.cos(snapRad), y: start.y + dist * Math.sin(snapRad) };
}

export interface DrawingCanvasHandle {
  clear: () => void;
  undo?: () => void;
  redo?: () => void;
  loadData?: (data: string) => void;
  insertImage?: (dataUrl: string) => void;
}

// ── Search helpers ────────────────────────────────────────────────────────────

function computeHighlights(
  items: TextItem[],
  query: string,
  viewport: PageViewport,
): HighlightRect[] {
  const q = query.toLowerCase().trim();
  if (!q) return [];
  const results: HighlightRect[] = [];
  for (const item of items) {
    if (!item.str) continue;
    const lower = item.str.toLowerCase();
    const [, , c, d, e, f] = item.transform;
    const fontH = Math.abs(d) || Math.abs(c) || 10;
    let start = 0;
    while (true) {
      const found = lower.indexOf(q, start);
      if (found === -1) break;
      const startFrac = found / item.str.length;
      const endFrac   = Math.min((found + q.length) / item.str.length, 1);
      const x0 = e + startFrac * item.width;
      const x1 = e + endFrac   * item.width;
      const [vx0, vy_base]  = viewport.convertToViewportPoint(x0, f);
      const [vx1]           = viewport.convertToViewportPoint(x1, f);
      const [, vy_top]      = viewport.convertToViewportPoint(x0, f + fontH);
      results.push({
        x: Math.min(vx0, vx1),
        y: Math.min(vy_base, vy_top),
        w: Math.abs(vx1 - vx0),
        h: Math.abs(vy_base - vy_top),
      });
      start = found + q.length;
    }
  }
  return results;
}

async function searchPage(
  page: PDFPageProxy,
  cssViewport: PageViewport,
  query: string,
): Promise<HighlightRect[]> {
  const textContent = await page.getTextContent();
  const items = textContent.items.filter((item): item is TextItem => 'str' in item);
  return computeHighlights(items, query, cssViewport);
}

// ── ImageToolbar ──────────────────────────────────────────────────────────────

function ImageToolbar({
  image, canvasDims, onSizeChange, onLock, onDelete,
}: {
  image: PDFPageImage;
  canvasDims: { w: number; h: number };
  onSizeChange: (delta: number) => void;
  onLock: () => void;
  onDelete: () => void;
}) {
  const [lockPending, setLockPending] = useState(false);
  const imgLeft = image.x * canvasDims.w;
  const imgTop  = image.y * canvasDims.h;
  const TOOLBAR_H = 34;
  const GAP = 6;
  const toolTop  = Math.max(4, imgTop - TOOLBAR_H - GAP);
  const toolLeft = Math.max(4, Math.min(imgLeft, canvasDims.w - 320));

  const btnBase: React.CSSProperties = {
    height: 26, padding: '0 10px',
    display: 'flex', alignItems: 'center', gap: 4,
    borderRadius: 5,
    background: 'var(--bg-elevated)',
    border: '1px solid var(--border)',
    color: 'var(--text-2)',
    cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, fontWeight: 500,
    whiteSpace: 'nowrap', flexShrink: 0,
    transition: 'background 0.12s, color 0.12s, border-color 0.12s',
  };
  const divider = <div style={{ width: 1, height: 18, background: 'var(--border)', flexShrink: 0 }} />;

  return (
    <div
      data-image-toolbar=""
      style={{
        position: 'absolute', left: toolLeft, top: toolTop, zIndex: 10,
        display: 'flex', alignItems: 'center', gap: 5,
        padding: '0 8px',
        height: TOOLBAR_H,
        background: 'var(--bg-panel)',
        border: '1px solid var(--border-strong)',
        borderRadius: 8,
        boxShadow: '0 4px 20px rgba(0,0,0,0.45)',
        pointerEvents: 'auto',
        userSelect: 'none',
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <button
        style={btnBase}
        onMouseOver={(e) => Object.assign(e.currentTarget.style, { background: 'var(--bg-hover)', color: 'var(--text-1)' })}
        onMouseOut={(e) => Object.assign(e.currentTarget.style, { background: 'var(--bg-elevated)', color: 'var(--text-2)' })}
        onClick={() => onSizeChange(-0.05)}
        title="Shrink image"
      >−</button>
      <button
        style={btnBase}
        onMouseOver={(e) => Object.assign(e.currentTarget.style, { background: 'var(--bg-hover)', color: 'var(--text-1)' })}
        onMouseOut={(e) => Object.assign(e.currentTarget.style, { background: 'var(--bg-elevated)', color: 'var(--text-2)' })}
        onClick={() => onSizeChange(+0.05)}
        title="Grow image"
      >+</button>
      {divider}
      {lockPending ? (
        <>
          <span style={{ fontSize: 10.5, color: '#f59e0b', whiteSpace: 'nowrap', maxWidth: 200 }}>
            Once locked, image cannot be moved or resized.
          </span>
          <button style={{ ...btnBase, color: '#f59e0b', borderColor: '#f59e0b' }} onClick={() => { onLock(); setLockPending(false); }}>
            Confirm Lock
          </button>
          <button
            style={btnBase}
            onClick={() => setLockPending(false)}
            onMouseOver={(e) => Object.assign(e.currentTarget.style, { background: 'var(--bg-hover)', color: 'var(--text-1)' })}
            onMouseOut={(e) => Object.assign(e.currentTarget.style, { background: 'var(--bg-elevated)', color: 'var(--text-2)' })}
          >Cancel</button>
        </>
      ) : (
        <button
          style={btnBase}
          onClick={() => setLockPending(true)}
          onMouseOver={(e) => Object.assign(e.currentTarget.style, { background: 'var(--bg-hover)', color: 'var(--text-1)' })}
          onMouseOut={(e) => Object.assign(e.currentTarget.style, { background: 'var(--bg-elevated)', color: 'var(--text-2)' })}
        >Lock Image</button>
      )}
      {divider}
      <button
        style={{ ...btnBase, color: '#ef4444', borderColor: '#ef4444' }}
        onMouseOver={(e) => Object.assign(e.currentTarget.style, { background: 'rgba(239,68,68,0.1)' })}
        onMouseOut={(e) => Object.assign(e.currentTarget.style, { background: 'var(--bg-elevated)' })}
        onClick={onDelete}
        title="Remove image"
      >Remove</button>
    </div>
  );
}

// ── Props ─────────────────────────────────────────────────────────────────────

interface Props {
  document: PDFDocument;
  tool: Tool;
  penType: PenType;
  color: string;
  strokeSize: number;
  savedData?: string;
  onSave: (data: string) => void;
  zoom?: number;
  onZoomChange?: (zoom: number) => void;
  interactive?: boolean;
  notes?: TextNote[];
  onNotesChange?: (notes: TextNote[]) => void;
  onActivateTextTool?: () => void;
  onExitTextTool?: () => void;
  searchOpen?: boolean;
  onSearchClose?: () => void;
  pageImages?: PDFPageImage[];
  onSavePageImages?: (images: PDFPageImage[]) => void;
}

// ── Interaction state ─────────────────────────────────────────────────────────

type DragState =
  | { kind: 'none' }
  | { kind: 'drag';   imageId: string; startMX: number; startMY: number; startImg: PDFPageImage }
  | { kind: 'resize'; imageId: string; corner: 'tl' | 'tr' | 'bl' | 'br'; startMX: number; startMY: number; startImg: PDFPageImage };

// ── Component ─────────────────────────────────────────────────────────────────

const PDFWithDrawing = forwardRef<DrawingCanvasHandle, Props>(
  function PDFWithDrawing({
    document, tool, penType, color, strokeSize, savedData, onSave,
    zoom = 1, onZoomChange, interactive = true,
    notes, onNotesChange, onActivateTextTool, onExitTextTool,
    searchOpen = false, onSearchClose,
    pageImages, onSavePageImages,
  }, ref) {
    const drawCanvasRef      = useRef<HTMLCanvasElement>(null);
    const remoteCanvasRef    = useRef<HTMLCanvasElement>(null);
    // Ref on the inner container div — used to compute normalized coords for image interaction
    const canvasContainerRef = useRef<HTMLDivElement>(null);
    const isDrawing  = useRef(false);
    const lastPos    = useRef<{ x: number; y: number } | null>(null);
    const [canvasDims, setCanvasDims] = useState<{ w: number; h: number } | null>(null);
    const canvasDimsRef = useRef(canvasDims);

    // The page's drawing as strokes (see lib/vectorDrawing). The canvas always
    // shows exactly this; saves send it serialized.
    const drawingRef = useRef<VectorDrawing>(EMPTY_DRAWING);
    const strokePointsRef = useRef<Array<{ x: number; y: number }>>([]);
    const canvasIdentity = useRef('');
    const lastEmittedData = useRef<string | undefined>(undefined);
    const emitDrawing = useCallback((data: string) => {
      lastEmittedData.current = data;
      onSave(data);
    }, [onSave]);

    const lineStateRef  = useRef<LineState>({ phase: 'idle' });
    // Undo/redo keep earlier states of the drawing (cheap: strokes are shared).
    const undoStack     = useRef<VectorDrawing[]>([]);
    const redoStack     = useRef<VectorDrawing[]>([]);
    const shiftSnapRef  = useRef<{ active: boolean; startPos: { x: number; y: number } }>({
      active: false, startPos: { x: 0, y: 0 },
    });

    // ── Image annotation state ────────────────────────────────────────────────
    const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
    const [dragImages, setDragImages]           = useState<PDFPageImage[] | null>(null);

    // Stable refs so event handlers always see the latest values without re-subscribing
    const pageImagesRef         = useRef<PDFPageImage[]>([]);
    const onSavePageImagesRef   = useRef<((imgs: PDFPageImage[]) => void) | undefined>(undefined);
    const selectedImageIdRef    = useRef<string | null>(null);
    const dragRef               = useRef<DragState>({ kind: 'none' });

    // Computed at render time, mirrored to a ref so the window listener can read it without deps
    const canDrawNow         = interactive && tool !== 'text' && tool !== 'cursor';
    const isInteractingImages = interactive && tool === 'cursor';
    const isInteractingRef   = useRef(false);

    // displayImages: during a drag/resize use the local optimistic copy, otherwise use props
    const displayImages = dragImages ?? (pageImages ?? []);

    // ── Search state ──────────────────────────────────────────────────────────
    const [searchQuery,    setSearchQuery]    = useState('');
    const [searchRects,    setSearchRects]    = useState<HighlightRect[]>([]);
    const [activeMatchIdx, setActiveMatchIdx] = useState(0);
    const pdfPageRef     = useRef<PDFPageProxy | null>(null);
    const cssViewportRef = useRef<PageViewport | null>(null);
    const searchQueryRef = useRef('');

    useLayoutEffect(() => {
      canvasDimsRef.current = canvasDims;
      pageImagesRef.current = pageImages ?? [];
      onSavePageImagesRef.current = onSavePageImages;
      selectedImageIdRef.current = selectedImageId;
      isInteractingRef.current = isInteractingImages;
      searchQueryRef.current = searchQuery;
    }, [canvasDims, pageImages, onSavePageImages, selectedImageId, isInteractingImages, searchQuery]);

    const [previousSearchOpen, setPreviousSearchOpen] = useState(searchOpen);
    if (previousSearchOpen !== searchOpen) {
      setPreviousSearchOpen(searchOpen);
      if (!searchOpen) { setSearchQuery(''); setSearchRects([]); setActiveMatchIdx(0); }
    }

    useEffect(() => {
      const q = searchQuery.trim();
      if (!q) return;
      const page = pdfPageRef.current;
      const vp   = cssViewportRef.current;
      if (!page || !vp) return;
      let cancelled = false;
      const timer = setTimeout(async () => {
        const rects = await searchPage(page, vp, q);
        if (!cancelled) { setSearchRects(rects); setActiveMatchIdx(0); }
      }, 120);
      return () => { cancelled = true; clearTimeout(timer); };
    }, [searchQuery, document.currentPage]);

    const handlePageReady = useCallback((page: PDFPageProxy, cssVp: PageViewport) => {
      pdfPageRef.current     = page;
      cssViewportRef.current = cssVp;
      const q = searchQueryRef.current.trim();
      if (!q) { setSearchRects([]); return; }
      searchPage(page, cssVp, q).then((rects) => { setSearchRects(rects); setActiveMatchIdx(0); });
    }, []);

    const goNext = useCallback(() => {
      setActiveMatchIdx((i) => (searchRects.length === 0 ? 0 : (i + 1) % searchRects.length));
    }, [searchRects.length]);
    const goPrev = useCallback(() => {
      setActiveMatchIdx((i) => (searchRects.length === 0 ? 0 : (i - 1 + searchRects.length) % searchRects.length));
    }, [searchRects.length]);

    // ── Drawing setup ─────────────────────────────────────────────────────────

    // Draw the whole drawing on the canvas, synchronously (no blank frame).
    // If an older PNG base is still loading, draw again once it's ready.
    const paint = useCallback(() => {
      function run() {
        const canvas = drawCanvasRef.current;
        const ctx = canvas?.getContext('2d');
        const dims = canvasDimsRef.current;
        if (!canvas || !ctx || !dims) return;
        const drawing = drawingRef.current;
        renderDrawing(ctx, drawing, dims.w, dims.h, () => { if (drawingRef.current === drawing && !isDrawing.current) run(); });
      }
      run();
    }, []);

    const cancelLine = useCallback(() => {
      const ls = lineStateRef.current;
      if (ls.phase !== 'active') return;
      lineStateRef.current = { phase: 'idle' };
      paint();
    }, [paint]);

    useEffect(() => { if (tool !== 'line') cancelLine(); }, [tool, cancelLine]);

    // Deselect any selected image on page navigation
    const imagePageKey = `${document.id}:${document.currentPage}`;
    const [previousImagePageKey, setPreviousImagePageKey] = useState(imagePageKey);
    if (previousImagePageKey !== imagePageKey) {
      setPreviousImagePageKey(imagePageKey);
      setSelectedImageId(null);
      setDragImages(null);
    }
    useLayoutEffect(() => { dragRef.current = { kind: 'none' }; }, [imagePageKey]);

    const handleCanvasDimensions = useCallback((w: number, h: number) => {
      setCanvasDims((prev) => (prev?.w === w && prev?.h === h ? prev : { w, h }));
    }, []);

    useEffect(() => {
      const canvas = drawCanvasRef.current;
      if (!canvas || !canvasDims) return;
      const identity = `${document.id}:${document.url}:${document.currentPage}:${canvasDims.w}:${canvasDims.h}`;
      const changedPage = canvasIdentity.current !== identity;
      // Our own save coming back: the canvas already shows it.
      if (!changedPage && savedData === lastEmittedData.current) return;
      canvasIdentity.current = identity;
      lastEmittedData.current = savedData;
      cancelLine();
      isDrawing.current = false;
      lastPos.current = null;
      strokePointsRef.current = [];
      const { w, h } = canvasDims;
      const dpr = window.devicePixelRatio || 1;
      // Resizing a canvas clears it, so only when the size really changed.
      const width = Math.round(w * dpr), height = Math.round(h * dpr);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width  = width;
        canvas.height = height;
        canvas.style.width  = `${w}px`;
        canvas.style.height = `${h}px`;
      }
      const ctx = canvas.getContext('2d')!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // Undo history belongs to one page and one loaded drawing (as before).
      undoStack.current = [];
      redoStack.current = [];
      drawingRef.current = parseDrawing(savedData);
      paint();
      const remote = remoteCanvasRef.current;
      if (remote) {
        remote.width  = width;
        remote.height = height;
        remote.style.width  = `${w}px`;
        remote.style.height = `${h}px`;
        const rCtx = remote.getContext('2d')!;
        rCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        rCtx.clearRect(0, 0, w, h);
      }
    }, [document.id, document.url, document.currentPage, canvasDims, savedData, cancelLine, paint]);

    const getPos = (e: { clientX: number; clientY: number }) => {
      const canvas = drawCanvasRef.current!;
      const rect = canvas.getBoundingClientRect();
      const w = canvasDimsRef.current?.w ?? rect.width;
      const h = canvasDimsRef.current?.h ?? rect.height;
      return {
        x: (e.clientX - rect.left) * (w / rect.width),
        y: (e.clientY - rect.top) * (h / rect.height),
      };
    };

    // Save a new state of the drawing: show it, then send it.
    const commitDrawing = useCallback((next: VectorDrawing) => {
      const dims = canvasDimsRef.current;
      drawingRef.current = dims ? compactDrawing(next, dims.w, dims.h, window.devicePixelRatio || 1) : next;
      paint();
      emitDrawing(serializeDrawing(drawingRef.current));
    }, [emitDrawing, paint]);

    const pushUndo = () => {
      undoStack.current = [...undoStack.current, drawingRef.current].slice(-MAX_UNDO_HISTORY);
      redoStack.current = [];
    };

    // Finish a stroke from its points (in canvas CSS pixels).
    const commitStroke = (strokeTool: StrokeTool, points: Array<{ x: number; y: number }>) => {
      const dims = canvasDimsRef.current;
      if (!dims || points.length === 0) return;
      const pts = compactPoints(points);
      if (pts.length < 2) return;
      commitDrawing(withStroke(drawingRef.current, { tool: strokeTool, penType, color, size: strokeSize, w: dims.w, h: dims.h, pts }));
    };

    // Preview of a straight line on top of the drawing (line tool, Shift).
    const previewLine = (ctx: CanvasRenderingContext2D, from: { x: number; y: number }, to: { x: number; y: number }, previewTool: Tool) => {
      paint();
      ctx.save();
      applyDrawingStyle(ctx, previewTool, penType, color, strokeSize);
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.stroke();
      ctx.restore();
    };

    const startDraw = (pos: { x: number; y: number }, shiftKey = false) => {
      const canvas = drawCanvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!canvas || !ctx || !canvasDimsRef.current) return;
      if (tool === 'text') return;
      if (tool === 'line') {
        const ls = lineStateRef.current;
        if (ls.phase === 'idle') {
          lineStateRef.current = { phase: 'active', start: pos };
          ctx.save();
          applyDrawingStyle(ctx, 'pen', penType, color, strokeSize);
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, Math.max(ctx.lineWidth / 2, 2), 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        } else {
          lineStateRef.current = { phase: 'idle' };
          pushUndo();
          const end = pos.x !== ls.start.x || pos.y !== ls.start.y ? pos : ls.start;
          commitStroke('line', [ls.start, end]);
        }
        return;
      }
      pushUndo();
      isDrawing.current = true;
      lastPos.current = pos;
      strokePointsRef.current = [pos];
      shiftSnapRef.current = { active: shiftKey, startPos: pos };
      ctx.save();
      applyDrawingStyle(ctx, tool, penType, color, strokeSize);
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    };

    const continueDraw = (pos: { x: number; y: number }) => {
      if (tool === 'line') {
        const ls = lineStateRef.current;
        if (ls.phase !== 'active') return;
        const ctx = drawCanvasRef.current?.getContext('2d');
        if (ctx) previewLine(ctx, ls.start, pos, 'pen');
        return;
      }
      if (!isDrawing.current || !lastPos.current) return;
      const canvas = drawCanvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!canvas || !ctx || !canvasDimsRef.current) return;
      const ss = shiftSnapRef.current;
      if (ss.active) {
        // Shift held: rubber-band a straight line constrained to 0/45/90° from stroke start
        const constrained = constrainToAngle(ss.startPos, pos);
        previewLine(ctx, ss.startPos, constrained, tool);
        strokePointsRef.current = [ss.startPos, constrained];
        lastPos.current = constrained;
        return;
      }
      ctx.save();
      applyDrawingStyle(ctx, tool, penType, color, strokeSize);
      ctx.beginPath();
      ctx.moveTo(lastPos.current.x, lastPos.current.y);
      ctx.lineTo(pos.x, pos.y);
      ctx.stroke();
      ctx.restore();
      lastPos.current = pos;
      strokePointsRef.current.push(pos);
    };

    // Which touch draws: the pencil when there is one; a resting palm is ignored.
    const touchDrawingRef = useRef<TouchDrawing | null>(null);
    const runTouch = (steps: (touches: TouchDrawing) => TouchStep[]) => {
      const touches = (touchDrawingRef.current ??= createTouchDrawing());
      for (const step of steps(touches)) {
        if (step.type === 'stop') stopDraw();
        else if (step.type === 'start') startDraw(getPos(step.touch));
        else continueDraw(getPos(step.touch));
      }
    };

    const stopDraw = () => {
      if (tool === 'line') return;
      if (!isDrawing.current) return;
      isDrawing.current = false;
      lastPos.current = null;
      shiftSnapRef.current = { active: false, startPos: { x: 0, y: 0 } };
      const points = strokePointsRef.current;
      strokePointsRef.current = [];
      if (tool === 'pen' || tool === 'eraser') commitStroke(tool, points);
    };

    const clearCanvas = useCallback(() => {
      cancelLine();
      if (!canvasDimsRef.current) return;
      undoStack.current = [...undoStack.current, drawingRef.current].slice(-MAX_UNDO_HISTORY);
      redoStack.current = [];
      commitDrawing(EMPTY_DRAWING);
    }, [commitDrawing, cancelLine]);

    const undoCanvas = useCallback(() => {
      const stack = undoStack.current;
      if (stack.length === 0) return;
      const prev = stack[stack.length - 1];
      undoStack.current = stack.slice(0, -1);
      cancelLine();
      isDrawing.current = false;
      if (!canvasDimsRef.current) return;
      redoStack.current = [...redoStack.current, drawingRef.current].slice(-MAX_UNDO_HISTORY);
      commitDrawing(prev);
    }, [cancelLine, commitDrawing]);

    const redoCanvas = useCallback(() => {
      const stack = redoStack.current;
      if (stack.length === 0) return;
      const next = stack[stack.length - 1];
      redoStack.current = stack.slice(0, -1);
      cancelLine();
      isDrawing.current = false;
      if (!canvasDimsRef.current) return;
      undoStack.current = [...undoStack.current, drawingRef.current].slice(-MAX_UNDO_HISTORY);
      commitDrawing(next);
    }, [cancelLine, commitDrawing]);

    // Show someone else's drawing (older PNG or strokes) on the remote layer.
    const loadData = useCallback((data: string) => {
      const canvas = remoteCanvasRef.current;
      const dims = canvasDimsRef.current;
      if (!canvas || !dims) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const drawing = parseDrawing(data);
      const draw = () => {
        const dpr = window.devicePixelRatio || 1;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        renderDrawing(ctx, drawing, dims.w, dims.h, draw);
      };
      draw();
    }, []);

    // insertImage: adds image to the page images layer (40% width, centered)
    const insertImage = useCallback((dataUrl: string) => {
      const el = new Image();
      el.onload = () => {
        const aspect = el.naturalWidth / el.naturalHeight;
        let w = 0.40;
        let h = w / aspect;
        if (h > 0.80) { h = 0.80; w = h * aspect; }
        const newImg: PDFPageImage = {
          id: Math.random().toString(36).slice(2),
          src: dataUrl,
          x: (1 - w) / 2,
          y: (1 - h) / 2,
          width: w,
          height: h,
        };
        onSavePageImagesRef.current?.([...pageImagesRef.current, newImg]);
      };
      el.src = dataUrl;
    }, []);

    useImperativeHandle(ref, () => ({ clear: clearCanvas, undo: undoCanvas, redo: redoCanvas, loadData, insertImage }), [clearCanvas, undoCanvas, redoCanvas, loadData, insertImage]);

    // ── Image interaction: global drag/resize ─────────────────────────────────

    // Helper: compute normalized (0-1) position relative to the canvas container
    const getContainerNorm = useCallback((e: MouseEvent): { x: number; y: number } => {
      const el = canvasContainerRef.current;
      if (!el) return { x: 0, y: 0 };
      const rect = el.getBoundingClientRect();
      return {
        x: (e.clientX - rect.left) / rect.width,
        y: (e.clientY - rect.top)  / rect.height,
      };
    }, []);

    useEffect(() => {
      const onMove = (e: MouseEvent) => {
        const ds = dragRef.current;
        if (ds.kind === 'none') return;
        const { x: mx, y: my } = getContainerNorm(e);
        setDragImages((prev) => {
          const imgs = prev ?? pageImagesRef.current;
          return imgs.map((img) => {
            if (img.id !== ds.imageId) return img;
            if (ds.kind === 'drag') {
              const dx = mx - ds.startMX;
              const dy = my - ds.startMY;
              return {
                ...img,
                x: Math.max(0, Math.min(1 - img.width,  ds.startImg.x + dx)),
                y: Math.max(0, Math.min(1 - img.height, ds.startImg.y + dy)),
              };
            }
            // resize
            const dx = mx - ds.startMX;
            const dy = my - ds.startMY;
            const si = ds.startImg;
            const MIN = 0.04;
            let { x, y, width, height } = si;
            switch (ds.corner) {
              case 'br': width  = Math.max(MIN, si.width  + dx); height = Math.max(MIN, si.height + dy); break;
              case 'bl': width  = Math.max(MIN, si.width  - dx); height = Math.max(MIN, si.height + dy); x = si.x + si.width - width; break;
              case 'tr': width  = Math.max(MIN, si.width  + dx); height = Math.max(MIN, si.height - dy); y = si.y + si.height - height; break;
              case 'tl': width  = Math.max(MIN, si.width  - dx); height = Math.max(MIN, si.height - dy); x = si.x + si.width - width; y = si.y + si.height - height; break;
            }
            return { ...img, x, y, width, height };
          });
        });
      };

      const onUp = () => {
        if (dragRef.current.kind === 'none') return;
        dragRef.current = { kind: 'none' };
        setDragImages((current) => {
          if (current) onSavePageImagesRef.current?.(current);
          return null;
        });
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      return () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp); };
    }, [getContainerNorm]);

    // Deselect image when clicking anywhere that is NOT a managed image, corner handle, or toolbar
    useEffect(() => {
      const onDown = (e: MouseEvent) => {
        if (!isInteractingRef.current) return;
        const el = e.target as Element;
        if (
          el.closest('[data-managed-image]') ||
          el.closest('[data-corner-handle]') ||
          el.closest('[data-image-toolbar]')
        ) return;
        setSelectedImageId(null);
      };
      window.addEventListener('mousedown', onDown);
      return () => window.removeEventListener('mousedown', onDown);
    }, []);

    // ── Image interaction handlers ─────────────────────────────────────────────

    // Called when user clicks/drags on an image element directly
    const handleImageMouseDown = useCallback((e: React.MouseEvent, img: PDFPageImage) => {
      if (!isInteractingRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      setSelectedImageId(img.id);
      const el = canvasContainerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const mx = (e.clientX - rect.left) / rect.width;
      const my = (e.clientY - rect.top)  / rect.height;
      dragRef.current = { kind: 'drag', imageId: img.id, startMX: mx, startMY: my, startImg: img };
    }, []);

    // Called when user drags a corner resize handle
    const handleCornerMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
      const corner = e.currentTarget.dataset.corner;
      if (corner !== 'tl' && corner !== 'tr' && corner !== 'bl' && corner !== 'br') return;
      e.preventDefault();
      e.stopPropagation();
      const selId = selectedImageIdRef.current;
      if (!selId) return;
      const img = pageImagesRef.current.find((i) => i.id === selId);
      if (!img) return;
      const el = canvasContainerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const mx = (e.clientX - rect.left) / rect.width;
      const my = (e.clientY - rect.top)  / rect.height;
      dragRef.current = { kind: 'resize', imageId: selId, corner, startMX: mx, startMY: my, startImg: img };
    }, []);

    const handleSizeChange = useCallback((delta: number) => {
      const selId = selectedImageIdRef.current;
      if (!selId) return;
      const imgs = pageImagesRef.current;
      const updated = imgs.map((img) => {
        if (img.id !== selId) return img;
        const aspect = img.width / img.height;
        const newW = Math.max(0.05, Math.min(0.98, img.width + delta));
        const newH = newW / aspect;
        const cx = img.x + img.width  / 2;
        const cy = img.y + img.height / 2;
        return {
          ...img, width: newW, height: newH,
          x: Math.max(0, Math.min(1 - newW, cx - newW / 2)),
          y: Math.max(0, Math.min(1 - newH, cy - newH / 2)),
        };
      });
      onSavePageImagesRef.current?.(updated);
    }, []);

    const handleLockImage = useCallback(() => {
      const selId = selectedImageIdRef.current;
      if (!selId) return;
      const imgs = pageImagesRef.current;
      const img  = imgs.find((i) => i.id === selId);
      const dims = canvasDimsRef.current;
      const canvas = drawCanvasRef.current;
      if (!img || !dims || !canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const el = new Image();
      el.onload = function lock() {
        // An older picture drawing still loading isn't on the canvas yet:
        // merging now would leave it out. Wait for it, then merge.
        const base = drawingRef.current.base;
        if (base && !getBaseImage(base)) { getBaseImage(base, lock); return; }
        // A locked image becomes part of the drawing: merge the drawing and
        // the image into its picture layer once (a rare action).
        undoStack.current = [...undoStack.current, drawingRef.current].slice(-MAX_UNDO_HISTORY);
        redoStack.current = [];
        paint();
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        ctx.drawImage(el, img.x * dims.w, img.y * dims.h, img.width * dims.w, img.height * dims.h);
        ctx.restore();
        const merged = canvas.toDataURL('image/png');
        getBaseImage(merged); // start decoding for later repaints; the canvas already shows it
        drawingRef.current = { v: 1, base: merged, strokes: [] };
        emitDrawing(serializeDrawing(drawingRef.current));
      };
      el.src = img.src;
      setSelectedImageId(null);
      onSavePageImagesRef.current?.(imgs.filter((i) => i.id !== selId));
    }, [emitDrawing, paint]);

    const handleDeleteImage = useCallback(() => {
      const selId = selectedImageIdRef.current;
      if (!selId) return;
      setSelectedImageId(null);
      onSavePageImagesRef.current?.(pageImagesRef.current.filter((i) => i.id !== selId));
    }, []);

    // ── Render ────────────────────────────────────────────────────────────────

    const selectedImage = selectedImageId
      ? displayImages.find((i) => i.id === selectedImageId) ?? null
      : null;

    const overlay = canvasDims ? (
      <div style={{
        position: 'absolute', inset: 0, zIndex: 5,
        display: 'flex', justifyContent: 'center', alignItems: 'flex-start',
        padding: 24, pointerEvents: 'none',
      }}>
        {/* Inner container — sized to the canvas. All absolutely-positioned layers live here.
            Keeps pointerEvents:'none' so the container itself never blocks PDF text selection.
            Only specific children (drawing canvas, images in cursor mode, corner handles, toolbar)
            opt in to receiving pointer events. */}
        <div
          ref={canvasContainerRef}
          style={{
            position: 'relative',
            width: canvasDims.w,
            height: canvasDims.h,
            flexShrink: 0,
            pointerEvents: 'none',
          }}
        >
          {/* Layer 0 — remote peers' drawings */}
          <canvas
            ref={remoteCanvasRef}
            style={{ position: 'absolute', top: 0, left: 0, zIndex: 0, pointerEvents: 'none' }}
          />

          {/* Layer 1 — page image annotations.
              In cursor mode each <img> opts in to pointer events so the user can drag/select.
              In drawing mode they're transparent to events so strokes land on the canvas. */}
          <div style={{
            position: 'absolute', top: 0, left: 0,
            width: canvasDims.w, height: canvasDims.h,
            zIndex: 1, pointerEvents: 'none', overflow: 'hidden',
          }}>
            {displayImages.map((img) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={img.id}
                src={img.src}
                alt=""
                draggable={false}
                data-managed-image=""
                style={{
                  position: 'absolute',
                  left:   img.x      * canvasDims.w,
                  top:    img.y      * canvasDims.h,
                  width:  img.width  * canvasDims.w,
                  height: img.height * canvasDims.h,
                  userSelect: 'none',
                  // Only capture pointer events in cursor mode — otherwise drawing strokes pass through
                  pointerEvents: isInteractingImages ? 'auto' : 'none',
                  cursor: isInteractingImages ? 'grab' : 'default',
                  outline: selectedImageId === img.id ? '2px solid var(--accent)' : '2px solid transparent',
                  outlineOffset: 1,
                }}
                onMouseDown={isInteractingImages ? (e) => handleImageMouseDown(e, img) : undefined}
              />
            ))}
          </div>

          {/* Layer 2 — local drawing canvas.
              pointerEvents:'auto' ONLY when a drawing tool is active — otherwise pointer events
              fall through to the PDF text layer, enabling text selection. */}
          <canvas
            ref={drawCanvasRef}
            style={{
              position: 'absolute', top: 0, left: 0,
              zIndex: 2,
              pointerEvents: canDrawNow ? 'auto' : 'none',
              cursor: canDrawNow ? getDrawingCursor(tool, penType, strokeSize) : 'default',
              touchAction: canDrawNow ? 'none' : 'pan-y',
            }}
            onMouseDown={(e) => { if (!canDrawNow) return; startDraw(getPos(e.nativeEvent), e.shiftKey); }}
            onMouseMove={(e) => { if (!canDrawNow) return; continueDraw(getPos(e.nativeEvent)); }}
            onMouseUp={() => canDrawNow && stopDraw()}
            onMouseLeave={() => canDrawNow && stopDraw()}
            onTouchStart={(e) => { if (!canDrawNow) return; runTouch((touches) => touches.start(e.targetTouches, e.touches)); }}
            onTouchMove={(e) => { if (!canDrawNow) return; runTouch((touches) => touches.move(e.targetTouches, e.touches)); }}
            onTouchEnd={(e) => { if (canDrawNow) runTouch((touches) => touches.end(e.touches)); }}
            onTouchCancel={(e) => { touchDrawingRef.current?.cancel(e.touches); }}
          />

          {/* Corner resize handles for the selected image.
              These live directly in the container (no wrapper overlay div) so they're
              the only elements that block pointer events in cursor mode — no invisible
              full-canvas div that would block PDF text selection. */}
          {isInteractingImages && selectedImage && (['tl', 'tr', 'bl', 'br'] as const).map((corner) => {
            const hx = corner.includes('r') ? selectedImage.x + selectedImage.width  : selectedImage.x;
            const hy = corner.includes('b') ? selectedImage.y + selectedImage.height : selectedImage.y;
            const cursor = corner === 'tl' || corner === 'br' ? 'nwse-resize' : 'nesw-resize';
            return (
              <div
                key={corner}
                data-corner-handle=""
                data-corner={corner}
                style={{
                  position: 'absolute',
                  left: hx * canvasDims.w - 5,
                  top:  hy * canvasDims.h - 5,
                  width: 10, height: 10,
                  zIndex: 4,
                  borderRadius: 2,
                  background: 'var(--accent)',
                  border: '1.5px solid #fff',
                  boxShadow: '0 1px 4px rgba(0,0,0,0.4)',
                  cursor,
                  pointerEvents: 'auto',
                }}
                onMouseDown={handleCornerMouseDown}
              />
            );
          })}

          {/* ImageToolbar — floats above the selected image */}
          {isInteractingImages && selectedImage && (
            <ImageToolbar
              image={selectedImage}
              canvasDims={canvasDims}
              onSizeChange={handleSizeChange}
              onLock={handleLockImage}
              onDelete={handleDeleteImage}
            />
          )}

          {/* Text notes layer */}
          {notes !== undefined && onNotesChange && (
            <TextNotesLayer
              notes={notes}
              onChange={onNotesChange}
              toolActive={interactive && tool === 'text'}
              onActivateTextTool={onActivateTextTool}
              onExitTextTool={onExitTextTool}
            />
          )}
        </div>
      </div>
    ) : null;

    return (
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', minHeight: 0 }}>
        {searchOpen && (
          <PDFSearchBar
            query={searchQuery}
            onQueryChange={(query) => { setSearchQuery(query); setSearchRects([]); setActiveMatchIdx(0); }}
            matchCount={searchRects.length}
            activeIndex={activeMatchIdx}
            onPrev={goPrev}
            onNext={goNext}
            onClose={() => onSearchClose?.()}
          />
        )}
        <PDFViewer
          document={document}
          zoom={zoom}
          onZoomChange={onZoomChange}
          onCanvasDimensions={handleCanvasDimensions}
          onPageReady={handlePageReady}
          searchHighlights={searchOpen ? searchRects : undefined}
          searchActiveIndex={searchOpen ? activeMatchIdx : undefined}
          allowPinchZoom={tool === 'cursor'}
          overlay={overlay}
        />
      </div>
    );
  },
);

export default PDFWithDrawing;
