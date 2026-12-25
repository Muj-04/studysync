'use client';
import { useConversationHistory } from '@/hooks/useConversationHistory';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Send } from 'lucide-react';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/client';
import { releaseRealtimeChannel } from '@/lib/realtimeLifecycle';
import {
  sendDirectMessage,
  markMessagesRead,
} from '@/lib/supabase/db';
import { activeDmChatRef } from '@/lib/activeDmChat';
import { useLanguage } from '@/contexts/LanguageContext';
import ReportDialog from '@/components/ReportDialog';

/**
 * Reusable inner view of a 1:1 direct-message conversation:
 *   - fetches history on mount
 *   - subscribes to inbound INSERTs via postgres_changes
 *   - marks inbound messages read while open
 *   - renders bubbles + send input
 *
 * Used by BOTH:
 *   - ChatPanel.tsx (slide-in modal triggered from Friends page + NotificationBell)
 *   - ChatTabContent.tsx (workspace right-panel Chat tab embed)
 *
 * The outer chrome (slide-in animation, header with close button, fixed
 * positioning, OR the back-to-list header in the tab embed) is owned by
 * the wrapper, not by this component. This keeps both code paths
 * identical at the data layer.
 */

interface Props {
  friendId:     string;
  myUserId:     string;
  /** Called whenever this conversation flips remote-side unread → read.
      Lets the wrapper clear a per-friend unread badge. */
  onConversationRead?: (friendId: string) => void;
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export default function ChatConversationView({
  friendId, myUserId, onConversationRead,
}: Props) {
  const { messages, setMessages, loading, loadingOlder, hasOlder, loadOlder, error } = useConversationHistory(friendId, onConversationRead);
  const prependScroll = useRef<{ top: number; height: number } | null>(null);
  const [text,     setText]     = useState('');
  const [sending,  setSending]  = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const { t } = useLanguage();
  // The received message being reported (the dialog also offers to block its sender).
  const [reportMessageId, setReportMessageId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const onReadRef = useRef(onConversationRead);
  const conversationGeneration = useRef(0);
  useEffect(() => { onReadRef.current = onConversationRead; }, [onConversationRead]);
  useEffect(() => {
    conversationGeneration.current += 1;
    // A different external conversation owns a fresh composer and pending-send state.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setText('');
    setSending(false);
    setSendError(null);
    return () => { conversationGeneration.current += 1; };
  }, [friendId, myUserId]);

  // Tell useNotifications (via shared module ref) that THIS friend's chat
  // is currently active. Lets it suppress the bell-badge bump for new
  // direct_message notifications from this sender while the view is
  // mounted. Cleared on unmount.
  useEffect(() => {
    activeDmChatRef.current = friendId;
    return () => {
      if (activeDmChatRef.current === friendId) activeDmChatRef.current = null;
    };
  }, [friendId]);

  // Auto-scroll to bottom on new messages.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const previous = prependScroll.current;
    el.scrollTop = previous ? previous.top + el.scrollHeight - previous.height : el.scrollHeight;
    prependScroll.current = null;
  }, [messages]);

  // Realtime: subscribe to INSERTs from this friend to me.
  // Same pattern as useStudyRoom's room_members DELETE subscription. RLS
  // ensures we only receive events for rows we can SELECT — i.e. messages
  // where we're the recipient (or sender).
  useEffect(() => {
    const supabase = createClient();
    // Separate views may show the same friend at once; each owns its subscription.
    const topic = `direct_messages:${myUserId}:${friendId}:${crypto.randomUUID()}`;
    let disposed = false;
    const channel: RealtimeChannel = supabase
      .channel(topic)
      .on(
        'postgres_changes',
        {
          event:  'INSERT',
          schema: 'public',
          table:  'direct_messages',
          // Only inbound from THIS friend. Outbound (my own sends) we
          // append optimistically from sendDirectMessage's return.
          filter: `sender_id=eq.${friendId}`,
        },
        (payload) => {
          if (disposed) return;
          const r = payload.new as {
            id: string; sender_id: string; recipient_id: string;
            content: string; read: boolean; created_at: string;
          };
          if (r.recipient_id !== myUserId) return;
          setMessages((prev) => {
            if (prev.some((m) => m.id === r.id)) return prev;
            return [...prev, {
              id: r.id, senderId: r.sender_id, recipientId: r.recipient_id,
              content: r.content, read: r.read, createdAt: r.created_at,
            }];
          });
          // Mark this fresh message as read since the view is open.
          void markMessagesRead(friendId, [r.id]).then(() => {
            if (!disposed) onReadRef.current?.(friendId);
          }).catch(console.error);
        },
      )
      .subscribe();
    return () => {
      disposed = true;
      void releaseRealtimeChannel(supabase, channel).catch(console.error);
    };
  }, [friendId, myUserId, setMessages]);

