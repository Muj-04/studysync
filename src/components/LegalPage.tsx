import Link from 'next/link';
import type { ReactNode } from 'react';
import { LEGAL } from '@/lib/legal';
import styles from './LegalPage.module.css';

/** The shared frame of the privacy policy and the terms of service. */
export default function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <Link href="/" className={styles.brand}>StudySync</Link>
        <nav aria-label="Legal">
          <Link href="/privacy">Privacy Policy</Link>
          <Link href="/terms">Terms of Service</Link>
        </nav>
      </header>
      <main>
        <h1>{title}</h1>
        <p className={styles.updated}>Last updated: {LEGAL.updated}</p>
        {!LEGAL.reviewed && (
          <p className={styles.draft} role="note">
            Draft. This page is waiting for legal review and can still change.
          </p>
        )}
        {children}
      </main>
    </div>
  );
}
