// ── Supabase config ───────────────────────────────────────────────────────────
const SB_URL = "https://mylqkbpclcrqorjctjxn.supabase.co";
const SB_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im15bHFrYnBjbGNycW9yamN0anhuIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk3MjcxNzgsImV4cCI6MjA5NTMwMzE3OH0.yeZZHm0BEvrJShe8Wek5rfKAwunJQ8byKF1THbtwYYg";

// ── T³ Worker config ──────────────────────────────────────────────────────────
const T3_WORKER_URL = "https://jecs-t3-payment.aarmstrong1234.workers.dev";

function headers(accessToken) {
  // Every call through here is made on behalf of a signed-in Wash Pro. With no
  // token it used to go out as the public anonymous key instead, so the
  // database answered "nobody is signed in" — fetch_claimable_appointments()
  // returned no rows and no error, which looked exactly like an RLS block.
  // Failing loudly puts the real reason in the error banner.
  if (!accessToken) {
    throw new Error("You've been signed out. Please sign in again.");
  }
  return {
    apikey:         SB_KEY,
    Authorization:  `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Prefer:         "return=representation",
  };
}

export async function sbGet(path, accessToken) {
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    headers: headers(accessToken),
  });
  if (!res.ok) throw new Error(`GET ${res.status}: ${await res.text()}`);
  const txt = await res.text();
  return txt ? JSON.parse(txt) : [];
}

export async function sbPatch(path, body, accessToken) {
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    method:  "PATCH",
    headers: headers(accessToken),
    body:    JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`PATCH ${res.status}: ${await res.text()}`);
}

// ── Call a Supabase RPC function ──────────────────────────────────────────────
export async function sbRpc(fn, params, accessToken) {
  const res = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, {
    method:  "POST",
    headers: headers(accessToken),
    body:    JSON.stringify(params),
  });
  const txt = await res.text();
  const data = txt ? JSON.parse(txt) : null;
  if (!res.ok) {
    const msg = data?.message || data?.error || `RPC error ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

// ── Trigger Stripe capture via T³ Worker (requires the Wash Pro's login) ─────
// Reports the outcome instead of swallowing it. Never throws: a failed capture
// must not undo a status change that has already been saved.
async function triggerCapture(appointment_id, accessToken) {
  if (!appointment_id || !accessToken) {
    console.warn("[T³] capture skipped — missing appointment or login");
    return { ok: false, reason: "missing appointment or login" };
  }
  try {
    const res = await fetch(`${T3_WORKER_URL}/capture`, {
      method:  "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization:  `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ appointment_id }),
    });
    if (res.ok) {
      console.log("[T³] capture ok");
      return { ok: true };
    }
    let detail = "";
    try { detail = (await res.json())?.error || ""; } catch (_) {}
    console.error("[T³] capture failed:", res.status, detail);
    return { ok: false, status: res.status,
             reason: detail || `capture failed (${res.status})` };
  } catch (err) {
    console.error("[T³] capture network error:", err.message);
    return { ok: false, reason: err.message || "network error" };
  }
}

// ── Status pipeline ───────────────────────────────────────────────────────────
export const STATUS_PIPELINE = [
  "Requested", "Confirmed", "En Route",
  "In Progress", "Quality Check", "Completed",
];

export const STATUS_COLORS = {
  "Requested":     "#7A90B0",
  "Confirmed":     "#0284C7",
  "En Route":      "#8B5CF6",
  "In Progress":   "#F59E0B",
  "Quality Check": "#D4A843",
  "Completed":     "#10B981",
  "Cancelled":     "#EF4444",
  "Rescheduled":   "#6B7280",
  // Service request statuses
  "Pending":       "#F59E0B",
  "Assigned":      "#0284C7",
};

export function nextStatus(current) {
  const idx = STATUS_PIPELINE.indexOf(current);
  return idx >= 0 && idx < STATUS_PIPELINE.length - 1
    ? STATUS_PIPELINE[idx + 1]
    : null;
}

// ── Claim a service request via RPC ──────────────────────────────────────────
// RPC returns jsonb: { success, wash_pro_id, request_id, appointment_id }
// On success we re-fetch the appointment with full customer details so the
// map marker immediately flips from anonymized → real info.
export async function claimServiceRequest(requestId, accessToken) {
  const result = await sbRpc(
    "claim_service_request",
    { p_request_id: requestId },
    accessToken
  );

  // result is jsonb — either a plain object or wrapped in an array
  const row = Array.isArray(result) ? result[0] : result;

  if (!row?.success) {
    const msg = row?.error || "Claim failed — request may have been taken.";
    throw new Error(msg);
  }

  // Reload the now-claimed appointment so the caller gets full customer details
  if (row.appointment_id) {
    try {
      const appts = await sbGet(
        `appointments?appointment_id=eq.${row.appointment_id}` +
        `&select=*,customers(full_name,formatted_address,latitude,longitude,zip_code,phone_number,email)` +
        `&limit=1`,
        accessToken
      );
      const appt = appts?.[0];
      if (appt) {
        const c = appt.customers || {};
        return {
          appointment_id:        appt.appointment_id,
          service_request_id:    appt.service_request_id,
          request_id:            appt.service_request_id,
          assigned_employee_id:  appt.assigned_employee_id,
          appointment_status:    appt.appointment_status,
          is_claimable:          false,
          scheduled_start:       appt.scheduled_start,
          preferred_time_window: appt.preferred_time_window,
          customer_notes:        appt.customer_notes,
          customer_name:         c.full_name          || "Customer",
          formatted_address:     c.formatted_address  || "",
          phone_number:          c.phone_number        || "",
          email:                 c.email               || "",
          latitude:              parseFloat(c.latitude)  || null,
          longitude:             parseFloat(c.longitude) || null,
          zip_code:              c.zip_code            || "",
        };
      }
    } catch (_) {}
  }

  // Fallback: return minimal claim confirmation
  return { success: true, request_id: row.request_id, appointment_id: row.appointment_id };
}

// ── Advance appointment status + sync service_request ────────────────────────
export async function advanceJobStatus(job, newStatus, accessToken) {
  // Client-side ownership guard — prevents the API call entirely
  // if the job isn't assigned to this wash pro.
  // The RLS policy enforces this server-side as the real protection.
  if (job.assigned_employee_id && job._current_wash_pro_id &&
      job.assigned_employee_id !== job._current_wash_pro_id) {
    throw new Error("This job is assigned to another Wash Pro.");
  }

  await sbPatch(
    `appointments?appointment_id=eq.${job.appointment_id}`,
    { appointment_status: newStatus },
    accessToken
  );
  if (job.service_request_id) {
    await sbPatch(
      `service_requests?request_id=eq.${job.service_request_id}`,
      { status: newStatus },
      accessToken
    );
  }

  // Capture after the status is saved; the Worker checks the status itself.
  // Fires on Completed too, as a safe retry if the first attempt failed.
  //
  // Awaited deliberately. This used to be fire-and-forget: the status saved,
  // the request went out unawaited, and if the handset locked or lost signal
  // on the walk back to the van the capture went with it — silently, because
  // the failure only ever reached a console nobody reads. Eight completed jobs
  // went uncollected that way before anyone noticed. The outcome is returned
  // now so the Wash Pro can be told, and the Worker's nightly sweep collects
  // whatever still slips through.
  let capture = null;
  if ((newStatus === "Quality Check" || newStatus === "Completed") && job.appointment_id) {
    capture = await triggerCapture(job.appointment_id, accessToken);
  }
  return { capture };
}

// ── Fetch claimable appointments for this Wash Pro's territory ────────────────
// Calls fetch_claimable_appointments() RPC which:
//   - Filters to appointments with status "Requested" and no assigned_employee_id
//   - Restricts to zip codes in this Wash Pro's wash_pro_territories
//   - All unassigned Wash Pros in the territory see the same list (Uber-style)
//   - First to call claimServiceRequest wins
export async function fetchPendingRequests(accessToken) {
  const rows = await sbRpc("fetch_claimable_appointments", {}, accessToken);

  return (rows || [])
    .map(a => ({
      // RPC returns out_-prefixed columns to avoid PostgreSQL name collisions
      appointment_id:         a.out_appointment_id,
      request_id:             a.out_service_request_id,
      service_request_number: a.out_service_request_number || "—",
      appointment_status:     "Requested",
      is_claimable:           true,
      scheduled_start:        a.out_scheduled_start         || null,
      preferred_time_window:  a.out_preferred_time_window   || null,
      customer_notes:         a.out_customer_notes          || null,
      cluster_key:            a.out_cluster_key             || null,
      customer_name:          a.out_customer_name           || "New Request",
      formatted_address:      a.out_formatted_address       || "",
      phone_number:           "",   // hidden until claimed
      latitude:               parseFloat(a.out_latitude)    || null,
      longitude:              parseFloat(a.out_longitude)   || null,
      zip_code:               a.out_zip_code                || "",
      vehicle_type:           a.out_vehicle_type            || "—",
      license_plate:          a.out_license_plate           || "—",
      weather_score:          null,
    }))
    // A request with no coordinates used to be dropped here. That hid real
    // work: if geocoding failed when the customer booked, nobody ever saw the
    // job and nobody could tell it was missing. It is kept now and marked
    // unmappable — the address is still there to act on, and the map code
    // skips it rather than the list.
    .map(r => ({
      ...r,
      mappable: Number.isFinite(r.latitude) && Number.isFinite(r.longitude),
    }));
}

// ── Fetch the tech's own assigned/active appointments ─────────────────────────
export async function fetchMyJobs(washProId, profileId, accessToken) {
  // assigned_employee_id FK → wash_pro_profiles.wash_pro_id
  // so filter by washProId (uuid) not profileId
  const appts = await sbGet(
    `appointments?select=*,customers(full_name,formatted_address,latitude,longitude,zip_code,phone_number,email)&assigned_employee_id=eq.${washProId}&appointment_status=neq.Cancelled&appointment_status=neq.Rescheduled&order=scheduled_start.asc&limit=200`,
    accessToken
  );

  // Enrich with vehicle data
  const enriched = await Promise.all((appts || []).map(async a => {
    let vehicleType = null, licensePlate = null;

    if (a.service_request_id) {
      try {
        const srs = await sbGet(
          `service_requests?request_id=eq.${a.service_request_id}&select=vehicle_id&limit=1`,
          accessToken
        );
        const vid = srs?.[0]?.vehicle_id;
        if (vid) {
          const vehs = await sbGet(
            `vehicles?vehicle_id=eq.${vid}&select=vehicle_type,license_plate&limit=1`,
            accessToken
          );
          vehicleType  = vehs?.[0]?.vehicle_type  || null;
          licensePlate = vehs?.[0]?.license_plate || null;
        }
      } catch (_) {}
    }

    const c = a.customers || {};
    return {
      appointment_id:        a.appointment_id,
      service_request_id:    a.service_request_id,
      assigned_employee_id:  a.assigned_employee_id,
      _current_wash_pro_id:  washProId || null,
      appointment_status:    a.appointment_status || "Requested",
      scheduled_start:       a.scheduled_start,
      preferred_time_window: a.preferred_time_window,
      customer_notes:        a.customer_notes,
      weather_score:         a.weather_score,
      is_claimable:          false,
      customer_name:         c.full_name         || "Unknown",
      formatted_address:     c.formatted_address || "",
      phone_number:          c.phone_number       || "",
      email:                 c.email              || "",
      latitude:              parseFloat(c.latitude)  || null,
      longitude:             parseFloat(c.longitude) || null,
      zip_code:              c.zip_code           || "",
      vehicle_type:          vehicleType          || "—",
      license_plate:         licensePlate         || "—",
    };
  }));

  // Same reasoning as the claimable list, and it matters more here: this is
  // work already assigned to this Wash Pro. Dropping it for want of a
  // geocode would take a job off their schedule without telling anyone.
  return enriched.map(j => ({
    ...j,
    mappable: Number.isFinite(j.latitude) && Number.isFinite(j.longitude),
  }));
}

// ── Fetch wash pro profile for the logged-in tech ─────────────────────────────
export async function fetchWashProProfile(profileId, accessToken) {
  const rows = await sbGet(
    `wash_pro_profiles?profile_id=eq.${profileId}&select=wash_pro_id,worker_type,onboarding_status,active,w9_status,base_latitude,base_longitude&limit=1`,
    accessToken
  );
  return rows?.[0] || null;
}

// ── Sample fallback data (Memphis) ────────────────────────────────────────────
export const SAMPLE_JOBS = [
  {
    appointment_id: "s-pending-1", request_id: "s-pending-1",
    service_request_number: "JECS-SAMPLE-001",
    appointment_status: "Pending", is_claimable: true,
    customer_name: "New Request — East Memphis",
    formatted_address: "1234 Poplar Ave, Memphis, TN 38104",
    phone_number: "", latitude: 35.1494, longitude: -90.0490,
    zip_code: "38104",
    scheduled_start: `${new Date().toISOString().slice(0,10)}T10:00:00`,
    customer_notes: "Silver sedan in lot B", vehicle_type: "—", license_plate: "—",
  },
  {
    appointment_id: "s-pending-2", request_id: "s-pending-2",
    service_request_number: "JECS-SAMPLE-002",
    appointment_status: "Pending", is_claimable: true,
    customer_name: "New Request — Midtown",
    formatted_address: "789 Union Ave, Memphis, TN 38103",
    phone_number: "", latitude: 35.1456, longitude: -90.0520,
    zip_code: "38103",
    scheduled_start: `${new Date().toISOString().slice(0,10)}T14:00:00`,
    customer_notes: null, vehicle_type: "—", license_plate: "—",
  },
  {
    appointment_id: "s-assigned-1",
    appointment_status: "Confirmed", is_claimable: false,
    customer_name: "DeShawn Brown",
    formatted_address: "456 Madison Ave, Memphis, TN 38103",
    phone_number: "(901) 555-0303",
    latitude: 35.1470, longitude: -90.0480, zip_code: "38103",
    scheduled_start: `${new Date().toISOString().slice(0,10)}T12:00:00`,
    preferred_time_window: "11AM-2PM",
    vehicle_type: "2019 Silver Ford F-150", license_plate: "TN-DEF789",
    customer_notes: null, weather_score: 88,
  },
];
