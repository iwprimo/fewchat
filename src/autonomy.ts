// Echoes: messages sent from the account. What this Worker sent is marked in the outbox first, so its echo is known
// as ours; anything else (the owner typing in the Instagram app) is recorded in the thread. The AI pause and
// follow-ups that used to live here were removed with the AI (shortcut: the file keeps its old name).

import * as db from "./db";
import type { MetaEvent } from "./meta";

// Call before sending anything from this Worker, so the echo is known as ours even if it lands first.
export async function markOutgoing(d1: D1Database, subscriberId: string, texts: string[], now: number): Promise<void> {
  if (!texts.length) return;
  await d1.batch(texts.map((t) => d1.prepare(`INSERT INTO outbox (subscriber_id, text, created_at) VALUES (?1, ?2, ?3)`).bind(subscriberId, t, now)));
}

export async function clearOutgoing(d1: D1Database, subscriberId: string, now: number): Promise<void> {
  await d1.prepare(`DELETE FROM outbox WHERE subscriber_id = ?1 AND created_at = ?2`).bind(subscriberId, now).run();
}

async function claimOutgoing(d1: D1Database, subscriberId: string, text: string, at: number): Promise<boolean> {
  const r = await d1
    .prepare(
      `DELETE FROM outbox WHERE rowid = (SELECT rowid FROM outbox WHERE subscriber_id = ?1 AND text = ?2 AND created_at > ?3 ORDER BY rowid LIMIT 1)`,
    )
    .bind(subscriberId, text, at - 10 * 60 * 1000)
    .run();
  return Boolean(r.meta.changes);
}

// An echo is a message sent from the account: recorded once, and ours (in the outbox) is only claimed.
export async function handleEcho(d1: D1Database, ev: MetaEvent): Promise<void> {
  if (!(await db.recordEcho(d1, ev.lead_id, ev.text, ev.mid, ev.at))) return;
  await claimOutgoing(d1, ev.lead_id, ev.text, ev.at);
}
