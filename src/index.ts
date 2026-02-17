/**
 * RAIDNET — Groups-only Telegram Bot MVP (Supabase)
 *
 * Includes:
 * ✅ Groups-only middleware (blocks DMs)
 * ✅ Onboarding message when bot is added to a group
 * ✅ Admin-only /raidnew
 * ✅ Anti-spam rate limit: 1 raid per 2 minutes per group
 * ✅ Supabase persistence: communities, users, raids, tasks, submissions
 * ✅ Commands:
 *    /raidnew /tasks /submit /leaderboard /status /share
 * ✅ Monetization hooks:
 *    /upgrade (shows Pro value + link)
 *    /setpro (admin-only: toggles current community to Pro)
 *
 * Run locally:
 *   npx tsx src/index.ts
 *
 * ENV (.env):
 *   BOT_TOKEN=...
 *   SUPABASE_URL=https://xxxx.supabase.co
 *   SUPABASE_ANON_KEY=eyJ...
 *   UPGRADE_URL=https://yourdomain.com/upgrade  (optional)
 */

import "dotenv/config";
import { Telegraf } from "telegraf";
import { createClient } from "@supabase/supabase-js";
import dayjs from "dayjs";

/* =======================
   ENV VARIABLES
======================= */
const BOT_TOKEN = process.env.BOT_TOKEN;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

// Optional: where you’ll send users to pay (Stripe Checkout later)
const UPGRADE_URL = process.env.UPGRADE_URL || "https://yourdomain.com/upgrade";

if (!BOT_TOKEN || !SUPABASE_URL || !SUPABASE_ANON_KEY) {
  throw new Error(
    "Missing env vars. Ensure BOT_TOKEN, SUPABASE_URL, SUPABASE_ANON_KEY exist in .env"
  );
}

/* =======================
   INIT
======================= */
const bot = new Telegraf(BOT_TOKEN);
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

/* =======================
   CONSTANTS (MVP LIMITS)
======================= */
const FREE_ACTIVE_RAID_LIMIT = 3;
const FREE_TASK_LIMIT = 5;
const RAIDNEW_RATE_LIMIT_MS = 2 * 60 * 1000; // 2 minutes

// Simple in-memory rate limit (fine for MVP)
const raidNewLastRunByChat = new Map<number, number>();

/* =======================
   HELPERS
======================= */
function parseDuration(input: string) {
  const s = input.trim().toLowerCase();
  if (s === "2h") return dayjs().add(2, "hour").toISOString();
  if (s === "6h") return dayjs().add(6, "hour").toISOString();
  if (s === "24h") return dayjs().add(24, "hour").toISOString();
  return null;
}

function formatEnd(endISO: string) {
  return dayjs(endISO).format("MMM D, h:mm A");
}

async function isAdmin(ctx: any) {
  const chatId = ctx.chat?.id;
  const userId = ctx.from?.id;
  if (!chatId || !userId) return false;

  const member = await ctx.telegram.getChatMember(chatId, userId);
  return member.status === "administrator" || member.status === "creator";
}

async function getOrCreateCommunity(chatId: number, name?: string | null) {
  const { data: existing, error: exErr } = await supabase
    .from("communities")
    .select("*")
    .eq("telegram_chat_id", chatId)
    .maybeSingle();

  if (exErr) throw exErr;
  if (existing) return existing;

  const { data: created, error } = await supabase
    .from("communities")
    .insert({ telegram_chat_id: chatId, name: name ?? null })
    .select("*")
    .single();

  if (error) throw error;
  return created;
}

async function getOrCreateUser(telegramUserId: number, username?: string | null) {
  const { data: existing, error: exErr } = await supabase
    .from("users")
    .select("*")
    .eq("telegram_user_id", telegramUserId)
    .maybeSingle();

  if (exErr) throw exErr;
  if (existing) return existing;

  const { data: created, error } = await supabase
    .from("users")
    .insert({ telegram_user_id: telegramUserId, username: username ?? null })
    .select("*")
    .single();

  if (error) throw error;
  return created;
}

