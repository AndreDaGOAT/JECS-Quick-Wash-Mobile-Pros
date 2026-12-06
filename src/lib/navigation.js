// ── Handing the day's route to the phone's navigation app ────────────────────
//
// The app deliberately does not navigate itself. A browser cannot hold a GPS
// fix once the screen locks, has no offline maps, no live traffic and no
// CarPlay — and a navigation app that dies mid-drive is worse than none. What
// it can do is hand the whole remaining route over in the right order, so a
// Wash Pro stops re-typing one address at a time and losing their place.

const MAPS_BASE = "https://www.google.com/maps/dir/";

// Google's Maps URLs API accepts nine waypoints when the link opens in the
// Google Maps app, but only three when it falls back to a mobile browser.
// Anything past the limit is dropped SILENTLY — the route still opens, just
// missing stops, with nothing to say so. Nine is right for the real case (a
// field worker following a route has the app installed), but if a Wash Pro
// ever reports stops going missing, drop this to 3 and they will get shorter
// runs that are always complete.
export const MAX_WAYPOINTS = 9;

// Statuses that mean there is nothing left to drive to.
const DONE = ["Completed", "Cancelled", "Rescheduled"];

// What to hand Google for one stop. The street address is preferred over
// coordinates: Maps snaps an address to the building, where a bare lat/lng can
// drop a pin mid-block or on the wrong side of a divided road.
export function stopTarget(stop) {
  if (!stop) return null;
  const address = String(stop.address || stop.formatted_address || "").trim();
  if (address) return address;
  const lat = Number(stop.latitude);
  const lng = Number(stop.longitude);
  if (Number.isFinite(lat) && Number.isFinite(lng)) return `${lat},${lng}`;
  return null;
}

// The jobs still to drive to, in the order the day plan already worked out.
// Start rows and gap rows are not places; finished jobs are behind them.
export function remainingStops(plan) {
  return (plan || [])
    .filter(r => r && r.kind !== "start" && r.kind !== "gap")
    .filter(r => !DONE.includes(r.status))
    .filter(r => stopTarget(r) !== null);
}

// Builds the Maps link for a run of stops.
//
// Returns { url, covered, total, truncated } rather than a bare string, so the
// caller can tell the Wash Pro how many stops the link actually carries. That
// is the whole point: the silent drop becomes a visible number.
//
// origin is deliberately omitted. Google then starts from wherever the Wash
// Pro actually is, which is rarely the depot and never worth typing.
export function buildRouteUrl(stops, { navigate = false, max = MAX_WAYPOINTS } = {}) {
  const targets = (stops || []).map(stopTarget).filter(Boolean);
  if (targets.length === 0) return null;

  // max waypoints + 1 destination is how many stops one link can carry.
  const covered     = targets.slice(0, Math.max(1, max) + 1);
  const destination = covered[covered.length - 1];
  const waypoints   = covered.slice(0, -1);

  const params = [
    "api=1",
    `destination=${encodeURIComponent(destination)}`,
    "travelmode=driving",
  ];
  if (waypoints.length > 0) {
    // %7C is the separator Google expects. Each address is encoded on its own
    // first, so a comma inside one ("123 Main St, Nashville") cannot be read
    // as a break between two stops.
    params.push(`waypoints=${waypoints.map(encodeURIComponent).join("%7C")}`);
  }
  // Only for a single unambiguous destination. On a multi-stop run the Wash
  // Pro should see the order before the phone starts talking at them.
  if (navigate) params.push("dir_action=navigate");

  return {
    url:       `${MAPS_BASE}?${params.join("&")}`,
    covered:   covered.length,
    total:     targets.length,
    truncated: targets.length > covered.length,
  };
}

// One stop, straight into navigation — the per-job button.
export function buildSingleNavUrl(stop) {
  const built = buildRouteUrl([stop], { navigate: true });
  return built ? built.url : null;
}
