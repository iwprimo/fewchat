import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";

import { windowLeft } from "../src/dashboard";
import * as db from "../src/db";
import worker from "../src/index";
import { BASE_URL } from "../src/links";
import { getConfig } from "../src/settings";
import type { Env } from "../src/setter";

const MIN = 60_000;
const HOUR = 60 * MIN;
const LINK = "https://example.com/captura";

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

function makeEnv(over: Partial<Env> = {}): Env {
  return {
    DB: makeD1(),
    ADMIN_PASSWORD: "pw",
    REVIEW_PASSWORD: "rv",
    LINK: LINK,
    META_IG_APP_ID: "100000000000001",
    META_APP_SECRET: "appsecret",
    META_VERIFY_TOKEN: "vt",
    ...over,
  };
}

const as = (pw: string, path: string, init: RequestInit = {}) =>
  new Request(`https://x${path}`, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Basic ${btoa(`owner:${pw}`)}` } });
const post = (pw: string, path: string, form: Record<string, string> = {}) => as(pw, path, { method: "POST", body: new URLSearchParams(form) });
// The number on a dashboard stat tile.
const stat = (html: string, label: string) => Number(html.match(new RegExp(`<div class="lbl">${label}</div>.*?<b>(\\d+)</b>`, "s"))?.[1]);
const lead = (id: string, username: string, text: string) => ({ subscriber_id: id, username, first_name: null, text });

const sent: { subscriber_id: number; texts: string[] }[] = [];

beforeEach(() => {
  sent.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith("/me/messages")) return Response.json({});
      const b = JSON.parse(String(init?.body));
      sent.push({ subscriber_id: Number(b.recipient.id), texts: [b.message.text] });
      return Response.json({ recipient_id: b.recipient.id, message_id: `out-${sent.length}` });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

// Sends go through the Instagram Send API, which needs a connected account.
const connect = (env: Env) => db.setSetting(env.DB, "ig_token", "tok");

// Two threads: a real lead (1) and a SETTERTEST thread (2), both just now.
async function seed(env: Env, now = Date.now()) {
  await connect(env);
  await db.recordInbound(env.DB, lead("1", "realguy", "hey how do i start"), now - 5 * MIN);
  await db.recordInbound(env.DB, lead("2", "reviewer", "SETTERTEST hi"), now - 4 * MIN);
}

describe("settings", () => {

  it("round-trips through the page and overrides the wrangler vars", async () => {
    const env = makeEnv();
    expect(await getConfig(env)).toEqual({ link: LINK, track_links: false });

    const res = await worker.fetch(post("pw", "/admin/settings", { link: "https://example.com/outra", track_links: "true" }), env, ctx);
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("https://x/admin/settings?saved=1");
    expect(await getConfig(env)).toEqual({ link: "https://example.com/outra", track_links: true });
    const html = await (await worker.fetch(as("pw", "/admin/settings?saved=1"), env, ctx)).text();
    expect(html).toContain('value="https://example.com/outra"');

    // A bad link keeps the old value; an unchecked box turns tracking off.
    await worker.fetch(post("pw", "/admin/settings", { link: "javascript:alert(1)" }), env, ctx);
    expect(await getConfig(env)).toEqual({ link: "https://example.com/outra", track_links: false });
  });

  it("is admin only", async () => {
    const env = makeEnv();
    expect((await worker.fetch(as("rv", "/admin/settings"), env, ctx)).status).toBe(403);
    expect((await worker.fetch(post("rv", "/admin/settings", { link: "https://evil.example" }), env, ctx)).status).toBe(403);
    expect((await getConfig(env)).link).toBe(LINK);
    expect(await (await worker.fetch(as("rv", "/admin/inbox"), env, ctx)).text()).not.toContain('href="/admin/settings"');
    expect(await (await worker.fetch(as("pw", "/admin/inbox"), env, ctx)).text()).toContain('href="/admin/settings"');
  });

});

describe("link tracking", () => {
  const reply = (env: Env, text: string) => worker.fetch(post("pw", "/admin/inbox/1/reply", { bubbles: text }), env, ctx);

  it("is off by default: the raw link goes out", async () => {
    const env = makeEnv();
    await connect(env);
    await db.recordInbound(env.DB, lead("1", "realguy", "send it"), Date.now());
    await reply(env, "here u go {{LINK}}");
    expect(sent).toEqual([{ subscriber_id: 1, texts: [`here u go ${LINK}`] }]);
  });

  it("routes the link through /l/<code>, logs real clicks and redirects", async () => {
    const env = makeEnv();
    await connect(env);
    await db.setSetting(env.DB, "track_links", "true");
    const now = Date.now();
    await db.recordInbound(env.DB, lead("1", "realguy", "send it"), now);
    await reply(env, "{{LINK}}");
    const url = sent[0].texts[0];
    expect(url).toMatch(new RegExp(`^${BASE_URL}/l/[A-Za-z0-9]{8}$`));

    // Same lead, same link: same code.
    await db.recordInbound(env.DB, lead("1", "realguy", "again pls"), now + MIN);
    await reply(env, "{{LINK}}");
    expect(sent[1].texts[0]).toBe(url);

    const path = new URL(url).pathname;
    const crawl = await worker.fetch(new Request(`https://x${path}`, { headers: { "User-Agent": "facebookexternalhit/1.1" } }), env, ctx);
    expect(crawl.status).toBe(302);
    const click = await worker.fetch(new Request(`https://x${path}`, { headers: { "User-Agent": "Mozilla/5.0 Instagram 300.0" } }), env, ctx);
    expect(click.status).toBe(302);
    expect(click.headers.get("Location")).toBe(LINK);
    const { results } = await env.DB.prepare(`SELECT * FROM clicks`).all<{ subscriber_id: string }>();
    expect(results.map((r) => r.subscriber_id)).toEqual(["1"]); // the crawler wasn't counted

    const unknown = await worker.fetch(new Request("https://x/l/nope1234"), env, ctx);
    expect(unknown.headers.get("Location")).toBe(LINK);
  });
});