async function getLatestActiveRaid(communityId: string) {
  const { data, error } = await supabase
    .from("raids")
    .select("*")
    .eq("community_id", communityId)
    .eq("status", "active")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return data;
}

/* =======================
   GROUPS ONLY MIDDLEWARE
======================= */
bot.use(async (ctx, next) => {
  const type = ctx.chat?.type;
  if (type !== "group" && type !== "supergroup") {
    if (ctx.message && "text" in ctx.message) {
      await ctx.reply("RAIDNET runs inside Telegram groups only. Add me to a group.");
    }
    return;
  }
  return next();
});

/* =======================
   ONBOARDING MESSAGE
======================= */
bot.on("new_chat_members", async (ctx) => {
  try {
    const myUsername = ctx.botInfo?.username;

    const added = ctx.message.new_chat_members?.some(
      (m: any) => m.username === myUsername
    );

    if (!added) return;

    // Pre-create community record
    await getOrCreateCommunity(ctx.chat.id, (ctx.chat as any).title ?? null);

    await ctx.reply(
      "🛰 RAIDNET installed.\n\nStart a raid:\n/raidnew Title | Objective | 2h/6h/24h\n\nThen:\n/tasks\n/submit <link>\n/leaderboard\n/status\n/share\n\nUpgrade: /upgrade"
    );
  } catch (e) {
    console.error("ONBOARD ERROR:", e);
  }
});

/* =======================
   COMMANDS
======================= */

// START
bot.start((ctx) => {
  ctx.reply("🛰 RAIDNET online.\nUse /raidnew to start a raid.\nType /upgrade for Pro.");
});

/* -----------------------
   /upgrade
----------------------- */
bot.command("upgrade", async (ctx) => {
  return ctx.reply(
    `💎 RAIDNET Pro unlocks:\n` +
      `• Unlimited raids\n` +
      `• Unlimited tasks\n` +
      `• Squad roles (coming)\n` +
      `• Raid analytics (coming)\n` +
      `• Bounty pools (coming)\n\n` +
      `Upgrade here: ${UPGRADE_URL}`
  );
});

/* -----------------------
   /setpro (ADMIN ONLY)
   Sets current community plan to "pro"
----------------------- */
bot.command("setpro", async (ctx) => {
  try {
    if (!(await isAdmin(ctx))) return ctx.reply("⚠️ Admins only.");

    const chatId = ctx.chat.id;
    const community = await getOrCreateCommunity(chatId, (ctx.chat as any).title ?? null);

    const { error } = await supabase
      .from("communities")
      .update({ plan: "pro" })
      .eq("id", community.id);

    if (error) throw error;

    return ctx.reply("✅ This community is now Pro.");
  } catch (e) {
    console.error("SETPRO ERROR:", e);
    return ctx.reply("❌ Failed to set Pro. Check terminal logs.");
  }
});

/* -----------------------
   /setfree (ADMIN ONLY)
   Optional: revert to free for testing
----------------------- */
bot.command("setfree", async (ctx) => {
  try {
    if (!(await isAdmin(ctx))) return ctx.reply("⚠️ Admins only.");

    const chatId = ctx.chat.id;
    const community = await getOrCreateCommunity(chatId, (ctx.chat as any).title ?? null);

    const { error } = await supabase
      .from("communities")
      .update({ plan: "free" })
      .eq("id", community.id);

    if (error) throw error;

    return ctx.reply("✅ This community is now Free.");
  } catch (e) {
    console.error("SETFREE ERROR:", e);
    return ctx.reply("❌ Failed to set Free. Check terminal logs.");
  }
});

