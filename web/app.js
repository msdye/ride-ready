{
const cfg = window.RR_CONFIG || {};
const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);

// ---------- helpers ----------
const V = document.getElementById("v");
const M = document.getElementById("modal");
const T = document.getElementById("toast");
const NAV = document.getElementById("nav");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (n) => Math.round(Number(n) || 0).toLocaleString();
const day = (iso) => new Date(iso).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
let tt;
const toast = (msg) => { T.textContent = msg; T.hidden = false; clearTimeout(tt); tt = setTimeout(() => (T.hidden = true), 5000); };
const fail = (e) => toast(e?.message || String(e));
const SPORT = { MountainBikeRide: "Mountain bike ride", EMountainBikeRide: "E-mountain bike ride", GravelRide: "Gravel ride", Ride: "Road ride", EBikeRide: "E-bike ride", VirtualRide: "Trainer / virtual ride" };
const CATS = ["Fork", "Shock", "Dropper", "Brakes", "Drivetrain", "Wheels", "Frame", "E-bike"];
const UNIT = { mi: "mi", hrs: "hrs", mo: "months" };

// ---------- state ----------
const S = { tab: "garage", cur: null, user: null, strava: null, bikes: [], parts: [], rides: [], rules: [], catalog: [], factors: [] };

async function load() {
  const q = await Promise.all([
    sb.rpc("strava_status"),
    sb.from("bikes").select("*").order("created_at"),
    sb.rpc("component_status"),
    sb.from("rides").select("*").order("start_at", { ascending: false }).limit(100),
    sb.from("ride_rules").select("*"),
    S.catalog.length ? { data: S.catalog } : sb.from("catalog").select("*").order("id"),
    S.factors.length ? { data: S.factors } : sb.from("wear_factors").select("*"),
  ]);
  const err = q.find((r) => r.error);
  if (err) throw err.error;
  [S.strava, S.bikes, S.parts, S.rides, S.rules, S.catalog, S.factors] = q.map((r) => r.data);
  S.strava = S.strava?.[0] || null;
  const live = S.bikes.filter((b) => !b.retired);
  if (!live.find((b) => b.id === S.cur)) S.cur = live[0]?.id || null;
}

// ---------- wear explanation for a ride ----------
const terrain = (r) => { const fpm = r.distance_mi > 0 ? r.elev_gain_ft / r.distance_mi : 0; return fpm < 50 ? "flat" : fpm < 100 ? "rolling" : "steep"; };
function factor(cat, r, ebike) {
  const f = (kind, key) => S.factors.find((x) => x.category === cat && x.kind === kind && x.key === key)?.value || 1;
  return Math.min(2.5, f("condition", r.condition) * f("terrain", terrain(r)) * (ebike ? f("ebike", "yes") : 1));
}
function why(r) {
  const b = S.bikes.find((x) => x.id === r.bike_id);
  const x = factor("Drivetrain", r, b?.is_ebike);
  if (x <= 1.001) return "Counts as a normal ride.";
  const bits = [r.condition !== "dry" ? r.condition : null, terrain(r) !== "flat" ? terrain(r) : null, b?.is_ebike ? "e-bike" : null].filter(Boolean);
  return `Counts as ${x.toFixed(2).replace(/0$/, "")}× on the chain: ${bits.join(", ")}.`;
}

