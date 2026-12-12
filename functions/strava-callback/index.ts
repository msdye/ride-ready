// strava-callback: Strava sends the rider back here after they approve.
// Deploy with "Verify JWT" turned OFF: Strava's redirect carries no Supabase sign-in.
import { createClient } from "npm:@supabase/supabase-js@2";

const back = (hash: string) =>
  new Response(null, { status: 302, headers: { Location: `${Deno.env.get("APP_URL")}#${hash}` } });

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const scope = url.searchParams.get("scope") ?? "";
  if (url.searchParams.get("error") || !code || !state) return back("strava-declined");

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  // The state must be one we issued in the last 15 minutes; use it once
  const { data: row } = await admin.from("oauth_states").select("user_id, created_at").eq("state", state).maybeSingle();
  await admin.from("oauth_states").delete().eq("state", state);
  if (!row || Date.now() - new Date(row.created_at).getTime() > 15 * 60 * 1000) return back("strava-expired");

  // Without activity access there is nothing to track
  if (!scope.includes("activity:read")) return back("strava-no-activity-access");

  const res = await fetch("https://www.strava.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: Deno.env.get("STRAVA_CLIENT_ID"),
      client_secret: Deno.env.get("STRAVA_CLIENT_SECRET"),
      code,
      grant_type: "authorization_code",
    }),
  });
  if (!res.ok) return back("strava-token-failed");
  const t = await res.json();

  const { error } = await admin.from("strava_accounts").upsert({
    user_id: row.user_id,
    athlete_id: t.athlete.id,
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expires_at: new Date(t.expires_at * 1000).toISOString(),
  });
  if (error) return back("strava-save-failed");
  return back("strava-connected");
});
