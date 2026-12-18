// The Worker's Env, sending the owner's own replies from the Inbox, and the per-minute housekeeping. The AI setter
// that gave this file its name was removed (shortcut: the name stays so the imports don't all move).

import { refreshProfiles } from "./profiles";
import { syncRecent } from "./sync";
import { clearOutgoing, markOutgoing } from "./autonomy";
import { pruneMediaCache, saveReplyTo } from "./attachments";
import * as db from "./db";
import { logError } from "./health";
import { fillTracked } from "./links";
import { ping } from "./live";
import { metaBusy, metaHeld, midKey, otherLoginMid, refreshToken, sendText, unifiedToken } from "./meta";

export interface Env {
  DB: D1Database;
  ADMIN_PASSWORD: string;
  REVIEW_PASSWORD: string; // Meta App Review login: sees and answers SETTERTEST threads only
  LINK: string; // the link automations send as {{LINK}}
  META_IG_APP_ID: string; // Unified login: the Meta app's own id
  META_APP_SECRET: string; // Instagram app secret (API setup with Instagram login); Unified login: the Meta app secret
  META_LOGIN_CONFIG_ID?: string; // set = Unified login (src/meta.ts): the Facebook Login for Business configuration id
  META_UNIFIED_APP_ID?: string; // only on an install moving from Instagram Login: the Unified login app (META_IG_APP_ID stays the Instagram app)
  META_UNIFIED_APP_SECRET?: string; // ...and its secret, which signs its webhooks (META_APP_SECRET stays the Instagram app secret)
  META_VERIFY_TOKEN: string;
  ALERT_TOPIC?: string; // ntfy.sh topic for phone alerts (src/health.ts)
  LIVE?: DurableObjectNamespace; // real-time Inbox: open tabs' WebSockets (src/live.ts)
}

export const pace = { sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

const TOKEN_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;

async function deliver(env: Env, lead: db.Lead, bubbles: string[], replyTo?: string): Promise<string[]> {
  const token = await db.getSetting(env.DB, "ig_token");
  if (!token) throw new Error("instagram not connected: open /auth/start");
  const mids: string[] = [];
  for (const text of bubbles) mids.push(await sendText(token, lead.subscriber_id, text, mids.length ? undefined : replyTo));
  return mids;
}

// Sends a draft (the owner's reply from the Inbox, written as a draft so it shows in the thread). Refuses outside the
// 24h window.
export async function sendDraft(env: Env, draft: db.Draft, now: number, edited?: string[], opts: { replyTo?: string } = {}): Promise<void> {
  // Claim it first: a double-tapped Send can reach the same draft twice.
  const claim = await env.DB.prepare(`UPDATE drafts SET status = 'sending' WHERE id = ?1 AND status IN ('pending', 'failed')`).bind(draft.id).run();
  if (!claim.meta.changes) return;
  const lead = await db.getLead(env.DB, draft.subscriber_id);
  if (!lead?.last_inbound_at || now - lead.last_inbound_at > db.WINDOW_MS) {
    await db.setDraftStatus(env.DB, draft.id, "expired");
    return;
  }
  const bubbles = edited ?? (JSON.parse(draft.bubbles) as string[]);
  if (bubbles.length) {
    const out = await fillTracked(env, draft.subscriber_id, bubbles, now);
    await markOutgoing(env.DB, lead.subscriber_id, out, now);
    let mids: string[];
    try {
      mids = await deliver(env, lead, out, opts.replyTo);
    } catch (e) {
      await db.setDraftStatus(env.DB, draft.id, "failed", String(e));
      return;
    }
    await env.DB.batch(out.map((text, i) => recordSent(env, draft.subscriber_id, text, now, mids[i])));
    // The first bubble went out quoting their message (deliver passes replyTo on it only); the echo may say so too.
    if (opts.replyTo && mids[0] && !otherLoginMid(opts.replyTo, await db.getSetting(env.DB, "ig_token"))) await saveReplyTo(env.DB, mids[0], opts.replyTo);
    await clearOutgoing(env.DB, lead.subscriber_id, now);
  }
  await env.DB.prepare(`UPDATE drafts SET status = 'sent', bubbles = ?2 WHERE id = ?1`)
    .bind(draft.id, JSON.stringify(bubbles))
    .run();
  await ping(env, draft.subscriber_id);
}

// A bubble we sent. The echo webhook can land before this insert: OR IGNORE drops the copy (and the key check drops
// the echo's copy under the other login's id, around a switch).
function recordSent(env: Env, leadId: string, text: string, now: number, mid: string): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT OR IGNORE INTO messages (subscriber_id, role, text, created_at, mid, mkey) SELECT ?1, 'bot', ?2, ?3, ?4, ?5
     WHERE (?5 IS NULL OR NOT EXISTS (SELECT 1 FROM messages WHERE mkey = ?5))`,
  ).bind(leadId, text, now, mid, midKey(mid));
}

// Long-lived Instagram tokens last 60 days; refresh weekly so it never lapses.
async function keepTokenFresh(env: Env, now: number): Promise<void> {
  const token = await db.getSetting(env.DB, "ig_token");
  const at = Number((await db.getSetting(env.DB, "ig_token_at")) ?? 0);
  if (!token || now - at < TOKEN_REFRESH_MS || unifiedToken(token)) return; // a Unified login token can't be refreshed
  await db.setSetting(env.DB, "ig_token", await refreshToken(token));
  await db.setSetting(env.DB, "ig_token_at", String(now));
}

export async function tick(env: Env, now: number): Promise<void> {
  // What can wait does while Meta's rate limit holds or the budget is nearly used (RATE_LIMITED in src/meta.ts).
  if (!metaHeld(now)) await keepTokenFresh(env, now).catch((e) => logError(env.DB, "token refresh", null, e, now));
  if (!metaBusy(now, "lookup")) await refreshProfiles(env, now).catch((e) => logError(env.DB, "profiles", null, e, now));
  if (!metaBusy(now, "read")) await syncRecent(env, now).catch((e) => logError(env.DB, "DM sync", null, e, now)); // DMs the webhook dropped
  await settleStuckSends(env, now);
  await env.DB.prepare(`DELETE FROM outbox WHERE created_at < ?1`).bind(now - db.WINDOW_MS).run();
  await pruneMediaCache(env.DB, now);
}

// A send that died mid-reply leaves its draft 'sending' for good. A send takes seconds, so after STUCK_MS keep what
// went out (its echoes are in the thread); nothing went out = superseded.
const STUCK_MS = 10 * 60 * 1000;

async function settleStuckSends(env: Env, now: number): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT * FROM drafts WHERE status = 'sending' AND created_at < ?1`).bind(now - STUCK_MS).all<db.Draft>();
  for (const draft of results) {
    const lead = await db.getLead(env.DB, draft.subscriber_id);
    const bubbles = JSON.parse(draft.bubbles) as string[];
    const out = lead ? await fillTracked(env, draft.subscriber_id, bubbles, now) : [];
    const { results: ours } = await env.DB.prepare(`SELECT text FROM messages WHERE subscriber_id = ?1 AND role = 'bot' AND id > ?2`)
      .bind(draft.subscriber_id, draft.after_message_id)
      .all<{ text: string }>();
    const went = new Set(ours.map((m) => m.text));
    let n = 0;
    while (n < out.length && went.has(out[n])) n++;
    const said = bubbles.slice(0, n);
    await env.DB.prepare(`UPDATE drafts SET status = ?2, bubbles = ?3 WHERE id = ?1`).bind(draft.id, said.length ? "sent" : "superseded", JSON.stringify(said)).run();
    await ping(env, draft.subscriber_id);
  }
}
