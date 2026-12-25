import type { Metadata } from 'next';
import Link from 'next/link';
import LegalPage from '@/components/LegalPage';
import { SUPPORT_EMAIL } from '@/lib/contact';

export const metadata: Metadata = {
  title: 'Privacy Policy · StudySync',
  description: 'What StudySync collects, why, who receives it, and how to delete it.',
};

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy Policy">
      <p>
        This page says what StudySync (&quot;we&quot;) collects when you use the service, why, who receives it, and
        how you can see or delete it. Questions: <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
      </p>

      <h2>1. What we collect</h2>
      <h3>Your account</h3>
      <ul>
        <li>Your email address.</li>
        <li>Your password. It is stored only in a protected (hashed) form by our sign-in provider. We cannot read it.</li>
        <li>If you sign in with Google: the name, email address and picture that Google gives us.</li>
        <li>Your username, your handle and your profile picture.</li>
        <li>Your settings, your plan, and a referral code if you use one.</li>
      </ul>
      <h3>Your study material</h3>
      <ul>
        <li>The documents you upload.</li>
        <li>What you add to them: notes, highlights, drawings, extra pages, flashcards, key terms and voice notes.</li>
        <li>The questions you ask the AI assistant and its answers.</li>
      </ul>
      <h3>What you share with other people</h3>
      <ul>
        <li>Community posts, comments and likes, and who you follow.</li>
        <li>Your friends, your friend requests and your direct messages.</li>
        <li>Study rooms: the document you share, what members draw on it, and invitations.</li>
        <li>The users you block and the reports you send.</li>
      </ul>
      <p>
        Voice in a study room is sent live to the other members. The app does not record it.
      </p>
      <h3>Payments</h3>
      <p>
        Payments are handled by Stripe. We receive your plan, its status and a customer number. We never receive
        or store your card number.
      </p>
      <h3>Technical data</h3>
      <ul>
        <li>
          Error reports: when something breaks, the error message, the type of browser and the address of the page
          (without the part after &quot;?&quot;) are sent to our error-monitoring provider. We do not record your screen.
        </li>
        <li>A check at sign-in that tells people from automated programs.</li>
        <li>Server logs kept by our hosting providers, which include IP addresses.</li>
      </ul>
      <h3>On your device</h3>
      <ul>
        <li>Cookies that keep you signed in.</li>
        <li>Browser storage for your settings and for copies of your work, so the app is fast and keeps unsaved changes.</li>
      </ul>
      <p>We do not use advertising cookies or advertising trackers.</p>

      <h2>2. Why we use it</h2>
      <ul>
        <li>To run the service: store your work, keep it the same on your devices, and show it to the people you share it with.</li>
        <li>To answer your questions with the AI assistant.</li>
        <li>To take payments for paid plans.</li>
        <li>To keep the service safe: act on reports, stop abuse and prevent fraud.</li>
        <li>To find and fix errors.</li>
      </ul>
      <p>We do not sell your data. We do not show advertising.</p>

      <h2>3. Who receives it</h2>
      <p>These companies process data for us, each only for its task:</p>
      <ul>
        <li>Supabase: the database, file storage and sign-in.</li>
        <li>Vercel: hosting of the website.</li>
        <li>Stripe: payments.</li>
        <li>Anthropic: the AI assistant. Your question and the text of the document you are asking about are sent to it.</li>
        <li>LiveKit: live voice in study rooms.</li>
        <li>Sentry: error reports.</li>
        <li>Cloudflare: the check at sign-in.</li>
        <li>Google: only if you choose to sign in with Google.</li>
      </ul>
      <p>These companies may process data in other countries than yours.</p>

      <h2>4. What other users can see</h2>
      <ul>
        <li>Your username and profile picture. Other signed-in users can find you by username.</li>
        <li>Your community posts and comments. In Settings, under Privacy, you choose who sees your posts: everyone, friends only, or only you.</li>
        <li>Your direct messages, only by the person you send them to.</li>
        <li>What you share and draw in a study room, only by the members of that room.</li>
      </ul>
      <p>Your documents and notes are private unless you share them in a post or a room.</p>

      <h2>5. How long we keep it</h2>
      <ul>
        <li>We keep your data while you have an account.</li>
        <li>You can delete single items (a document, a note, a post, a comment) at any time.</li>
        <li>You can delete your account in Settings. This deletes your account and your content.</li>
        <li>Deleted data can stay in backups for a limited time.</li>
        <li>
          A report about a post, a comment or a message includes a copy of the reported text. We can keep that copy
          after the original is deleted, to deal with the report.
        </li>
      </ul>

      <h2>6. Your choices and rights</h2>
      <ul>
        <li>You can download a copy of your data in Settings, under Data &amp; Storage.</li>
        <li>You can correct your profile in Settings.</li>
        <li>You can delete your account in Settings.</li>
        <li>You can block another user. See the <Link href="/terms">Terms of Service</Link> for the rules of the community.</li>
      </ul>
      <p>
        Depending on where you live, the law may give you more rights, such as the right to object to a use of your
        data or to complain to a data protection authority. To use any of these rights, write to{' '}
        <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
      </p>

      <h2>7. Changes to this page</h2>
      <p>
        When we change this page we change the date at the top. If a change is important, we tell you in the app or
        by email before it applies.
      </p>
    </LegalPage>
  );
}
