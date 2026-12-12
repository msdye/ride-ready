// strava-start: the signed-in rider asks to connect Strava; returns the Strava approval page address.
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  const jwt = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  const { data: { user } } = await admin.auth.getUser(jwt);
  if (!user) return json({ error: "Not signed in" }, 401);

  // Clear this rider's old, unused attempts, then start a new one
  await admin.from("oauth_states").delete().eq("user_id", user.id);
  const state = crypto.randomUUID();
  const { error } = await admin.from("oauth_states").insert({ state, user_id: user.id });
  if (error) return json({ error: error.message }, 500);

  const params = new URLSearchParams({
    client_id: Deno.env.get("STRAVA_CLIENT_ID")!,
    redirect_uri: `${Deno.env.get("SUPABASE_URL")}/functions/v1/strava-callback`,
    response_type: "code",
    approval_prompt: "auto",
    scope: "read,activity:read_all,profile:read_all",
    state,
  });
  return json({ url: `https://www.strava.com/oauth/authorize?${params}` });
});
