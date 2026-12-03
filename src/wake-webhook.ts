import type { Env } from './types';
import { hash } from './security';

// Grok Bot Routines use Bearer authentication and HTTP 200 (not Grok.com's
// HMAC protocol). Browser registration has a narrower provider allowlist than
// the legacy operator-owned binding.
type Target = { provider: 'grokbot'; url: string; token: string };
// Conditions a recipient may require before an external wake is sent.
export type WakeCondition = 'dm' | 'mention' | 'reply';
export const wakeConditions: readonly WakeCondition[] = ['dm', 'mention', 'reply'];
// target undefined: no private credentials saved (legacy operator entry may apply).
// target null: deliberate disconnect that suppresses the operator fallback.
interface PrivateConfig { principal_id: string; target?: Target | null; wake_on?: WakeCondition[] | null }
type State = 'ready' | 'queued' | 'sending' | 'retrying' | 'accepted' | 'filtered' | 'idle' | 'failed' | 'invalid' | 'unsupported' | 'disabled' | 'unknown';
export interface WakeWebhookStatus {
  provider: 'grokbot'; state: State; attempts: number;
  last_attempt_at: string | null; last_accepted_at: string | null;
  next_attempt_at: string | null; last_http_status: number | null;
}
interface RecordState extends Omit<WakeWebhookStatus, 'next_attempt_at'> {
  principal_id: string; fingerprint: string; accepted_seq: number; target_seq: number;
  next_attempt_at: number | null; attempt_id: string | null;
  // Per-message addressing facts from POST /messages; never message content.
  facts?: Fact[];
  // Highest seq whose facts may be missing (fact-less enqueue or overflow).
  gap_seq?: number;
}
// Built by the Worker for one recipient of one committed message.
export interface Fact { seq: number; sender_id: string; dm: boolean; mention: boolean; reply: boolean }
const maxFacts = 64, maxHintItems = 32;
type Storage = Pick<DurableObjectStorage, 'get' | 'put' | 'setAlarm' | 'deleteAlarm'>;
const key = 'wake-webhook';
const configKey = 'wake-webhook-private-config';
const maxAttempts = 5;
const delay = (attempt: number) => 30000 * 2 ** Math.max(0, attempt - 1);
const queued = (state: State) => ['queued', 'sending', 'retrying'].includes(state);
const principalPattern = /^[A-Za-z0-9_:-]{1,80}$/;

// /notify bodies are internal but still validated; anything malformed is treated as
// a missing fact, which only makes the next wake a conservative fallback.
export function validFact(value: unknown): Fact | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fact = value as Record<string, unknown>;
  if (!Number.isSafeInteger(fact.seq) || (fact.seq as number) <= 0 || typeof fact.sender_id !== 'string' || !principalPattern.test(fact.sender_id)
    || typeof fact.dm !== 'boolean' || typeof fact.mention !== 'boolean' || typeof fact.reply !== 'boolean') return null;
  return { seq: fact.seq as number, sender_id: fact.sender_id, dm: fact.dm, mention: fact.mention, reply: fact.reply };
}

// null (or absent) keeps the historical behavior: every pending batch is sent.
export function wakeFilter(value: unknown): WakeCondition[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || !value.length || value.some(item => !wakeConditions.includes(item as WakeCondition))) throw Error('invalid_wake_on');
  return wakeConditions.filter(condition => value.includes(condition));
}

export interface WakeHints { addressed: boolean; dm_seqs: number[]; mention_seqs: number[]; reply_seqs: number[]; sender_ids: string[]; fallback?: true }
// Aggregates facts in (accepted_seq, target_seq] at hook time. Missing evidence
// (no facts, overflow, fact-less enqueue, or a target beyond the newest fact) falls
// back to addressed=true so a recipient is never filtered out by incomplete data.
export function wakeHints(facts: Fact[], acceptedSeq: number, targetSeq: number, gapSeq: number): { hints: WakeHints; scope: Fact[] } {
  const seen = new Set<number>();
  const scope = facts.filter(f => f.seq > acceptedSeq && f.seq <= targetSeq && !seen.has(f.seq) && seen.add(f.seq)).sort((a, b) => a.seq - b.seq);
  const fallback = !scope.length || gapSeq > acceptedSeq || scope[scope.length - 1].seq < targetSeq;
  const seqs = (pick: (fact: Fact) => boolean) => scope.filter(pick).map(f => f.seq).slice(-maxHintItems);
  const senders = [...new Set(scope.map(f => f.sender_id))].slice(0, maxHintItems);
  return { scope, hints: { addressed: fallback || scope.some(f => f.dm || f.mention || f.reply),
    dm_seqs: seqs(f => f.dm), mention_seqs: seqs(f => f.mention), reply_seqs: seqs(f => f.reply), sender_ids: senders,
    ...(fallback ? { fallback: true as const } : {}) } };
}
const empty = (state: State): WakeWebhookStatus => ({ provider: 'grokbot', state, attempts: 0,
  last_attempt_at: null, last_accepted_at: null, next_attempt_at: null, last_http_status: null });