// ---------- bike drawing ----------
function bikeSvg(b) {
  const order = { ok: 0, soon: 1, due: 2 }, st = {};
  const spot = (p) => p.category === "Drivetrain" ? (/hanger/i.test(p.service) ? "hanger" : /cassette/i.test(p.service) ? "cassette" : "chain")
    : p.category === "Wheels" ? (/sealant/i.test(p.service) ? "sealant" : /hub/i.test(p.service) ? "hubs" : "tire")
    : p.category === "Frame" ? (/bracket/i.test(p.service) ? "bb" : /headset/i.test(p.service) ? "headset" : /tape/i.test(p.service) ? "tape" : "pivots")
    : p.category === "E-bike" ? "bb" : p.category.toLowerCase();
  for (const p of S.parts.filter((p) => p.bike_id === b.id)) { const k = spot(p); if (!(k in st) || order[p.status] > order[st[k]]) st[k] = p.status; }
  const P = { fork: [300, 128], shock: [214, 103], chain: [150, 174], cassette: [95, 160], hanger: [80, 178], brakes: [324, 144], sealant: [367, 160], tire: [95, 98], dropper: [174, 56], pivots: [196, 138], hubs: [305, 160], bb: [195, 165], headset: [288, 80], tape: [318, 62] };
  const col = { ok: "#cfe3e6", soon: "#ffc21a", due: "#ff5a1f" };
  const mtb = b.kind === "mtb";
  const bar = mtb ? '<path d="M284 60 L298 52 M290 50 L326 46" stroke="#f1f6f6" stroke-width="6" stroke-linecap="round" fill="none"/>' : '<path d="M284 60 L304 54 q20 -2 20 14 q0 12 -12 14" stroke="#f1f6f6" stroke-width="6" stroke-linecap="round" fill="none"/>';
  const shock = mtb ? '<g transform="rotate(-18 214 103)"><rect x="196" y="96" width="38" height="14" rx="6" fill="#fff"/><rect x="200" y="99" width="18" height="8" rx="3" fill="#8fbcc3"/></g>' : "";
  const wheel = (x) => `<circle cx="${x}" cy="160" r="62" fill="none" stroke="#072d33" stroke-width="${mtb ? 12 : 8}"/><circle cx="${x}" cy="160" r="${mtb ? 54 : 56}" fill="none" stroke="#5f99a2" stroke-width="2"/><circle cx="${x}" cy="160" r="6" fill="#cfe3e6"/>`;
  const dots = Object.entries(st).filter(([k]) => P[k]).map(([k, s]) => `<circle cx="${P[k][0]}" cy="${P[k][1]}" r="${s === "ok" ? 6 : 9}" fill="${col[s]}" stroke="#0d4f5a" stroke-width="3"/>`).join("");
  return `<svg viewBox="0 0 400 236" role="img" aria-label="${esc(b.name)}, service points by status"><ellipse cx="200" cy="226" rx="170" ry="7" fill="#073840"/>${wheel(95)}${wheel(305)}
<path d="M195 165 L95 160 L178 84 M195 165 L175 68 M195 165 L290 96 M176 76 L286 66 M286 62 L292 96 L305 160" stroke="#f1f6f6" stroke-width="9" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
<path d="M176 70 L172 56" stroke="#cfe3e6" stroke-width="6" stroke-linecap="round"/><path d="M150 52 q22 -6 44 0" stroke="#f1f6f6" stroke-width="7" stroke-linecap="round" fill="none"/>
<circle cx="195" cy="165" r="15" fill="none" stroke="#cfe3e6" stroke-width="4"/><path d="M195 165 L208 186" stroke="#f1f6f6" stroke-width="6" stroke-linecap="round"/>${bar}${shock}${dots}</svg>`;
}

// ---------- views ----------
const band = (title, sub = "", extra = "") => `<div class="band"><div class="top"><h1>${title}</h1></div>${sub ? `<p class="m in">${sub}</p>` : ""}<div class="in">${extra}</div></div>`;

function signIn() {
  return band("Ride Ready", "Bike maintenance that counts your real rides.") + `<div class="wrap f"><form id="login"><label for="em">Email</label><input id="em" type="email" autocomplete="email" required><div class="acts"><button class="pri">Email me a sign-in link</button></div></form><p class="m" id="sent"></p></div>`;
}

function every(p) { const a = []; if (p.every_mi) a.push(`${fmt(p.every_mi)} mi`); if (p.every_hrs) a.push(`${fmt(p.every_hrs)} hrs`); if (p.every_months) a.push(`${+p.every_months} months`); return a.length ? "every " + a.join(" or ") : "no interval set"; }
function left(p) {
  if (p.lead === "event") return "Check now: crash or travel";
  const used = { mi: p.weighted_mi, hrs: p.weighted_hrs, mo: p.months }[p.lead], of = { mi: p.every_mi, hrs: p.every_hrs, mo: p.every_months }[p.lead];
  if (!p.lead || !of) return "No interval";
  const l = of - used, v = p.lead === "mo" ? Math.abs(l).toFixed(1) : fmt(Math.abs(l));
  return l >= 0 ? `${v} ${UNIT[p.lead]} left` : `${v} ${UNIT[p.lead]} over`;
}