describe("inbox", () => {

  it("a group chat shows who wrote what, lists its members, and can't be answered from here", async () => {
    const env = makeEnv();
    const t = Date.now() - 10 * MIN;
    await db.recordInbound(env.DB, lead("22", "marlon", "our own dm"), t - HOUR);
    const g = "g:340282366841710301281153808080165647092";
    await env.DB.prepare(`INSERT INTO leads (subscriber_id, members, created_at) VALUES (?1, ?2, ?3)`)
      .bind(g, JSON.stringify([{ id: "11", username: "ellis" }, { id: "22", username: "marlon" }]), t)
      .run();
    const add = (sender: string | null, text: string, at: number) =>
      env.DB.prepare(`INSERT INTO messages (subscriber_id, role, text, created_at, mid, sender) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`)
        .bind(g, sender ? "lead" : "bot", text, at, `mid-${at}`, sender)
        .run();
    await add("22", "dinner tmrw?", t);
    await add("11", "im in", t + 1000);
    await add("11", "bet", t + 2000);
    await add(null, "I am down", t + 3000);
    await add("22", "see yall there", t + 4000);

    const html = await (await worker.fetch(as("pw", `/admin/inbox/${g}`), env, ctx)).text();
    expect(html.match(/<div class="gs">[^<]*<\/div>/g)).toEqual(['<div class="gs">marlon</div>', '<div class="gs">ellis</div>', '<div class="gs">marlon</div>']);
    expect(html).toContain("Group · 3 people");
    expect(html).toContain(`href="/admin/inbox/22"`); // a member with their own thread links to it
    expect(html).toContain(`href="https://instagram.com/ellis"`);
    expect(html).toContain("Instagram's API can't send to groups");
    expect(html).not.toContain(`/admin/inbox/${g}/reply`);
    expect(html).toContain("<b>ellis, marlon</b>"); // the list row
    expect(html).toContain("marlon: see yall there");

    expect(stat(await (await worker.fetch(as("pw", "/admin/dashboard"), env, ctx)).text(), "People who messaged")).toBe(1); // nor a contact on Home
  });

  it("reviewer sees and touches only test threads", async () => {
    const env = makeEnv();
    await seed(env);
    const admin = await (await worker.fetch(as("pw", "/admin/inbox"), env, ctx)).text();
    expect(admin).toContain("@realguy");
    expect(admin).toContain("@reviewer");
    const review = await (await worker.fetch(as("rv", "/admin/inbox"), env, ctx)).text();
    expect(review).not.toContain("@realguy");
    expect(review).toContain("@reviewer");

    expect((await worker.fetch(as("rv", "/admin/inbox/1"), env, ctx)).status).toBe(403);
    expect((await worker.fetch(post("rv", "/admin/inbox/1/reply", { bubbles: "yo" }), env, ctx)).status).toBe(403);
    expect((await worker.fetch(post("rv", "/admin/inbox/1/tag", { tag: "x" }), env, ctx)).status).toBe(403);
    expect(sent).toHaveLength(0);

    expect((await worker.fetch(as("rv", "/admin/inbox/2"), env, ctx)).status).toBe(200);
    expect((await worker.fetch(post("rv", "/admin/inbox/2/reply", { bubbles: "hey reviewer" }), env, ctx)).status).toBe(303);
    expect(sent).toEqual([{ subscriber_id: 2, texts: ["hey reviewer"] }]);
    expect((await worker.fetch(as("pw", "/admin/inbox/999"), env, ctx)).status).toBe(404);
    expect((await worker.fetch(as("nope", "/admin/inbox"), env, ctx)).status).toBe(401);
  });

  it("manual reply sends inside the 24h window", async () => {
    const env = makeEnv();
    await connect(env);
    const now = Date.now();
    await db.recordInbound(env.DB, lead("1", "realguy", "hey"), now - 2 * MIN);
    const thread = await (await worker.fetch(as("pw", "/admin/inbox/1"), env, ctx)).text();
    expect(thread).toMatch(/23h 5\dm left in the reply window/);
    expect(thread).not.toContain("AI");

    const res = await worker.fetch(post("pw", "/admin/inbox/1/reply", { bubbles: "yo whats good\ncheck this {{LINK}}" }), env, ctx);
    expect(res.headers.get("Location")).toBe("https://x/admin/inbox/1");
    expect(sent).toEqual([{ subscriber_id: 1, texts: [`yo whats good\ncheck this ${LINK}`] }]); // one send = one message, like Instagram
    expect((await db.history(env.DB, "1")).map((m) => m.role)).toEqual(["lead", "bot"]);
  });

  it("refuses manual replies outside the 24h window", async () => {
    const env = makeEnv();
    const now = Date.now();
    await db.recordInbound(env.DB, lead("1", "realguy", "hey"), now - 25 * HOUR);
    const thread = await (await worker.fetch(as("pw", "/admin/inbox/1"), env, ctx)).text();
    expect(thread).toContain("Reply window closed");
    expect(thread).toContain("disabled");
    const res = await worker.fetch(post("pw", "/admin/inbox/1/reply", { bubbles: "yo" }), env, ctx);
    expect(res.headers.get("Location")).toContain("msg=Not+sent");
    expect(sent).toHaveLength(0);
    expect((await db.history(env.DB, "1")).map((m) => m.role)).toEqual(["lead"]);
  });

  it("a failed send shows the error and is marked rejected", async () => {
    const env = makeEnv();
    await connect(env);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { message: "24h", code: 3011 } }, { status: 400 })));
    await db.recordInbound(env.DB, lead("1", "realguy", "hey"), Date.now());
    const res = await worker.fetch(post("pw", "/admin/inbox/1/reply", { bubbles: "yo" }), env, ctx);
    expect(decodeURIComponent(res.headers.get("Location") ?? "")).toContain("3011");
    expect((await db.getDraft(env.DB, 1))?.status).toBe("rejected");
    expect((await worker.fetch(as("pw", "/admin"), env, ctx)).headers.get("Location")).toBe("https://x/admin/dashboard"); // no queue page anymore
  });

  it("tags and filters", async () => {
    const env = makeEnv();
    await seed(env);
    await worker.fetch(post("pw", "/admin/inbox/1/tag", { tag: " Hot " }), env, ctx);
    const kept = await worker.fetch(post("pw", "/admin/inbox/1/tag", { tag: "hot", f: "?status=active&evil=1" }), env, ctx);
    expect(kept.headers.get("Location")).toBe("https://x/admin/inbox/1?status=active"); // list filters survive, junk doesn't
    await worker.fetch(post("pw", "/admin/inbox/2/tag", { tag: "buyer" }), env, ctx);

    const list = async (q: string) => (await (await worker.fetch(as("pw", `/admin/inbox?${q}`), env, ctx)).text()).match(/<b>@\w+/g)?.map((m) => m.slice(3)) ?? [];
    expect(await list("tag=hot")).toEqual(["@realguy"]);
    expect(await list("status=active")).toEqual(["@reviewer", "@realguy"]);
    expect(await list("q=%40revi")).toEqual(["@reviewer"]);

    await worker.fetch(post("pw", "/admin/inbox/1/untag", { tag: "hot" }), env, ctx);
    expect(await list("tag=hot")).toEqual([]);
  });
});

