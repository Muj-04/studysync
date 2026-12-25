/**
 * The privacy policy and the terms of service (src/app/privacy, src/app/terms).
 *
 * The text was written from what the code does. It has NOT been reviewed by a
 * lawyer. While `reviewed` is false, both pages say so at the top.
 *
 * Decided by the owner on 25 December 2026 and written into the pages:
 *   - the service is run by the owner as a person for now, a company later;
 *   - minimum age 13, and under 18 only with a parent's or guardian's permission;
 *   - refunds: a yearly plan within 7 days of paying, monthly plans not.
 * Taken from how the service is set up (change the pages when the setup changes):
 *   - the database and files are in South Korea (Supabase, Seoul region), the
 *     website runs in the United States (Vercel), backups are with GitHub;
 *   - a backup is kept for about 30 days (.github/workflows/db-backup.yml).
 *
 * Still to be decided by the owner, with legal advice, and then added to the
 * pages (they are left out on purpose, not forgotten):
 *   - the legal name and address of the person or company that runs the service;
 *   - which country's law applies and where disputes are heard;
 *   - how long the copy of reported content is kept after a report is closed.
 */
export const LEGAL = {
  /** Set to true only after legal review of both pages. */
  reviewed: false as boolean,
  /** Shown as "Last updated". Change it with every change to the text. */
  updated: '25 December 2026',
};
