/**
 * Rate limits shared by every server instance (public.hit_rate_limit).
 * If the database function is unreachable (or not migrated yet), the check
 * falls back to a per-instance memory counter rather than blocking users.
 */

interface RpcClient {
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message?: string } | null }>;
}

const memory = new Map<string, { count: number; windowStart: number }>();

function memoryAllowed(key: string, limit: number, windowSeconds: number): boolean {
  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  if (memory.size > 1000) {
    for (const [k, b] of memory) if (now - b.windowStart > windowMs) memory.delete(k);
  }
  const bucket = memory.get(key);
  if (!bucket || now - bucket.windowStart > windowMs) { memory.set(key, { count: 1, windowStart: now }); return true; }
  bucket.count += 1;
  return bucket.count <= limit;
}

export async function rateLimitAllowed(client: RpcClient, key: string, limit: number, windowSeconds: number): Promise<boolean> {
  try {
    const { data, error } = await client.rpc('hit_rate_limit', { p_key: key, p_limit: limit, p_window_seconds: windowSeconds });
    if (!error && typeof data === 'boolean') return data;
    if (error) console.warn('[rate-limit] database check failed, using memory:', error.message);
  } catch (e) {
    console.warn('[rate-limit] database check failed, using memory:', (e as Error).message);
  }
  return memoryAllowed(key, limit, windowSeconds);
}

/** Client IP as Vercel reports it (first x-forwarded-for entry). */
export function clientIp(headers: Headers): string {
  return headers.get('x-forwarded-for')?.split(',')[0].trim() || headers.get('x-real-ip') || 'unknown';
}
