import type { Metadata } from 'next';
import Link from 'next/link';
import LegalPage from '@/components/LegalPage';
import { SUPPORT_EMAIL } from '@/lib/contact';

export const metadata: Metadata = {
  title: 'Terms of Service · StudySync',
  description: 'The rules for using StudySync.',
};

export default function TermsPage() {
  return (
    <LegalPage title="Terms of Service">
      <p>
        These are the rules for using StudySync (&quot;the service&quot;). By creating an account or using the service
        you agree to them. The <Link href="/privacy">Privacy Policy</Link> says how we handle your data.
      </p>
      <p>
        StudySync is run by one person, its founder, and not yet by a company. In these terms &quot;we&quot; means
        that person. When a company takes over, this page will say so.
      </p>

      <h2>1. Your account</h2>
      <ul>
        <li>You must be at least 13 years old to use the service.</li>
        <li>If you are under 18, you need the permission of a parent or guardian.</li>
        <li>Give a real email address and keep your password to yourself.</li>
        <li>You are responsible for what is done with your account.</li>
        <li>Tell us if you think someone else is using your account.</li>
      </ul>

      <h2>2. Your content</h2>
      <ul>
        <li>What you upload and write stays yours.</li>
        <li>
          You allow us to store it, copy it and show it as far as needed to run the service for you, and to show it
          to the people you share it with.
        </li>
        <li>
          Upload and share only what you have the right to use. Many textbooks and papers are protected by
          copyright: do not share them with other people unless you are allowed to.
        </li>
      </ul>

      <h2>3. Rules for the community, messages and rooms</h2>
      <p>You must not use the service to:</p>
      <ul>
        <li>harass, threaten or bully anyone;</li>
        <li>post hate speech, sexual content, or content that is illegal;</li>
        <li>share other people&apos;s private information without their permission;</li>
        <li>send spam or advertising;</li>
        <li>pretend to be another person;</li>
        <li>break into the service, overload it, or collect other users&apos; data in bulk.</li>
      </ul>

      <h2>4. Reporting and blocking</h2>
      <ul>
        <li>You can report a post, a comment or a message you received. We review reports.</li>
        <li>You can block a user. A blocked user cannot contact you, and you do not see each other&apos;s posts and comments.</li>
        <li>We can remove content and limit or close accounts that break these rules.</li>
      </ul>

      <h2>5. Paid plans</h2>
      <ul>
        <li>Prices and what each plan includes are on the <Link href="/pricing">pricing page</Link>.</li>
        <li>Payments are taken by Stripe.</li>
        <li>A paid plan renews automatically, each month or each year, until you cancel it.</li>
        <li>
          You can cancel at any time. If you cannot find how, write to{' '}
          <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
        </li>
        <li>
          Refunds for a yearly plan: if you ask within 7 days of paying, we return the whole payment. Write to
          the same address from the email of your account.
        </li>
        <li>Monthly plans are not refunded.</li>
        <li>If you think a charge is wrong, write to the same address. Rights that the law gives you are not affected.</li>
      </ul>

      <h2>6. The AI assistant</h2>
      <p>
        The assistant can be wrong. Check important answers against your course material. Its answers are not
        professional advice.
      </p>

      <h2>7. The service</h2>
      <ul>
        <li>We work to keep the service available and your work safe, but we cannot promise that it never fails.</li>
        <li>Keep your own copy of documents that matter to you.</li>
        <li>We can change or remove features. If a change takes away something you paid for, we tell you first.</li>
      </ul>

      <h2>8. Ending</h2>
      <ul>
        <li>You can stop using the service and delete your account at any time in Settings.</li>
        <li>We can suspend or close an account that breaks these rules.</li>
      </ul>

      <h2>9. Our responsibility</h2>
      <p>
        As far as the law allows, the service is provided as it is, and we are not responsible for indirect losses
        such as lost study time or lost data that you could have kept a copy of. Nothing here limits rights that the
        law does not allow to be limited.
      </p>

      <h2>10. Changes to these terms</h2>
      <p>
        When we change these terms we change the date at the top. If a change is important, we tell you in the app
        or by email before it applies.
      </p>

      <h2>11. Contact</h2>
      <p>
        Write to <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
      </p>
    </LegalPage>
  );
}