function garage() {
  if (!S.strava) return band("Ride Ready", "Connect Strava to bring in your bikes and rides.", `<div class="acts"><button class="hot" data-a="connect">Connect Strava</button></div>`);
  const live = S.bikes.filter((b) => !b.retired);
  const b = live.find((x) => x.id === S.cur);
  if (!b) return band("Ride Ready", "No bikes yet. Add a bike in Strava (Settings > My Gear), then sync.", `<div class="acts"><button class="hot" data-a="sync">Sync from Strava</button></div>`);
  const ps = S.parts.filter((p) => p.bike_id === b.id);
  const n = (s) => ps.filter((p) => p.status === s).length;
  const rideMi = S.rides.filter((r) => r.bike_id === b.id).reduce((a, r) => a + Number(r.distance_mi), 0);
  return band("Ride Ready", "", `<div class="chips">${live.map((x) => `<button data-a="bike" data-id="${x.id}" aria-pressed="${x.id === b.id}">${esc(x.name)}</button>`).join("")}</div>
<div class="pic">${bikeSvg(b)}</div>
<div class="kp"><span><span class="dot" style="background:#ff5a1f"></span><b>${n("due")}</b>due</span><span><span class="dot" style="background:#ffc21a"></span><b>${n("soon")}</b>soon</span><span><b>${fmt(rideMi)}</b>mi in the last 100 rides</span></div>`) +
  `<div class="wrap">${ps.length ? ps.map((p) => {
    const extra = p.raw_mi > 0 && p.weighted_mi - p.raw_mi > 1 ? ` · ${fmt(p.weighted_mi)} mi counted from ${fmt(p.raw_mi)} ridden (wet, dusty or steep rides count extra)` : "";
    return `<div class="row ${p.status}"><div class="rh"><div><h3>${esc(p.service)}</h3><p class="m">${esc([p.brand, p.model].filter(Boolean).join(" "))}${p.brand || p.model ? " · " : ""}${every(p)}</p></div><span class="pill">${esc(left(p))}</span></div>
<div class="bar"><i style="width:${Math.min(100, p.frac * 100).toFixed(0)}%"></i></div>
<p class="m">Last done ${day(p.last_service_at)}${extra}</p>${p.lead === "event" ? `<p class="m flag">A ride since the last check was marked as a crash or travel day.</p>` : ""}
<div class="acts"><button class="${p.status === "ok" ? "" : "pri"}" data-a="log" data-id="${p.component_id}">Log service</button><button data-a="edit" data-id="${p.component_id}">Edit</button></div></div>`;
  }).join("") : `<p class="m">No parts on this bike yet. Add the fork, shock, chain and the rest from the catalog.</p>`}
<div class="acts" style="margin-top:16px"><button class="pri" data-a="add">Add a part or service</button></div></div>`;
}

function rides() {
  const bikeOpts = (r) => `<option value="">Not counted</option>` + S.bikes.map((b) => `<option value="${b.id}"${r.bike_id === b.id ? " selected" : ""}>${esc(b.name)}</option>`).join("");
  const condOpts = (r) => ["dry", "dusty", "wet", "mud"].map((c) => `<option${r.condition === c ? " selected" : ""}>${c}</option>`).join("");
  const travOpts = (r) => [["", "No travel"], ["car_rack", "Car rack"], ["flight", "Flight"]].map(([v, l]) => `<option value="${v}"${(r.travel || "") === v ? " selected" : ""}>${l}</option>`).join("");
  return band("Rides", "Your latest 100 rides. Fix a bike, a condition, or mark a crash.", `<div class="acts"><button class="hot" data-a="sync">Sync from Strava</button></div>`) +
  `<div class="wrap">${S.rides.length ? S.rides.map((r) => `<div class="ride"><h3>${esc(r.name || "Ride")}</h3>
<p class="m">${day(r.start_at)} · ${SPORT[r.sport_type] || esc(r.sport_type)} · ${Number(r.distance_mi).toFixed(1)} mi · ${Number(r.moving_hrs).toFixed(1)} hrs · ${fmt(r.elev_gain_ft)} ft${r.rain_mm_48h != null ? ` · ${Number(r.rain_mm_48h).toFixed(0)} mm rain in 48 hrs` : ""}</p>
<p class="m">${esc(why(r))}</p>
<div class="g3"><select aria-label="Bike" data-a="rbike" data-id="${r.id}">${bikeOpts(r)}</select><select aria-label="Conditions" data-a="rcond" data-id="${r.id}">${condOpts(r)}</select><select aria-label="Travel" data-a="rtravel" data-id="${r.id}">${travOpts(r)}</select>
<label class="chk"><input type="checkbox" data-a="rcrash" data-id="${r.id}"${r.crashed ? " checked" : ""}> Crash or tip-over</label></div></div>`).join("") : `<p class="m">No rides yet. Sync from Strava.</p>`}</div>`;
}

