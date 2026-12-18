// Settings the owner changes from /admin/settings, stored in the D1 `settings` table. Each falls back to the
// wrangler var of the same meaning, so an empty table behaves exactly like before the page existed.

import type { Env } from "./setter";

export interface Config {
  link: string; // LINK
  track_links: boolean; // {{LINK}} goes out as /l/<code> and clicks are logged
}

export const KEYS = ["link", "track_links"] as const;
type Key = (typeof KEYS)[number];

export async function getConfig(env: Env): Promise<Config> {
  const { results } = await env.DB.prepare(`SELECT key, value FROM settings WHERE key IN (${KEYS.map((_, i) => `?${i + 1}`).join(", ")})`)
    .bind(...KEYS)
    .all<{ key: Key; value: string }>();
  const s = Object.fromEntries(results.map((r) => [r.key, r.value])) as Partial<Record<Key, string>>;
  return {
    link: s.link || env.LINK,
    track_links: s.track_links === "true", // off until the owner turns it on
  };
}

export async function saveConfig(db: D1Database, c: Config): Promise<void> {
  await db.batch(
    KEYS.map((k) =>
      db.prepare(`INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(k, String(c[k])),
    ),
  );
}

// The Env every entry point hands down (cron, webhooks, admin): the stored link layered over the wrangler var, so
// comments.ts and flows.ts keep reading env.LINK and get the owner's value.
export async function withSettings(env: Env): Promise<Env> {
  const c = await getConfig(env);
  return { ...env, LINK: c.link };
}
