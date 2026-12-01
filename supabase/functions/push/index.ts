// Fonction Supabase « push » : abonnements aux notifications et envoi des rappels.
// Actions (POST JSON) :
//   key         -> renvoie la clé publique VAPID (générée au premier appel, la clé privée reste en base)
//   subscribe   -> enregistre / met à jour un abonnement { subscription, reminders, tz, doneDate }
//   status      -> met à jour { endpoint, reminders?, tz?, doneDate }
//   unsubscribe -> supprime { endpoint }
//   test        -> envoie tout de suite une notification de test { endpoint }
//   tick        -> appelé toutes les 5 min par pg_cron { secret } : envoie les rappels dus
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.4";
import webpush from "npm:web-push@3.6.7";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const getConfig = async (key: string) =>
  (await db.from("app_config").select("value").eq("key", key).maybeSingle()).data?.value as string | undefined;

let vapidReady = false;
async function vapid() {
  let pub = await getConfig("vapid_public");
  let priv = await getConfig("vapid_private");
  if (!pub || !priv) {
    const keys = webpush.generateVAPIDKeys();
    await db.from("app_config").upsert([
      { key: "vapid_public", value: keys.publicKey },
      { key: "vapid_private", value: keys.privateKey },
    ], { onConflict: "key", ignoreDuplicates: true });
    pub = await getConfig("vapid_public");
    priv = await getConfig("vapid_private");
  }
  if (!vapidReady) {
    webpush.setVapidDetails("https://remise-en-forme-liart.vercel.app", pub!, priv!);
    vapidReady = true;
  }
  return pub!;
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const cleanReminders = (r: unknown) =>
  Array.isArray(r) ? [...new Set(r.filter((x) => typeof x === "string" && TIME.test(x)))].slice(0, 8) : undefined;
const cleanTz = (tz: unknown) => {
  if (typeof tz !== "string") return undefined;
  try { new Intl.DateTimeFormat("fr", { timeZone: tz }); return tz; } catch { return undefined; }
};
const cleanDate = (d: unknown) => (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null);

function localNow(tz: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: +parts.hour * 60 + +parts.minute };
}

async function send(subscription: webpush.PushSubscription, payload: Record<string, string>) {
  try {
    await webpush.sendNotification(subscription, JSON.stringify(payload), { TTL: 3600, urgency: "high" });
    return "ok";
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode;
    if (code === 404 || code === 410) {
      await db.from("push_subscriptions").delete().eq("endpoint", subscription.endpoint);
      return "gone";
    }
    console.error("push error", code, String(e));
    return "error";
  }
}

const REMINDER = {
  title: "⚔️ Un défi t'attend !",
  body: "Tes défis du jour sont prêts. Ouvre l'appli pour gagner de l'XP.",
  url: "./?tab=defis",
};

async function tick() {
  const { data: rows, error } = await db.from("push_subscriptions").select("*");
  if (error) throw error;
  let sent = 0;
  for (const row of rows ?? []) {
    const { date, minutes } = localNow(row.tz);
    const lastSent = { ...(row.last_sent ?? {}) } as Record<string, string>;
    let changed = false;
    for (const r of row.reminders as string[]) {
      const [h, m] = r.split(":").map(Number);
      const diff = minutes - (h * 60 + m);
      if (diff < 0 || diff >= 20 || lastSent[r] === date) continue;
      lastSent[r] = date;
      changed = true;
      if (row.done_date === date) continue; // défis du jour déjà faits : pas de rappel
      if ((await send(row.subscription, REMINDER)) === "ok") sent++;
    }
    if (changed) await db.from("push_subscriptions").update({ last_sent: lastSent }).eq("endpoint", row.endpoint);
  }
  return sent;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (req.method === "GET") return json({ publicKey: await vapid() });
    const body = await req.json().catch(() => ({}));
    switch (body.action) {
      case "key":
        return json({ publicKey: await vapid() });

      case "subscribe": {
        const sub = body.subscription;
        if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) {
          return json({ error: "abonnement invalide" }, 400);
        }
        const row: Record<string, unknown> = {
          endpoint: sub.endpoint,
          subscription: { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } },
          done_date: cleanDate(body.doneDate),
          updated_at: new Date().toISOString(),
        };
        const rem = cleanReminders(body.reminders);
        if (rem) row.reminders = rem;
        const tz = cleanTz(body.tz);
        if (tz) row.tz = tz;
        const { error } = await db.from("push_subscriptions").upsert(row, { onConflict: "endpoint" });
        if (error) throw error;
        return json({ ok: true });
      }

      case "status": {
        if (typeof body.endpoint !== "string") return json({ error: "endpoint manquant" }, 400);
        const patch: Record<string, unknown> = { done_date: cleanDate(body.doneDate), updated_at: new Date().toISOString() };
        const rem = cleanReminders(body.reminders);
        if (rem) patch.reminders = rem;
        const tz = cleanTz(body.tz);
        if (tz) patch.tz = tz;
        const { data, error } = await db.from("push_subscriptions").update(patch).eq("endpoint", body.endpoint).select("endpoint");
        if (error) throw error;
        return json({ ok: true, known: (data ?? []).length > 0 });
      }

      case "unsubscribe":
        if (typeof body.endpoint === "string") await db.from("push_subscriptions").delete().eq("endpoint", body.endpoint);
        return json({ ok: true });

      case "test": {
        await vapid();
        const { data: row } = await db.from("push_subscriptions").select("subscription").eq("endpoint", body.endpoint).maybeSingle();
        if (!row) return json({ error: "abonnement inconnu" }, 404);
        const r = await send(row.subscription, {
          title: "🔔 Test réussi !",
          body: "Les rappels arriveront même quand l'appli est fermée.",
          url: "./",
        });
        return json({ result: r });
      }

      case "tick": {
        const secret = await getConfig("cron_secret");
        if (!secret || body.secret !== secret) return json({ error: "interdit" }, 403);
        await vapid();
        return json({ sent: await tick() });
      }

      default:
        return json({ error: "action inconnue" }, 400);
    }
  } catch (e) {
    console.error(e);
    return json({ error: "erreur serveur" }, 500);
  }
});