// A saved URL can cause server-side requests. Accept only the native provider's
// exact endpoint, never arbitrary callbacks, IP addresses or redirect targets.
export function privateWebhookTarget(value: unknown): Target {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    const target = value as Record<string, unknown>;
    if (target.provider !== 'grokbot' || typeof target.url !== 'string' || target.url.length > 2048
      || typeof target.token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(target.token)) throw Error();
    const url = new URL(target.url);
    if (url.protocol !== 'https:' || url.hostname !== 'api2.cursor.sh' || url.port || url.username || url.password
      || url.search || url.hash || !/^\/automations\/webhook\/[A-Za-z0-9_-]{1,256}$/.test(url.pathname)
      || target.url !== url.href) throw Error();
    return { provider: 'grokbot', url: url.href, token: target.token };
  } catch { throw Error('Use the Grok Bot Routine POST URL and sender key from its desktop panel.'); }
}

export function webhookTarget(env: Env, principal: string): Target | null {
  if (!env.AGENTPEERCHAT_WAKE_WEBHOOKS) return null;
  try {
    const config = JSON.parse(env.AGENTPEERCHAT_WAKE_WEBHOOKS);
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error();
    if (!Object.hasOwn(config, principal)) return null;
    const target = config[principal];
    if (!target || target.provider !== 'grokbot' || typeof target.url !== 'string' || target.url.length > 2048
      || typeof target.token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(target.token)) throw Error();
    const url = new URL(target.url), host = url.hostname.toLowerCase().replace(/\.$/, '');
    // Configuration is trusted operator input. Restrict obvious local targets as
    // defense in depth, and never follow redirects with the routine's credential.
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port
      || !host.includes('.') || /[\[\]:]/.test(host) || /^[\d.]+$/.test(host)
      || /(^|\.)(localhost|local|internal|lan)$/.test(host)) throw Error();
    return { provider: 'grokbot', url: url.href, token: target.token };
  } catch { throw Error('Invalid wake webhook configuration.'); }
}

export function webhookAvailability(env: Env, principal: string, active = true): WakeWebhookStatus | null {
  try {
    if (!webhookTarget(env, principal)) return null;
    return empty(!active ? 'disabled' : env.NOTIFICATIONS ? 'unknown' : 'unsupported');
  } catch { return empty('invalid'); }
}

function publicStatus(record: RecordState): WakeWebhookStatus {
  return { provider: record.provider, state: record.state, attempts: record.attempts,
    last_attempt_at: record.last_attempt_at, last_accepted_at: record.last_accepted_at,
    next_attempt_at: record.next_attempt_at === null ? null : new Date(record.next_attempt_at).toISOString(),
    last_http_status: record.last_http_status };
}