function setup() {
  const st = S.strava;
  const rule = (k) => S.rules.find((r) => r.sport_type === k);
  const ruleSel = (k) => { const r = rule(k); const v = r ? (r.skip ? "skip" : r.bike_id || "") : (k === "VirtualRide" ? "skip" : "");
    return `<select id="rule-${k}" data-a="rule" data-id="${k}"><option value="">Leave unassigned</option><option value="skip"${v === "skip" ? " selected" : ""}>Don't count</option>${S.bikes.map((b) => `<option value="${b.id}"${v === b.id ? " selected" : ""}>${esc(b.name)}</option>`).join("")}</select>`; };
  return band("Setup", "") + `<div class="wrap f">
<div class="sec"><h2>Strava</h2><p class="m">${st ? `Connected${st.last_synced_at ? ` · last synced ${new Date(st.last_synced_at).toLocaleString()}` : ""}` : "Not connected"}</p>
<div class="acts"><button class="hot" data-a="connect">${st ? "Reconnect Strava" : "Connect Strava"}</button>${st ? `<button data-a="sync">Sync now</button>` : ""}</div></div>
<div class="sec"><h2>Bikes</h2>${S.bikes.map((b) => `<div class="note"><h3>${esc(b.name)}${b.retired ? " (retired in Strava)" : ""}</h3>
<div class="g2"><div><label for="bk-${b.id}">Type</label><select id="bk-${b.id}" data-a="bkind" data-id="${b.id}">${[["", "Not set"], ["mtb", "Mountain"], ["road", "Road"], ["gravel", "Gravel"]].map(([v, l]) => `<option value="${v}"${(b.kind || "") === v ? " selected" : ""}>${l}</option>`).join("")}</select></div>
<div><label for="bu-${b.id}">Usual conditions</label><select id="bu-${b.id}" data-a="busual" data-id="${b.id}"><option value="dry"${b.usual_condition === "dry" ? " selected" : ""}>Dry</option><option value="dusty"${b.usual_condition === "dusty" ? " selected" : ""}>Dusty</option></select></div></div>
<label class="chk" style="margin-top:10px"><input type="checkbox" data-a="bebike" data-id="${b.id}"${b.is_ebike ? " checked" : ""}> E-bike</label></div>`).join("") || `<p class="m">Bikes come from Strava (Settings > My Gear).</p>`}</div>
<div class="sec"><h2>Ride type → bike</h2><p class="m">Used when a ride has no bike set in Strava. Applies to rides synced from now on.</p>
${Object.entries(SPORT).map(([k, l]) => `<label for="rule-${k}">${l}</label>${ruleSel(k)}`).join("")}</div>
<div class="sec"><h2>Account</h2><p class="m">${esc(S.user?.email)}</p><div class="acts"><button data-a="signout">Sign out</button></div></div></div>`;
}

function render() {
  if (!S.user) { NAV.hidden = true; V.innerHTML = signIn(); return; }
  NAV.hidden = false;
  V.innerHTML = { garage, rides, setup }[S.tab]();
  for (const b of NAV.querySelectorAll("button")) b.setAttribute("aria-current", b.dataset.id === S.tab ? "page" : "false");
}
async function refresh() { try { await load(); } catch (e) { fail(e); } render(); }

