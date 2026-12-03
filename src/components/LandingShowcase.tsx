'use client';

import { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { FileText, Sparkles, Layers3, Users, Library, Play, X, ArrowRight } from 'lucide-react';
import styles from './LandingShowcase.module.css';

const SHOTS = [
  { id: 'workspace', label: 'Workspace', icon: FileText, title: 'Annotate every page', text: 'Highlight, draw with your pen, add text and voice notes right on the PDF. Everything syncs to your account.' },
  { id: 'ai_summary', label: 'AI', icon: Sparkles, title: 'Ask AI about the page', text: 'Summarize a page, explain a concept, translate a passage or get quizzed, without leaving your document.' },
  { id: 'flash_a', label: 'Flashcards', icon: Layers3, title: 'Turn pages into flashcards', text: 'Generate a deck from any page, save it, and review it with Again, Hard, Good and Easy.' },
  { id: 'room', label: 'Study Rooms', icon: Users, title: 'Study together, live', text: 'Open a room, share your PDF and draw on the same page with friends in real time.' },
  { id: 'library', label: 'Library', icon: Library, title: 'Every course in one place', text: 'All your documents organized, searchable and ready to pick up where you left off.' },
] as const;

const ROTATE_MS = 6000;

export default function LandingShowcase() {
  const [active, setActive] = useState(0);
  const [pinned, setPinned] = useState(false);
  const [tourOpen, setTourOpen] = useState(false);
  const [tourEnded, setTourEnded] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const demoRef = useRef<HTMLVideoElement>(null);
  const tourRef = useRef<HTMLVideoElement>(null);

  // Respect "reduce motion": no autoplaying video and no rotating tabs.
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const apply = () => setReducedMotion(query.matches);
    apply();
    query.addEventListener('change', apply);
    return () => query.removeEventListener('change', apply);
  }, []);

  useEffect(() => {
    const video = demoRef.current;
    if (!video) return;
    if (reducedMotion) { video.pause(); return; }
    // Play only while the demo is on screen, so it costs nothing below the fold.
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) void video.play().catch(() => {});
      else video.pause();
    }, { threshold: 0.25 });
    observer.observe(video);
    return () => observer.disconnect();
  }, [reducedMotion]);

  useEffect(() => {
    if (pinned || reducedMotion) return;
    const timer = setInterval(() => setActive((i) => (i + 1) % SHOTS.length), ROTATE_MS);
    return () => clearInterval(timer);
  }, [pinned, reducedMotion]);

  useEffect(() => {
    if (!tourOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setTourOpen(false); };
    window.addEventListener('keydown', onKey);
    void tourRef.current?.play().catch(() => {});
    return () => window.removeEventListener('keydown', onKey);
  }, [tourOpen]);

  const shot = SHOTS[active];

  return (
    <>
      <section id="demo" className={styles.section} aria-labelledby="demo-title">
        <div className={styles.head}>
          <span className={styles.eyebrow}>See it in action</span>
          <h2 id="demo-title">The whole study session, in one tab</h2>
          <p>Read, annotate, ask AI, make flashcards and study with friends. Here is the real app.</p>
        </div>

        <div className={styles.demoFrame}>
          <video
            ref={demoRef}
            className={styles.demoVideo}
            src="/landing/demo.mp4"
            poster="/landing/demo-poster.jpg"
            muted
            loop
            playsInline
            preload="metadata"
            controls={reducedMotion}
            aria-label="Short demo of StudySync: annotating a PDF, asking AI for a summary, flashcards, a study room and the library"
          />
        </div>

        <button type="button" className={styles.tourButton} onClick={() => { setTourEnded(false); setTourOpen(true); }}>
          <span className={styles.playIcon}><Play size={14} fill="currentColor" /></span>
          Watch the 40-second tour <small>with sound</small>
        </button>

        <div className={styles.showcase}>
          <div className={styles.tabs} role="tablist" aria-label="StudySync features">
            {SHOTS.map((s, i) => {
              const Icon = s.icon;
              return (
                <button
                  key={s.id}
                  type="button"
                  role="tab"
                  id={`shot-tab-${s.id}`}
                  aria-selected={i === active}
                  aria-controls="shot-panel"
                  className={i === active ? styles.tabActive : styles.tab}
                  onClick={() => { setActive(i); setPinned(true); }}
                >
                  <Icon size={15} /> {s.label}
                  {i === active && !pinned && !reducedMotion && <span key={active} className={styles.progress} />}
                </button>
              );
            })}
          </div>

          <div id="shot-panel" role="tabpanel" aria-labelledby={`shot-tab-${shot.id}`} className={styles.panel}>
            <div className={styles.panelText}>
              <h3>{shot.title}</h3>
              <p>{shot.text}</p>
            </div>
            <div className={styles.browser}>
              <div className={styles.browserBar}><i /><i /><i /></div>
              <div className={styles.shotStack}>
                {SHOTS.map((s, i) => (
                  <Image
                    key={s.id}
                    src={`/landing/shots/${s.id}.webp`}
                    alt={`${s.label}: ${s.title}`}
                    width={1600}
                    height={900}
                    sizes="(max-width: 900px) 94vw, 980px"
                    className={i === active ? styles.shotVisible : styles.shot}
                    loading={i === 0 ? 'eager' : 'lazy'}
                    aria-hidden={i !== active}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      {tourOpen && (
        <div className={styles.modal} role="dialog" aria-modal="true" aria-label="StudySync tour video" onClick={() => setTourOpen(false)}>
          <div className={styles.modalBody} onClick={(e) => e.stopPropagation()}>
            <button type="button" className={styles.close} onClick={() => setTourOpen(false)} aria-label="Close video"><X size={18} /></button>
            <video
              ref={tourRef} src="/landing/tour.mp4" poster="/landing/tour-poster.jpg" controls playsInline className={styles.tourVideo}
              onEnded={() => setTourEnded(true)} onPlay={() => setTourEnded(false)}
            />
            {tourEnded && (
              <Link href="/register" className={styles.tourCta}>Get Started Free <ArrowRight size={16} /></Link>
            )}
          </div>
        </div>
      )}
    </>
  );
}
