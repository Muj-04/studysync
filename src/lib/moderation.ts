// Rules shared by the moderation route and the Reports screen
// (src/app/api/moderation/reports/route.ts, src/app/(app)/settings/reports).

export const MODERATION_ACTIONS = ['remove', 'handled', 'dismiss'] as const;
/**
 * remove:  delete the reported post, comment or message, and close every open
 *          report about it.
 * handled: close this report after acting some other way (for example, the
 *          account was dealt with in the Supabase dashboard).
 * dismiss: close this report without action.
 */
export type ModerationAction = typeof MODERATION_ACTIONS[number];
export type ReportTargetType = 'post' | 'comment' | 'message' | 'user';
export type ReportStatus = 'open' | 'reviewed' | 'actioned' | 'dismissed';
export const MODERATION_NOTE_MAX = 1000;
export const MODERATION_PAGE_SIZE = 100;

/** The table a reported item lives in. A reported user has no single row to remove. */
export const REMOVABLE_TARGET_TABLES: Record<Exclude<ReportTargetType, 'user'>, string> = {
  post: 'community_posts',
  comment: 'post_comments',
  message: 'direct_messages',
};

export function isModerationAction(value: unknown): value is ModerationAction {
  return typeof value === 'string' && (MODERATION_ACTIONS as readonly string[]).includes(value);
}

export function canRemoveTarget(targetType: string): targetType is Exclude<ReportTargetType, 'user'> {
  return Object.prototype.hasOwnProperty.call(REMOVABLE_TARGET_TABLES, targetType);
}

/** The status a report gets when a moderator closes it with this action. */
export function statusAfter(action: ModerationAction): ReportStatus {
  return action === 'dismiss' ? 'dismissed' : 'actioned';
}

export type ModerationPerson = { id: string; name: string } | null;

export type ModerationReport = {
  id: string;
  targetType: ReportTargetType;
  /** False when the reported item was deleted after the report was made. */
  targetExists: boolean;
  reason: string;
  details: string;
  /** The reported text as it was when the report was made. */
  snapshot: string;
  status: ReportStatus;
  createdAt: string;
  resolvedAt: string | null;
  resolutionNote: string;
  reporter: ModerationPerson;
  reportedUser: ModerationPerson;
  /** Open reports against the same user, this one included. */
  openAgainstUser: number;
};