// ---------- modals ----------
function logModal(p) {
  const chain = /chain/i.test(p.service);
  M.innerHTML = `<form class="sheet f" id="logf" data-id="${p.component_id}"><h2>Log: ${esc(p.service)}</h2>
<label for="l-d">Date done</label><input id="l-d" type="date" value="${localDate()}" max="${localDate()}" required>
${chain ? `<label for="l-w">Chain checker reading (%)</label><input id="l-w" inputmode="decimal" placeholder="0.5">` : `<label for="l-w">Measured wear, if any (%)</label><input id="l-w" inputmode="decimal">`}
<label for="l-c">Cost ($)</label><input id="l-c" inputmode="decimal">
<label for="l-n">Notes</label><textarea id="l-n" rows="2"></textarea>
<p class="m">The app was predicting ${Math.round(p.frac * 100)}% of the interval used. Saving keeps that next to your reading so the estimates can get better.</p>
<div class="acts"><button class="pri">Save</button><button type="button" data-a="close">Cancel</button></div></form>`;
  M.hidden = false;
}
function editModal(p) {
  M.innerHTML = `<form class="sheet f" id="editf" data-id="${p.component_id}"><h2>Edit: ${esc(p.service)}</h2>
<div class="g2"><div><label for="e-b">Brand</label><input id="e-b" value="${esc(p.brand)}"></div><div><label for="e-m">Model</label><input id="e-m" value="${esc(p.model)}"></div></div>
<p class="m" style="margin-top:12px">Service when any of these is reached. Leave blank to ignore.</p>
<div class="g3"><div><label for="e-mi">Miles</label><input id="e-mi" inputmode="numeric" value="${p.every_mi ?? ""}"></div><div><label for="e-h">Ride hours</label><input id="e-h" inputmode="numeric" value="${p.every_hrs ?? ""}"></div><div><label for="e-mo">Months</label><input id="e-mo" inputmode="decimal" value="${p.every_months ?? ""}"></div></div>
<div class="acts" style="margin-top:14px"><button class="pri">Save</button><button type="button" data-a="close">Cancel</button><button type="button" data-a="remove" data-id="${p.component_id}" style="margin-left:auto">Remove</button></div></form>`;
  M.hidden = false;
}
function addModal(cat) {
  const b = S.bikes.find((x) => x.id === S.cur);
  const items = cat ? S.catalog.filter((c) => c.category === cat) : [];
  M.innerHTML = `<div class="sheet f"><h2>Add to ${esc(b?.name)}</h2>
<label for="a-cat">Part type</label><select id="a-cat" data-a="acat"><option value="">Choose…</option>${CATS.map((c) => `<option${c === cat ? " selected" : ""}>${c}</option>`).join("")}</select>
${items.map((c) => `<button class="pick" data-a="apick" data-id="${c.id}"><b>${esc(c.service)}</b> · ${esc(c.brand)}<br><span class="m">${esc(c.applies_to || "")}${c.applies_to ? " · " : ""}${every(c)} · ${esc(c.basis)}</span></button>`).join("")}
<div class="acts" style="margin-top:14px"><button type="button" data-a="close">Cancel</button></div></div>`;
  M.hidden = false;
}
function addDetails(c) {
  M.innerHTML = `<form class="sheet f" id="addf" data-id="${c.id}"><h2>${esc(c.service)}</h2><p class="m">${esc(c.brand)} · ${every(c)} · ${esc(c.basis)}${c.note ? ` · ${esc(c.note)}` : ""}</p>
<div class="g2"><div><label for="d-b">Brand</label><input id="d-b" value="${/^any/i.test(c.brand) ? "" : esc(c.brand)}"></div><div><label for="d-m">Model</label><input id="d-m" placeholder="e.g. 36 Factory"></div></div>
<label for="d-d">Last serviced or installed</label><input id="d-d" type="date" value="${localDate()}" max="${localDate()}" required>
<p class="m">Rides after this date count toward the next service. Pick an earlier date if you know it.</p>
<div class="acts" style="margin-top:14px"><button class="pri">Add</button><button type="button" data-a="close">Cancel</button></div></form>`;
}
const num = (id) => { const v = parseFloat(document.getElementById(id).value); return v > 0 ? v : null; };
const txt = (id) => document.getElementById(id).value.trim() || null;
const dateIso = (id) => { const [y, m, d] = document.getElementById(id).value.split("-").map(Number); return new Date(y, m - 1, d, 12).toISOString(); };

// ---------- actions ----------
async function connect() {
  const { data, error } = await sb.functions.invoke("strava-start");
  if (error || !data?.url) return fail(error || "Could not start Strava sign-in");
  location.href = data.url;
}
async function sync() {
  toast("Syncing with Strava…");
  for (let i = 0; i < 6; i++) {
    const { data, error } = await sb.functions.invoke("strava-sync");
    if (error) { let m = error.message; try { m = (await error.context.json()).error || m; } catch {} return fail(m); }
    if (data.error) return fail(data.error);
    if (!data.more) { await refresh(); return toast(`${data.added} new ride${data.added === 1 ? "" : "s"}${data.unassigned ? ` · ${data.unassigned} need a bike (see Rides)` : ""}`); }
  }
  await refresh(); toast("Synced a large batch. Press Sync again for older rides.");
}
const upd = async (table, id, patch, key = "id") => { const { error } = await sb.from(table).update(patch).eq(key, id); if (error) fail(error); else await refresh(); };

