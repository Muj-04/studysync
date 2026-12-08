import { AI_TEXT_LIMITS, AI_CHAT_MESSAGE_LIMIT, AI_LANGUAGE_LIMIT, AI_REQUEST_MAX_BYTES } from '@/lib/aiInputLimits';
import { apiErrorResponse, bearerToken, readJsonObject } from '@/lib/api/request';
import { reserveAiRequest, refundAiRequest, completeAiRequest } from '@/lib/aiQuota';
import Anthropic from '@anthropic-ai/sdk';
import { createClient } from '@supabase/supabase-js';
import { NextRequest, NextResponse } from 'next/server';
import { PLAN_LIMITS, PLAN_LABELS, nextUpgradePlan, type Plan } from '@/lib/planLimits';
import { AI_UPGRADE_REQUIRED, planHasAI } from '@/lib/aiAccess';
import { STUDY_SYSTEM_PROMPT } from '@/lib/aiPrompts';
import { answerText, describeEmptyAnswer, AI_EMPTY_ANSWER, AI_EMPTY_ANSWER_ERROR } from '@/lib/aiResponse';
import type { AiReservation } from '@/lib/aiQuota';
import { clientIp, rateLimitAllowed } from '@/lib/server/rateLimit';

export const runtime = 'nodejs';
export const maxDuration = 120;

// Rate limits shared across server instances (public.hit_rate_limit):
// 30 requests a minute per IP before auth, 20 a minute per account after.
const IP_LIMIT_PER_MIN = 30;
const USER_LIMIT_PER_MIN = 20;

function getAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
}

// ── Handler ───────────────────────────────────────────────────────────────────

export async function POST(req: NextRequest) {
  try { return await handlePost(req); } catch (error) { return apiErrorResponse(error); }
}