  const handleSend = useCallback(async () => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    const generation = conversationGeneration.current;
    setSending(true);
    setSendError(null);
    // Keep the draft until the server confirms the send. A failure must not
    // discard it or overwrite text the user edited while the request ran.
    try {
      const saved = await sendDirectMessage(friendId, trimmed);
      if (generation !== conversationGeneration.current) return;
      if (!saved) {
        setSendError('Message could not be sent. Please try again.');
        return;
      }
      setMessages((prev) => prev.some((m) => m.id === saved.id) ? prev : [...prev, saved]);
      setText((current) => current === text ? '' : current);
    } catch {
      if (generation === conversationGeneration.current) {
        setSendError('Message could not be sent. Please try again.');
      }
    } finally {
      if (generation === conversationGeneration.current) setSending(false);
    }
  }, [text, sending, friendId, setMessages]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  return (
    <div style={{
      flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0,
      background: 'var(--bg-app)',
    }}>
      {/* Messages */}
      <div
        ref={scrollRef}
        style={{
          flex: 1, overflowY: 'auto', padding: '16px 16px 22px',
          display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0,
        }}
      >
        {error && <p role="alert">{error}</p>}
        {sendError && <p role="alert">{sendError}</p>}
        {hasOlder && !loading && <button disabled={loadingOlder} onClick={() => void loadOlder(() => {
          const el = scrollRef.current;
          if (el) prependScroll.current = { top: el.scrollTop, height: el.scrollHeight };
        })}>{loadingOlder ? 'Loading older messages...' : 'Load older messages'}</button>}
        {loading ? (
          <div style={{ textAlign: 'center', padding: '24px 0', color: 'var(--text-3)', fontSize: 13 }}>
            Loading…
          </div>
        ) : messages.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '24px 0', color: 'var(--text-3)', fontSize: 13 }}>
            No messages yet — say hi.
          </div>
        ) : (
          messages.map((m) => {
            const mine = m.senderId === myUserId;
            return (
              <div
                key={m.id}
                style={{
                  alignSelf: mine ? 'flex-end' : 'flex-start',
                  maxWidth: '82%',
                  display: 'flex', flexDirection: 'column',
                  alignItems: mine ? 'flex-end' : 'flex-start',
                  gap: 4,
                }}
              >
                <div style={{
                  padding: '10px 13px',
                  borderRadius: mine ? '16px 16px 5px 16px' : '16px 16px 16px 5px',
                  background: mine ? 'var(--accent)' : 'var(--bg-panel)',
                  color: mine ? '#fff' : 'var(--text-1)',
                  fontSize: 13.5, lineHeight: 1.45,
                  wordBreak: 'break-word', whiteSpace: 'pre-wrap',
                  border: mine ? 'none' : '1px solid var(--border)',
                  boxShadow: mine ? 'none' : '0 1px 3px rgba(15, 23, 42, 0.08)',
                }}>
                  {m.content}
                </div>
                <span style={{ fontSize: 10.5, color: 'var(--text-3)', padding: '0 5px', display: 'flex', alignItems: 'center', gap: 8 }}>
                  {fmtTime(m.createdAt)}
                  {!mine && (
                    <button
                      onClick={() => setReportMessageId(m.id)}
                      style={{
                        background: 'none', border: 'none', padding: 0, cursor: 'pointer',
                        color: 'var(--text-3)', fontSize: 10.5, fontFamily: 'inherit', textDecoration: 'underline',
                      }}
                    >
                      {t('rp_report_message')}
                    </button>
                  )}
                </span>
              </div>
            );
          })
        )}
      </div>

      {/* Input */}
      <div style={{
        padding: '12px 14px 14px', borderTop: '1px solid var(--border-subtle)',
        background: 'var(--bg-panel)', flexShrink: 0,
      }}>
        <div style={{
          display: 'flex', alignItems: 'flex-end', gap: 6,
          width: '100%', padding: '4px 5px 4px 13px',
          background: 'var(--bg-app)', border: '1px solid var(--border)',
          borderRadius: 999,
        }}>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Type a message…"
          rows={1}
          style={{
            flex: 1, resize: 'none', border: 'none', outline: 'none',
            minHeight: 30, maxHeight: 96,
            padding: '7px 0 5px',
            background: 'transparent',
            color: 'var(--text-1)',
            fontSize: 12.5, fontFamily: 'inherit', lineHeight: 1.4,
          }}
        />
        <button
          onClick={handleSend}
          disabled={!text.trim() || sending}
          aria-label="Send"
          style={{
            width: 32, height: 32, borderRadius: '50%',
            background: text.trim() && !sending ? 'var(--accent)' : 'var(--bg-elevated)',
            color: text.trim() && !sending ? '#fff' : 'var(--accent)',
            border: 'none',
            cursor: text.trim() && !sending ? 'pointer' : 'default',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            transition: 'background 0.12s, color 0.12s, transform 0.12s',
            flexShrink: 0,
          }}
        >
          <Send size={14} />
        </button>
        </div>
      </div>
      {reportMessageId && (
        <ReportDialog
          targetType="message"
          targetId={reportMessageId}
          authorId={friendId}
          onClose={() => setReportMessageId(null)}
        />
      )}
    </div>
  );
}