document.addEventListener("click", async (e) => {
  const t = e.target.closest("[data-a]"); if (!t || t.tagName === "SELECT" || t.type === "checkbox") return;
  const a = t.dataset.a, id = t.dataset.id;
  if (a === "tab") { S.tab = id; render(); scrollTo(0, 0); }
  else if (a === "bike") { S.cur = id; render(); }
  else if (a === "connect") connect();
  else if (a === "sync") sync();
  else if (a === "log") logModal(S.parts.find((p) => p.component_id === id));
  else if (a === "edit") editModal(S.parts.find((p) => p.component_id === id));
  else if (a === "add") addModal("");
  else if (a === "apick") addDetails(S.catalog.find((c) => String(c.id) === id));
  else if (a === "close") M.hidden = true;
  else if (a === "remove") { M.hidden = true; const { error } = await sb.from("components").delete().eq("id", id); if (error) fail(error); else { await refresh(); toast("Removed"); } }
  else if (a === "signout") { await sb.auth.signOut(); }
});
M.addEventListener("click", (e) => { if (e.target === M) M.hidden = true; });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") M.hidden = true; });

document.addEventListener("change", async (e) => {
  const t = e.target.closest("[data-a]"); if (!t) return;
  const a = t.dataset.a, id = t.dataset.id;
  if (a === "acat") addModal(t.value);
  else if (a === "rbike") upd("rides", id, { bike_id: t.value || null, assigned_by: t.value ? "manual" : "skip" });
  else if (a === "rcond") upd("rides", id, { condition: t.value, condition_source: "manual" });
  else if (a === "rtravel") upd("rides", id, { travel: t.value || null });
  else if (a === "rcrash") upd("rides", id, { crashed: t.checked });
  else if (a === "bkind") upd("bikes", id, { kind: t.value || null });
  else if (a === "busual") upd("bikes", id, { usual_condition: t.value });
  else if (a === "bebike") upd("bikes", id, { is_ebike: t.checked });
  else if (a === "rule") {
    const row = { user_id: S.user.id, sport_type: id, skip: t.value === "skip", bike_id: t.value && t.value !== "skip" ? t.value : null };
    const { error } = await sb.from("ride_rules").upsert(row); if (error) fail(error); else { await refresh(); toast("Saved for rides synced from now on"); }
  }
});

document.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  if (f.id === "login") {
    const email = document.getElementById("em").value.trim();
    const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.href.split("#")[0] } });
    document.getElementById("sent").textContent = error ? error.message : "Check your email for the sign-in link.";
  } else if (f.id === "logf") {
    const { error } = await sb.rpc("log_service", { p_component: f.dataset.id, p_done_at: dateIso("l-d"), p_wear: num("l-w"), p_cost: num("l-c"), p_notes: txt("l-n") });
    if (error) return fail(error); M.hidden = true; await refresh(); toast("Logged. The count starts again.");
  } else if (f.id === "editf") {
    const { error } = await sb.from("components").update({ brand: txt("e-b"), model: txt("e-m"), every_mi: num("e-mi"), every_hrs: num("e-h"), every_months: num("e-mo") }).eq("id", f.dataset.id);
    if (error) return fail(error); M.hidden = true; await refresh(); toast("Saved");
  } else if (f.id === "addf") {
    const c = S.catalog.find((x) => String(x.id) === f.dataset.id);
    const { error } = await sb.from("components").insert({ bike_id: S.cur, catalog_id: c.id, category: c.category, service: c.service, brand: txt("d-b"), model: txt("d-m"), every_mi: c.every_mi, every_hrs: c.every_hrs, every_months: c.every_months, on_crash: c.on_crash, last_service_at: dateIso("d-d") });
    if (error) return fail(error); M.hidden = true; await refresh(); toast("Added");
  }
});

// ---------- start ----------
const hashMsg = { "strava-connected": "Strava connected. Pulling your bikes and rides…", "strava-declined": "Strava connection was cancelled.", "strava-expired": "That took too long. Try connecting again.", "strava-no-activity-access": "Ride Ready needs permission to read your activities. Connect again and leave that box checked.", "strava-token-failed": "Strava didn't accept the connection. Try again.", "strava-save-failed": "Couldn't save the Strava connection." };
// Supabase advises not to await its own calls inside this callback, so the work runs just after it
sb.auth.onAuthStateChange((_ev, session) => setTimeout(async () => {
  const was = S.user?.id; S.user = session?.user || null;
  if (S.user && S.user.id !== was) {
    await refresh();
    const h = location.hash.slice(1);
    if (hashMsg[h]) { toast(hashMsg[h]); history.replaceState(null, "", location.pathname); if (h === "strava-connected") sync(); }
  } else if (!S.user) render();
}, 0));
}