/* -----------------------
   /raidnew (ADMIN ONLY)
----------------------- */
bot.command("raidnew", async (ctx) => {
  try {
    if (!(await isAdmin(ctx))) {
      return ctx.reply("⚠️ Only admins can start raids.");
    }

    const chatId = ctx.chat.id;

    // Rate limit
    const last = raidNewLastRunByChat.get(chatId) ?? 0;
    const now = Date.now();
    if (now - last < RAIDNEW_RATE_LIMIT_MS) {
      return ctx.reply("⏳ Wait 2 minutes before creating another raid.");
    }

    const payload = ctx.message.text.replace("/raidnew", "").trim();

    if (!payload.includes("|")) {
      return ctx.reply(
        "Format:\n/raidnew Title | Objective | 2h/6h/24h\nExample:\n/raidnew Push $RAID | Trend tonight | 6h"
      );
    }

    const [title, objective, duration] = payload.split("|").map((s) => s.trim());
    const end_time = parseDuration(duration);

    if (!title || !objective || !end_time) {
      return ctx.reply("Invalid format. Duration must be 2h, 6h, or 24h.");
    }

    const community = await getOrCreateCommunity(
      chatId,
      (ctx.chat as any).title ?? null
    );

    // Free plan raid limit
    const { count, error: countErr } = await supabase
      .from("raids")
      .select("*", { count: "exact", head: true })
      .eq("community_id", community.id)
      .eq("status", "active");

    if (countErr) throw countErr;

    const plan = (community.plan ?? "free").toLowerCase();
    if (plan === "free" && (count ?? 0) >= FREE_ACTIVE_RAID_LIMIT) {
      return ctx.reply(
        `⚡ Free limit reached (${FREE_ACTIVE_RAID_LIMIT} active raids).\nType /upgrade: ${UPGRADE_URL}`
      );
    }

    // Create raid
    const { data: raid, error } = await supabase
      .from("raids")
      .insert({
        community_id: community.id,
        title,
        objective,
        end_time,
        created_by: ctx.from.id,
      })
      .select("*")
      .single();

    if (error) throw error;

    // Default tasks (5)
    const defaults = [
      "Post a tweet using the raid template",
      "Reply to 3 top accounts in the narrative",
      "Drop a meme in chat",
      "Like + repost the leader tweet",
      "Invite 1 new raider/community",
    ];

    const taskLimit = plan === "free" ? FREE_TASK_LIMIT : defaults.length;

    const { error: taskErr } = await supabase.from("tasks").insert(
      defaults.slice(0, taskLimit).map((d) => ({
        raid_id: raid.id,
        description: d,
        type: "general",
      }))
    );
    if (taskErr) throw taskErr;

    raidNewLastRunByChat.set(chatId, now);

    // Send raid briefing
    const sent = await ctx.reply(
      `🔥 RAID CREATED\n\nTitle: ${raid.title}\nObjective: ${raid.objective}\nEnds: ${formatEnd(
        raid.end_time
      )}\n\nRun /tasks next.`
    );

    // Try to pin it (requires bot admin)
    try {
      await ctx.pinChatMessage(sent.message_id);
    } catch {
      console.log("Pin failed (bot not admin or missing permission).");
    }
  } catch (e) {
    console.error("RAIDNEW ERROR:", e);
    await ctx.reply("❌ Error creating raid. Check terminal logs.");
  }
});

/* -----------------------
   /tasks
----------------------- */
bot.command("tasks", async (ctx) => {
  try {
    const chatId = ctx.chat.id;

    const community = await getOrCreateCommunity(
      chatId,
      (ctx.chat as any).title ?? null
    );

    const raid = await getLatestActiveRaid(community.id);
    if (!raid) return ctx.reply("No active raid. Start one with /raidnew");

    const { data: tasks, error } = await supabase
      .from("tasks")
      .select("*")
      .eq("raid_id", raid.id)
      .order("created_at", { ascending: true });

    if (error) throw error;

    const plan = (community.plan ?? "free").toLowerCase();
    const limit = plan === "free" ? FREE_TASK_LIMIT : (tasks ?? []).length;

    const lines = (tasks ?? [])
      .slice(0, limit)
      .map((t: any, i: number) => `${i + 1}. ${t.description}`);

    return ctx.reply(`📋 TASKS — ${raid.title}\n\n${lines.join("\n")}`);
  } catch (e) {
    console.error("TASKS ERROR:", e);
    return ctx.reply("❌ Error loading tasks. Check terminal logs.");
  }
});