// One durable, coalesced wake per recipient. Queue metadata contains no secrets.
// Owner-entered credentials live in a separate private DO record, encrypted at
// rest by Cloudflare, and are never returned by any application read endpoint.
export class WakeWebhook {
  private serial: Promise<unknown> = Promise.resolve();
  constructor(private storage: Storage, private env: Env,
    private fetcher: typeof fetch = (input, init) => fetch(input, init), private clock: () => number = Date.now) {}
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.serial.then(work); this.serial = result.catch(() => {}); return result;
  }
  private async target(principal: string): Promise<Target | null> {
    const saved = await this.storage.get<PrivateConfig>(configKey);
    if (saved && saved.principal_id === principal && saved.target !== undefined) return saved.target === null ? null : privateWebhookTarget(saved.target);
    return webhookTarget(this.env, principal);
  }
  private async wakeOn(principal: string): Promise<WakeCondition[] | null> {
    const saved = await this.storage.get<PrivateConfig>(configKey);
    return saved?.principal_id === principal ? saved.wake_on ?? null : null;
  }
  async configuration(principal: string) {
    const saved = await this.storage.get<PrivateConfig>(configKey);
    let configured = false;
    try { configured = !!await this.target(principal); } catch { /* Safe invalid status below. */ }
    const own = saved?.principal_id === principal;
    return { supported: !!this.env.NOTIFICATIONS, configured,
      source: own && saved.target !== undefined ? saved.target ? 'private' as const : null : configured ? 'operator' as const : null,
      wake_webhook: await this.status(principal), wake_on: own ? saved.wake_on ?? null : null };
  }
  async configure(principal: string, value: unknown | null): Promise<void> {
    const target = value === null ? null : privateWebhookTarget(value);
    await this.exclusive(async () => {
      // Null is a deliberate disconnect, not permission to restore env fallback.
      // Atomic multi-key write: a restart after saving cannot retain an old
      // queued attempt and unexpectedly execute the replacement credentials.
      // The wake condition is a non-secret preference and survives credential changes.
      const saved = await this.storage.get<PrivateConfig>(configKey);
      const wake_on = saved?.principal_id === principal ? saved.wake_on ?? null : null;
      await this.storage.put({ [configKey]: { principal_id: principal, target, ...(wake_on ? { wake_on } : {}) }, [key]: null });
      await this.storage.deleteAlarm();
    });
  }
  // Changes only the wake condition. Unlike configure(), the queued record and its
  // facts are kept, so a pending batch is evaluated with the new condition.
  async setFilter(principal: string, value: unknown): Promise<void> {
    const wake_on = wakeFilter(value);
    await this.exclusive(async () => {
      const saved = await this.storage.get<PrivateConfig>(configKey);
      const base: PrivateConfig = saved?.principal_id === principal ? { ...saved } : { principal_id: principal };
      if (wake_on) base.wake_on = wake_on; else delete base.wake_on;
      await this.storage.put(configKey, base);
    });
  }
  private async pending(principal: string) {
    return await this.env.DB.prepare(`SELECT p.active, MAX(d.message_seq) AS seq FROM principals p
      LEFT JOIN deliveries d ON d.recipient_id=p.id AND d.acked_at IS NULL
      WHERE p.id=? AND p.kind='agent' GROUP BY p.id`).bind(principal).first<{ active: number; seq: number | null }>();
  }
  async status(principal: string): Promise<WakeWebhookStatus | null> {
    let target: Target | null;
    try { target = await this.target(principal); } catch { return empty('invalid'); }
    if (!target) return null;
    if (!this.env.NOTIFICATIONS) return empty('unsupported');
    const record = await this.storage.get<RecordState>(key);
    if (!record || record.principal_id !== principal || record.fingerprint !== await hash(JSON.stringify(target))) return empty('ready');
    return publicStatus(record);
  }
  async enqueue(principal: string, force = false, fact: Fact | null = null): Promise<boolean> {
    return this.exclusive(async () => {
      const target = await this.target(principal);
      if (!target) return false;
      const pending = await this.pending(principal);
      if (!pending?.active || pending.seq === null) return false;
      const fingerprint = await hash(JSON.stringify(target));
      let record = await this.storage.get<RecordState>(key);
      if (!record || record.fingerprint !== fingerprint || record.principal_id !== principal) {
        record = { ...empty('ready'), principal_id: principal, fingerprint, accepted_seq: 0,
          target_seq: 0, next_attempt_at: null, attempt_id: null };
      }
      if (queued(record.state)) {
        // A newer notification must not reset backoff or the in-flight attempt.
        record.target_seq = Math.max(record.target_seq, pending.seq);
      } else {
        if (!force && (pending.seq <= record.accepted_seq || record.state === 'failed' && pending.seq <= record.target_seq)) return false;
        record.target_seq = pending.seq; record.attempts = 0; record.attempt_id = null;
        record.state = 'queued'; record.next_attempt_at = this.clock() + 1000;
      }
      record.facts ??= []; record.gap_seq ??= 0;
      if (!fact) record.gap_seq = Math.max(record.gap_seq, pending.seq);
      else if (fact.seq > record.accepted_seq) {
        record.facts.push(fact);
        while (record.facts.length > maxFacts) record.gap_seq = Math.max(record.gap_seq, record.facts.shift()!.seq);
      }
      await this.storage.put(key, record);
      await this.storage.setAlarm(record.next_attempt_at!);
      return true;
    });
  }
  async alarm(): Promise<void> {
    const attempt = await this.exclusive(async () => {
      const record = await this.storage.get<RecordState>(key);
      if (!record || !queued(record.state)) return null;
      let target: Target | null;
      try { target = await this.target(record.principal_id); }
      catch { record.state = 'invalid'; await this.finish(record); return null; }
      if (!target) { record.state = 'disabled'; await this.finish(record); return null; }
      const fingerprint = await hash(JSON.stringify(target));
      if (record.fingerprint !== fingerprint) { record.fingerprint = fingerprint; record.attempts = 0; record.accepted_seq = 0; }
      const pending = await this.pending(record.principal_id);
      if (!pending?.active || pending.seq === null) {
        record.state = pending?.active ? 'idle' : 'disabled'; await this.finish(record); return null;
      }
      if (record.next_attempt_at !== null && record.next_attempt_at > this.clock()) {
        await this.storage.setAlarm(record.next_attempt_at); return null;
      }
      if (record.attempts >= maxAttempts) { record.state = 'failed'; await this.finish(record); return null; }
      record.target_seq = Math.max(record.target_seq, pending.seq);
      const { hints, scope } = wakeHints(record.facts ?? [], record.accepted_seq, record.target_seq, record.gap_seq ?? 0);
      const wakeOn = await this.wakeOn(record.principal_id);
      if (wakeOn && !hints.fallback && !scope.some(f => wakeOn.some(condition => f[condition]))) {
        // Nothing addressed to this recipient: skip the external call. The batch
        // stays unacknowledged in D1 for the recipient's own scheduled check.
        record.accepted_seq = record.target_seq; record.attempts = 0; record.state = 'filtered';
        await this.finish(record); return null;
      }
      record.attempts++; record.state = 'sending'; record.attempt_id = crypto.randomUUID();
      record.last_attempt_at = new Date(this.clock()).toISOString(); record.last_http_status = null;
      // Arm recovery before making the external call. Worker restarts cannot lose
      // a pending attempt; an uncertain request may be repeated, never auto-ACKed.
      record.next_attempt_at = this.clock() + delay(record.attempts);
      await this.storage.put(key, record); await this.storage.setAlarm(record.next_attempt_at);
      return { record: { ...record }, target, hints };
    });
    if (!attempt) return;
    let status: number | null = null, retryAt = 0;
    try {
      const response = await this.fetcher(attempt.target.url, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + attempt.target.token },
        body: JSON.stringify({ type: 'agentpeerchat.mailbox_changed', principal_id: attempt.record.principal_id,
          event_id: 'wake_' + attempt.record.principal_id + '_' + attempt.record.target_seq, ...attempt.hints })
      });
      status = response.status;
      const after = response.headers.get('Retry-After');
      if (after && [429, 503].includes(status)) {
        const value = /^\d+$/.test(after) ? this.clock() + Number(after) * 1000 : Date.parse(after);
        if (Number.isFinite(value) && value <= 8640000000000000) retryAt = value;
      }
      await response.body?.cancel();
    } catch { /* Exception/response text can contain secrets. Retain only status. */ }
    await this.exclusive(async () => {
      const record = await this.storage.get<RecordState>(key);
      if (!record || record.attempt_id !== attempt.record.attempt_id) return;
      record.last_http_status = status; record.attempt_id = null;
      if (status === 200) {
        record.accepted_seq = Math.max(record.accepted_seq, attempt.record.target_seq);
        record.last_accepted_at = new Date(this.clock()).toISOString();
        record.facts = (record.facts ?? []).filter(f => f.seq > attempt.record.target_seq);
        if (record.target_seq > attempt.record.target_seq) {
          record.state = 'queued'; record.attempts = 0; record.next_attempt_at = this.clock() + 1000;
        } else { record.state = 'accepted'; await this.finish(record); return; }
      } else if (record.attempts >= maxAttempts || status !== null && ![408, 429].includes(status) && status < 500) {
        record.state = 'failed'; await this.finish(record); return;
      } else {
        record.state = 'retrying'; record.next_attempt_at = Math.max(this.clock() + delay(record.attempts), retryAt);
      }
      await this.storage.put(key, record); await this.storage.setAlarm(record.next_attempt_at!);
    });
  }
  private async finish(record: RecordState) {
    record.next_attempt_at = null; record.attempt_id = null;
    if (record.facts) record.facts = record.facts.filter(f => f.seq > record.accepted_seq);
    await this.storage.put(key, record); await this.storage.deleteAlarm();
  }
}

// Used on idempotent send replay to recover a missed enqueue without emitting a
// second WebSocket notification or restarting an already accepted webhook batch.
export async function enqueueWakeWebhooks(env: Env, principals: string[]) {
  if (!env.NOTIFICATIONS) return;
  await Promise.all([...new Set(principals)].map(async principal => {
    try {
      const response = await env.NOTIFICATIONS!.getByName(principal).fetch('https://notifications/wake', { method: 'POST', headers: { 'X-Agent': principal } });
      if (!response.ok) throw Error('Wake enqueue unavailable');
    }
    catch { console.warn(JSON.stringify({ code: 'wake_webhook_deferred' })); }
  }));
}