async function handlePost(req: NextRequest) {
  if (!process.env.ANTHROPIC_API_KEY) {
    return NextResponse.json({ error: 'ANTHROPIC_API_KEY is not configured on this server' }, { status: 503 });
  }


  // Auth — require Bearer token to enforce per-user monthly limit
  const bearer = bearerToken(req);
  if (!bearer) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  }

  const admin = getAdmin();
  const tooMany = () => NextResponse.json(
    { error: 'Rate limit exceeded. Please wait a minute and try again.' },
    { status: 429, headers: { 'Retry-After': '60' } },
  );
  if (!await rateLimitAllowed(admin, `ai:ip:${clientIp(req.headers)}`, IP_LIMIT_PER_MIN, 60)) return tooMany();

  const { data: { user }, error: authErr } = await admin.auth.getUser(bearer);
  if (authErr || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!await rateLimitAllowed(admin, `ai:user:${user.id}`, USER_LIMIT_PER_MIN, 60)) return tooMany();

  // Per-plan daily and monthly AI limits are enforced by the database (reserve_ai_request_v3).
  const month = new Date().toISOString().slice(0, 7); // "YYYY-MM"
  const { data: profile, error: profileError } = await admin
    .from('profiles')
    .select('plan, is_vip')
    .eq('id', user.id)
    .maybeSingle();

  if (profileError) throw profileError;

  const plan: Plan = profile?.plan === 'pro' || profile?.plan === 'premium' ? profile.plan : 'free';

  // AI is a paid feature. Answer before reading the body or reserving quota so
  // the client can show the upgrade card (the database cap is 0 as well).
  if (!planHasAI(plan, profile?.is_vip === true)) {
    return NextResponse.json(
      { error: 'AI is available on Premium and Pro. Upgrade to use AI.', code: AI_UPGRADE_REQUIRED },
      { status: 403 },
    );
  }

  let reservation: string | null = null;

  // Process the AI request
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: 60_000, maxRetries: 0 });
  try {
    const { action, text, language, message: chatMessage } = await readJsonObject(req, AI_REQUEST_MAX_BYTES);

    if (action !== 'chat' && (!text || typeof text !== 'string')) {
      return NextResponse.json({ error: 'Missing text' }, { status: 400 });
    }

    const sourceText = typeof text === 'string' ? text : '';
    let prompt: string;

    if (action === 'chat') {
      if (!chatMessage || typeof chatMessage !== 'string') {
        return NextResponse.json({ error: 'Missing message' }, { status: 400 });
      }
      const pageContext = typeof text === 'string' && text.trim()
        ? `Current page content:\n${text.slice(0, AI_TEXT_LIMITS.chat)}\n\n`
        : 'No document is open.\n\n';
      prompt =
        'The user is studying with a PDF tool. Help them learn: answer questions about the document ' +
        'or any subject they are studying, and use the document content below as context when relevant.\n\n' +
        pageContext +
        `User: ${chatMessage.slice(0, AI_CHAT_MESSAGE_LIMIT)}\n\n` +
        'Guidelines:\n' +
        '- For summary requests: use bullet points starting with •\n' +
        '- For flashcard requests: format as Q: [question] / A: [answer], one per line\n' +
        '- For quiz requests: ask a question from the content\n' +
        '- Be friendly, clear, and concise';
    } else if (action === 'flashcards') {
      prompt =
        'Generate 5 to 10 flashcard question-answer pairs from the text below. ' +
        'Return ONLY a JSON array with objects containing "question" and "answer" string fields. ' +
        'No markdown fences, no extra text, just the raw JSON array.\n\n' +
        sourceText.slice(0, AI_TEXT_LIMITS.flashcards);

    } else if (action === 'summary') {
      prompt =
        'Summarize the following text in 3–5 concise bullet points. ' +
        'Return ONLY the bullet points, one per line, each starting with "• ". No headers or extra text.\n\n' +
        sourceText.slice(0, AI_TEXT_LIMITS.summary);
    } else if (action === 'translate') {
      if (typeof language !== 'string' || !language.trim() || language.length > AI_LANGUAGE_LIMIT) {
        return NextResponse.json({ error: 'Missing language' }, { status: 400 });
      }
      prompt =
        `Translate the following text to ${language}. ` +
        'Return ONLY the translation, no explanations or notes.\n\n' +
        sourceText.slice(0, AI_TEXT_LIMITS.translate);
    } else if (action === 'explain') {
      prompt =
        'Explain this concept in simple terms with 2-3 practical examples. Be concise and clear.\n' +
        'Return your response in exactly this format (keep the section headers exactly as shown):\n' +
        'EXPLANATION\n' +
        '[a simple 1-3 sentence explanation]\n' +
        'EXAMPLES\n' +
        '[example 1]\n' +
        '[example 2]\n' +
        '[example 3]\n\n' +
        'Concept to explain:\n' +
        sourceText.slice(0, AI_TEXT_LIMITS.explain);
    } else {
      return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
    }

    const quota = await reserveAiRequest(admin, user.id, month);
    reservation = quota.reservation;
    if (!reservation) {
      // Free accounts that used their requests get the upgrade card.
      const body = plan === 'free'
        ? { error: `You've used your ${PLAN_LIMITS.free.aiRequestsPerMonth} free AI requests this month. Upgrade to Premium for ${PLAN_LIMITS.premium.aiRequestsPerMonth} a month.`, code: AI_UPGRADE_REQUIRED }
        : { error: aiLimitMessage(plan, quota) };
      return NextResponse.json(body, { status: 429 });
    }

    const message = await client.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 1024,
      system: STUDY_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: prompt }],
    });

    const result = answerText(message);
    if (!result) {
      // Nothing usable came back: give the request back and say so, instead
      // of charging for an empty reply.
      console.error(`[ai] empty answer for ${action}: ${describeEmptyAnswer(message)}`);
      await refundAiRequest(admin, reservation);
      reservation = null;
      return NextResponse.json({ error: AI_EMPTY_ANSWER_ERROR, code: AI_EMPTY_ANSWER }, { status: 502 });
    }

    // Commit quota before returning a successful response.
    await completeAiRequest(admin, reservation);

    return NextResponse.json({ result });
  } catch (err) {
    if (reservation) await refundAiRequest(admin, reservation).catch(console.error);
    return apiErrorResponse(err);
  }
}

function aiLimitMessage(plan: Plan, quota: AiReservation): string {
  const next = nextUpgradePlan(plan);
  if (quota.limit === 'daily') {
    const hint = next ? ` Upgrade to ${PLAN_LABELS[next]} for ${PLAN_LIMITS[next].aiRequestsPerDay} requests/day.` : '';
    return `Daily AI limit reached (${quota.dailyLimit}/${quota.dailyLimit} today on the ${PLAN_LABELS[plan]} plan). It resets at midnight UTC.${hint}`;
  }
  const hint = next ? ` Upgrade to ${PLAN_LABELS[next]} for ${PLAN_LIMITS[next].aiRequestsPerMonth} requests/month.` : '';
  return `Monthly AI limit reached (${quota.monthlyLimit}/${quota.monthlyLimit} on the ${PLAN_LABELS[plan]} plan).${hint}`;
}