/* -----------------------
   /submit <link>
----------------------- */
bot.command("submit", async (ctx) => {
  try {
    const chatId = ctx.chat.id;
    const proof = ctx.message.text.replace("/submit", "").trim();
    if (!proof) return ctx.reply("Usage: /submit <tweet link>");

    const community = await getOrCreateCommunity(
      chatId,
      (ctx.chat as any).title ?? null
    );

    const raid = await getLatestActiveRaid(community.id);
    if (!raid) return ctx.reply("No active raid.");

    const user = await getOrCreateUser(ctx.from.id, ctx.from.username ?? null);

    const { error } = await supabase.from("submissions").insert({
      raid_id: raid.id,
      user_id: user.id,
      proof_url: proof,
      xp_awarded: 25,
      status: "approved",
    });

    if (error) throw error;

    return ctx.reply("✅ Proof logged. +25 XP");
  } catch (e) {
    console.error("SUBMIT ERROR:", e);
    return ctx.reply("❌ Error submitting proof. Check terminal logs.");
  }
});

/* -----------------------
   /leaderboard
----------------------- */
bot.command("leaderboard", async (ctx) => {
  try {
    const chatId = ctx.chat.id;

    const community = await getOrCreateCommunity(
      chatId,
      (ctx.chat as any).title ?? null
    );

    const raid = await getLatestActiveRaid(community.id);
    if (!raid) return ctx.reply("No active raid.");

    const { data: rows, error } = await supabase
      .from("submissions")
      .select("xp_awarded, users(username)")
      .eq("raid_id", raid.id);

    if (error) throw error;
    if (!rows || rows.length === 0) return ctx.reply("No submissions yet.");

    const scores: Record<string, number> = {};
    for (const r of rows as any[]) {
      const name = r.users?.username ? `@${r.users.username}` : "raider";
      scores[name] = (scores[name] ?? 0) + (r.xp_awarded ?? 0);
    }

    const sorted = Object.entries(scores)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10);

    const lines = sorted.map((x, i) => `${i + 1}. ${x[0]} — ${x[1]} XP`);
    return ctx.reply(`🏅 LEADERBOARD — ${raid.title}\n\n${lines.join("\n")}`);
  } catch (e) {
    console.error("LEADERBOARD ERROR:", e);
    return ctx.reply("❌ Error building leaderboard. Check terminal logs.");
  }
});

/* -----------------------
   /status
----------------------- */
bot.command("status", async (ctx) => {
  try {
    const chatId = ctx.chat.id;

    const community = await getOrCreateCommunity(
      chatId,
      (ctx.chat as any).title ?? null
    );

    const raid = await getLatestActiveRaid(community.id);
    if (!raid) return ctx.reply("No active raid.");

    const minsLeft = Math.max(0, dayjs(raid.end_time).diff(dayjs(), "minute"));

    const { count, error } = await supabase
      .from("submissions")
      .select("*", { count: "exact", head: true })
      .eq("raid_id", raid.id);

    if (error) throw error;

    return ctx.reply(
      `⏳ STATUS — ${raid.title}\nTime left: ${minsLeft} min\nProof submissions: ${count ?? 0}`
    );
  } catch (e) {
    console.error("STATUS ERROR:", e);
    return ctx.reply("❌ Error getting status. Check terminal logs.");
  }
});

/* -----------------------
   /share
----------------------- */
bot.command("share", async (ctx) => {
  const botUser = ctx.botInfo?.username ?? "raidnet_mvp_bot";
  return ctx.reply(
    `🛰 RAIDNET — Raid OS for Memecoin Communities\n\nAdd @${botUser} to your group.\nStart with:\n/raidnew Title | Objective | 2h/6h/24h\n\nThen:\n/tasks • /submit <link> • /leaderboard • /status\n\nUpgrade: /upgrade`
  );
});

/* =======================
   LAUNCH
======================= */
bot.launch();
console.log("🛰 RAIDNET bot running (groups-only).");

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
