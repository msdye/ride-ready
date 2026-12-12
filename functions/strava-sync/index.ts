// strava-sync: pulls the rider's bikes and new rides from Strava, assigns each ride to a bike,
// and looks up rain at the ride's rounded start point to mark it wet or muddy.
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// Strava's API address changes to https://api-v3.strava.com from January 4, 2027.
// Set the STRAVA_API_BASE secret to switch without changing code.
const API = Deno.env.get("STRAVA_API_BASE") ?? "https://www.strava.com/api/v3";
const RIDE_TYPES = new Set(["Ride", "MountainBikeRide", "GravelRide", "EBikeRide", "EMountainBikeRide", "VirtualRide"]);
const MAX_PAGES = 5;          // 5 x 100 rides per sync call keeps well inside Strava's rate limits
const FIRST_SYNC_DAYS = 730;  // how far back the first sync looks (2 years)

const MI = 1609.344, FT = 3.28084;
const round1 = (x: number) => Math.round(x * 10) / 10;  // 0.1 degree, about 7 miles

async function token(admin: SupabaseClient, acct: any): Promise<string> {
  if (new Date(acct.expires_at).getTime() - Date.now() > 5 * 60 * 1000) return acct.access_token;
  const res = await fetch("https://www.strava.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: Deno.env.get("STRAVA_CLIENT_ID"),
      client_secret: Deno.env.get("STRAVA_CLIENT_SECRET"),
      grant_type: "refresh_token",
      refresh_token: acct.refresh_token,
    }),
  });
  if (!res.ok) throw new Error("Strava sign-in expired. Connect Strava again.");
  const t = await res.json();
  await admin.from("strava_accounts").update({
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expires_at: new Date(t.expires_at * 1000).toISOString(),
  }).eq("user_id", acct.user_id);
  return t.access_token;
}