describe("dashboard", () => {

  it("scopes stats to test threads for the reviewer and filters by range", async () => {
    const env = makeEnv();
    const now = Date.now();
    await seed(env, now);
    await db.recordInbound(env.DB, lead("3", "oldtimer", "hi"), now - 10 * 24 * HOUR);
    const tiles = async (pw: string, range: string) =>
      stat(await (await worker.fetch(as(pw, `/admin/dashboard?range=${range}`), env, ctx)).text(), "People who messaged");
    expect(await tiles("pw", "7d")).toBe(2);
    expect(await tiles("pw", "30d")).toBe(3);
    expect(await tiles("pw", "all")).toBe(3);
    expect(await tiles("rv", "all")).toBe(1);
  });

  it("windowLeft counts down from the last inbound message", () => {
    expect(windowLeft({ last_inbound_at: 0 }, 1)).toBe(0);
    expect(windowLeft({ last_inbound_at: null }, 1)).toBe(0);
    expect(windowLeft({ last_inbound_at: 1000 }, 1000 + HOUR)).toBe(23 * HOUR);
  });
});

describe("inbox at scale", () => {
  it("keeps each thread's latest message on the lead and pages 50 at a time, newest first", async () => {
    const env = makeEnv();
    const t0 = Date.now() - 3 * 60 * MIN;
    for (let i = 1; i <= 60; i++) await db.recordInbound(env.DB, lead(String(i), `u${i}`, `msg ${i}`), t0 + i * MIN);
    expect((await db.getLead(env.DB, "60"))?.last_at).toBe(t0 + 60 * MIN);
    const first = await (await worker.fetch(as("pw", "/admin/inbox"), env, ctx)).text();
    expect(first).toContain("60 conversations");
    expect(first).toContain("/admin/inbox/60");
    expect(first).not.toContain('href="/admin/inbox/1"');
    expect(first).toContain('href="/admin/inbox?p=1"');
    const second = await (await worker.fetch(as("pw", "/admin/inbox?p=1"), env, ctx)).text();
    expect(second).toContain('href="/admin/inbox/1"');
    expect(second).not.toContain("/admin/inbox/60");
  });

  // The count reads every lead. The Inbox's live refreshes, hover prefetches and clicks swap only the panes, so they
  // send X-Inbox: panes and skip it; a first page that isn't full is its own count.
  it("counts conversations only when the line is shown and a page can't count itself", async () => {
    const env = makeEnv();
    const sql: string[] = [];
    const real = env.DB;
    env.DB = { prepare: (s: string) => (sql.push(s), real.prepare(s)), batch: real.batch } as unknown as D1Database;
    const counted = () => sql.filter((s) => s.startsWith("SELECT COUNT(*) n FROM leads l WHERE")).length;
    const tagged = () => sql.filter((s) => s.startsWith("SELECT DISTINCT t.tag")).length;
    for (let i = 1; i <= 3; i++) await db.recordInbound(env.DB, lead(String(i), `u${i}`, `msg ${i}`), Date.now() - i * MIN);

    const full = await (await worker.fetch(as("pw", "/admin/inbox"), env, ctx)).text();
    expect(full).toContain("3 conversations");
    expect(full.match(/"X-Inbox":"panes"/g)?.length).toBe(3); // live refresh, prefetch / click, hand reply
    expect(counted()).toBe(0);
    expect(tagged()).toBe(1);

    for (const path of ["/admin/inbox", "/admin/inbox/2"]) {
      sql.length = 0;
      const res = await worker.fetch(as("pw", path, { headers: { "X-Inbox": "panes" } }), env, ctx);
      expect(res.headers.get("Vary")).toBe("X-Inbox");
      const html = await res.text();
      expect(html).toContain("/admin/inbox/3"); // the list pane is still there to swap in
      expect(html).not.toContain("conversations</span>");
      expect(counted() + tagged()).toBe(0);
    }

    for (let i = 4; i <= 55; i++) await db.recordInbound(env.DB, lead(String(i), `u${i}`, `msg ${i}`), Date.now() - i * MIN);
    sql.length = 0;
    expect(await (await worker.fetch(as("pw", "/admin/inbox"), env, ctx)).text()).toContain("55 conversations");
    expect(counted()).toBe(1);
  });
});