async function strava(path: string, tok: string) {
  const res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${tok}` } });
  if (res.status === 429) throw new Error("Strava's rate limit was reached. Try again in 15 minutes.");
  if (!res.ok) { const body = (await res.text()).slice(0, 300); console.error("Strava error", res.status, path.split("?")[0], body); throw new Error(`Strava answered ${res.status} for ${path.split("?")[0]}: ${body}`); }
  return res.json();
}

// Rain (mm) on the ride day and the day before, at a rounded location. null if unknown.
const rainCache = new Map<string, number | null>();
async function rain48(lat: number, lng: number, startIso: string): Promise<number | null> {
  const day = startIso.slice(0, 10);
  const key = `${lat},${lng},${day}`;
  if (rainCache.has(key)) return rainCache.get(key)!;
  const d = new Date(day + "T00:00:00Z");
  const prev = new Date(d.getTime() - 86400000).toISOString().slice(0, 10);
  const recent = Date.now() - d.getTime() < 60 * 86400000;
  const host = recent ? "https://api.open-meteo.com/v1/forecast" : "https://archive-api.open-meteo.com/v1/archive";
  let mm: number | null = null;
  try {
    const res = await fetch(`${host}?latitude=${lat}&longitude=${lng}&daily=precipitation_sum&start_date=${prev}&end_date=${day}&timezone=UTC`);
    if (res.ok) {
      const w = await res.json();
      const vals: (number | null)[] = w?.daily?.precipitation_sum ?? [];
      if (vals.some((v) => v != null)) mm = vals.reduce((a: number, v) => a + (v ?? 0), 0);
    }
  } catch { /* weather is a nice-to-have; leave it unknown */ }
  rainCache.set(key, mm);
  return mm;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const jwt = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  const { data: { user } } = await admin.auth.getUser(jwt);
  if (!user) return json({ error: "Not signed in" }, 401);

  try {
    const { data: acct } = await admin.from("strava_accounts").select("*").eq("user_id", user.id).maybeSingle();
    if (!acct) return json({ error: "Strava is not connected" }, 400);
    const tok = await token(admin, acct);

    // 1. Bikes. Updates names and retired flags; never overwrites the type the rider chose.
    const athlete = await strava("/athlete", tok);
    for (const g of athlete.bikes ?? []) {
      const { data: existing } = await admin.from("bikes").select("id").eq("user_id", user.id).eq("strava_gear_id", g.id).maybeSingle();
      if (existing) await admin.from("bikes").update({ name: g.name, retired: !!g.retired }).eq("id", existing.id);
      else await admin.from("bikes").insert({ user_id: user.id, strava_gear_id: g.id, name: g.name, retired: !!g.retired });
    }
    const { data: bikes } = await admin.from("bikes").select("id, strava_gear_id, usual_condition").eq("user_id", user.id);
    const byGear = new Map((bikes ?? []).filter((b) => b.strava_gear_id).map((b) => [b.strava_gear_id, b]));
    const byId = new Map((bikes ?? []).map((b) => [b.id, b]));

    // 2. Ride-type rules. Trainer rides are skipped unless the rider set a rule for them.
    const { data: ruleRows } = await admin.from("ride_rules").select("*").eq("user_id", user.id);
    const rules = new Map((ruleRows ?? []).map((r) => [r.sport_type, r]));
    if (!rules.has("VirtualRide")) rules.set("VirtualRide", { skip: true, bike_id: null });

    // 3. New rides since the newest one we have
    const { data: newest } = await admin.from("rides").select("start_at").eq("user_id", user.id)
      .order("start_at", { ascending: false }).limit(1).maybeSingle();
    const after = newest
      ? Math.floor(new Date(newest.start_at).getTime() / 1000)
      : Math.floor(Date.now() / 1000) - FIRST_SYNC_DAYS * 86400;

    let added = 0, unassigned = 0, more = false;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const acts: any[] = await strava(`/athlete/activities?after=${after}&per_page=100&page=${page}`, tok);
      if (!acts.length) break;
      const rows = [];
      for (const a of acts) {
        const sport = a.sport_type ?? a.type;
        if (!RIDE_TYPES.has(sport)) continue;

        // Which bike: Strava's bike wins, unless the ride type is set to skip
        const rule = rules.get(sport);
        let bike_id: string | null = null, assigned_by = "none";
        if (rule?.skip) assigned_by = "skip";
        else if (a.gear_id && byGear.has(a.gear_id)) { bike_id = byGear.get(a.gear_id)!.id; assigned_by = "gear"; }
        else if (rule?.bike_id) { bike_id = rule.bike_id; assigned_by = "rule"; }
        if (!bike_id && assigned_by !== "skip") unassigned++;

        // Conditions from rain over the last 48 hours; otherwise the bike's usual (dry or dusty)
        const [la, ln] = a.start_latlng ?? [];
        const lat = typeof la === "number" ? round1(la) : null;
        const lng = typeof ln === "number" ? round1(ln) : null;
        const mm = lat != null && lng != null && sport !== "VirtualRide" ? await rain48(lat, lng, a.start_date) : null;
        const usual = bike_id ? byId.get(bike_id)?.usual_condition ?? "dry" : "dry";
        const offroad = sport === "MountainBikeRide" || sport === "EMountainBikeRide" || sport === "GravelRide";
        const condition = mm == null ? usual : mm >= 10 && offroad ? "mud" : mm >= 2 ? "wet" : usual;

        rows.push({
          id: a.id, user_id: user.id, bike_id, strava_gear_id: a.gear_id ?? null, name: a.name, sport_type: sport,
          start_at: a.start_date,
          distance_mi: (a.distance ?? 0) / MI,
          moving_hrs: (a.moving_time ?? 0) / 3600,
          elev_gain_ft: (a.total_elevation_gain ?? 0) * FT,
          kilojoules: a.kilojoules ?? null,
          lat, lng, rain_mm_48h: mm, condition, condition_source: "auto", assigned_by,
        });
      }
      if (rows.length) {
        // Never overwrite a ride we already have: the rider may have edited its bike or conditions
        const { error, count } = await admin.from("rides").upsert(rows, { onConflict: "id", ignoreDuplicates: true, count: "exact" });
        if (error) throw new Error(error.message);
        added += count ?? rows.length;
      }
      if (acts.length < 100) break;
      if (page === MAX_PAGES) more = true;
    }

    await admin.rpc("infer_bike_kinds", { p_user: user.id });
    await admin.from("strava_accounts").update({ last_synced_at: new Date().toISOString() }).eq("user_id", user.id);
    return json({ bikes: (bikes ?? []).length, added, unassigned, more });
  } catch (e) {
    console.error("sync failed", (e as Error).message);
    return json({ error: (e as Error).message }, 502);
  }
});
