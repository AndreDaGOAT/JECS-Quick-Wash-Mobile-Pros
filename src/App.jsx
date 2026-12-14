import { useState, useMemo, useEffect } from "react";
import { MapContainer, TileLayer, Polyline, useMap } from "react-leaflet";
import "leaflet/dist/leaflet.css";

import { useAuth }       from "./hooks/useAuth";
import { useJobs }       from "./hooks/useJobs";
import { STATUS_COLORS } from "./lib/supabase";
import { nashvilleToday, scheduledDay } from "./lib/dates";
import LoginScreen  from "./components/LoginScreen";
import JobMarker    from "./components/JobMarker";
import FilterPanel  from "./components/FilterPanel";
import MetricsStrip from "./components/MetricsStrip";
import DayPlan      from "./components/DayPlan";
import Earnings     from "./components/Earnings";

// ── Map auto-fitter ───────────────────────────────────────────────────────────
function MapFitter({ jobs }) {
  const map = useMap();
  // Only jobs with real coordinates. A null pair here makes Leaflet throw and
  // the whole map stops drawing, which is why these used to be discarded
  // upstream; they are kept now and skipped at the point that cannot use them.
  const points = jobs.filter(j => j.mappable).map(j => [j.latitude, j.longitude]);
  useEffect(() => {
    if (!points.length) return;
    setTimeout(() => {
      try {
        map.fitBounds(points, { padding: [40, 40] });
      } catch (_) {}
    }, 150);
  }, [points.length]);
  return null;
}

// ── Default filters ───────────────────────────────────────────────────────────
const DEFAULT_FILTERS = {
  status:        "all",
  // No date by default. This used to default to today's UTC date, a second
  // hidden "today only" filter that also hid every request booked for a later
  // day — even with the checkbox below unticked.
  date:          "",
  zip:           "",
  customer:      "",
  todayOnly:     true,
  showCompleted: false,
  showClaimable: true,
};

// ── Splash ────────────────────────────────────────────────────────────────────
function Splash({ message = "Loading…" }) {
  return (
    <div className="splash">
      <div className="splash-logo">
        <span className="logo-jecs">JECS</span>
        <span className="logo-sub">Quick Wash</span>
      </div>
      <div className="splash-loading">{message}</div>
    </div>
  );
}

// ── Authenticated map view ────────────────────────────────────────────────────
function MapView({ auth }) {
  const {
    jobs, washPro, loading: jobsLoading,
    isSample, lastUpdated, error,
    reload, claimJob, advanceStatus,
  } = useJobs(auth.session, auth.profile);

  const [filters,     setFilters] = useState(DEFAULT_FILTERS);
  const [toast,       setToast]   = useState(null);
  const [sidebarOpen, setSidebar] = useState(true);
  const [view,        setView]    = useState("map");   // "map" | "day" | "earnings"

  const canClaim = washPro?.onboarding_status === "approved" && washPro?.active === true;

  // ── Filter ────────────────────────────────────────────────────────────────
  const filtered = useMemo(() => {
    const today = nashvilleToday();
    return jobs.filter(j => {
      if (!filters.showClaimable && j.is_claimable) return false;
      if (filters.status !== "all" && j.appointment_status !== filters.status) return false;
      if (filters.zip && !(j.zip_code || "").includes(filters.zip)) return false;
      // A date the Pro picked applies to everything, open requests included.
      if (filters.date && scheduledDay(j.scheduled_start) !== filters.date) return false;
      if (filters.customer && !j.customer_name.toLowerCase().includes(filters.customer.toLowerCase())) return false;
      // "Today only" narrows the Pro's OWN schedule. It never hides open
      // requests: customers book days ahead, and a request the Pro cannot see
      // is one nobody claims. This is why new requests showed "0 available".
      if (filters.todayOnly && !j.is_claimable && scheduledDay(j.scheduled_start) !== today) return false;
      if (!filters.showCompleted && j.appointment_status === "Completed") return false;
      return true;
    });
  }, [jobs, filters]);

  const routePoints = useMemo(() => (
    filtered
      .filter(j => j.mappable && !j.is_claimable
                   && !["Completed","Cancelled","Rescheduled"].includes(j.appointment_status))
      .sort((a, b) => (a.scheduled_start || "").localeCompare(b.scheduled_start || ""))
      .map(j => [j.latitude, j.longitude])
  ), [filtered]);

  // Where the map opens: the first job that has coordinates; otherwise the
  // Wash Pro's own base (contractors set it in Day Plan); otherwise Memphis,
  // where the current territories are (38105, 38115, 38119).
  //
  // Correction: an earlier change moved this last fallback to Nashville,
  // calling the original Memphis value a bug. It was right — the territories
  // are in Memphis — so a Pro with only unmapped jobs got a map of the wrong
  // city.
  const firstMappable = filtered.find(j => j.mappable);
  const baseLat = parseFloat(washPro?.base_latitude);
  const baseLng = parseFloat(washPro?.base_longitude);
  const mapCenter = firstMappable
    ? [firstMappable.latitude, firstMappable.longitude]
    : Number.isFinite(baseLat) && Number.isFinite(baseLng)
      ? [baseLat, baseLng]
      : [35.1495, -90.0490];

  // Real work that the map cannot show. Surfaced rather than dropped.
  const unmappable = useMemo(() => filtered.filter(j => !j.mappable), [filtered]);

  const claimableCount = filtered.filter(j => j.is_claimable).length;
  const myJobsCount    = filtered.filter(j => !j.is_claimable).length;

  function showToast(msg, type = "success", ms = 3500) {
    setToast({ msg, type });
    setTimeout(() => setToast(null), ms);
  }

  async function handleAdvance(job, newStatus) {
    try {
      const result = await advanceStatus(job, newStatus);

      // The status change and the payment are separate things, and the status
      // one has already saved. A plain tick here used to be shown even when
      // the card was never charged, which is how jobs went uncollected
      // without anyone knowing. Say what actually happened — but keep it
      // reassuring, because the nightly sweep does pick these up and there is
      // nothing for the Wash Pro to do about it in the driveway.
      if (result?.capture && !result.capture.ok) {
        showToast(
          `✓ ${job.customer_name} → ${newStatus} · payment didn't go through ` +
          `yet — it'll be collected automatically.`,
          "warn", 6000
        );
      } else {
        showToast(`✓ ${job.customer_name} → ${newStatus}`);
      }
    } catch (err) {
      showToast(`Failed: ${err.message}`, "error");
    }
  }

  async function handleClaim(job) {
    if (!canClaim && !isSample) {
      showToast("Your account must be approved before claiming jobs.", "error");
      return;
    }
    try {
      await claimJob(job);
      showToast("🎉 Job claimed! It's now in your Confirmed jobs.");
    } catch (err) {
      showToast(err.message || "Could not claim — try again.", "error");
      throw err;
    }
  }

  return (
    <div className="app-shell">
      {/* ── Header ─────────────────────────────────────────────── */}
      <header className="pro-header">
        <div className="header-left">
          <button className="sidebar-toggle"
            onClick={() => setSidebar(v => !v)}
            aria-label="Toggle filters">
            {sidebarOpen ? "◀" : "▶"}
          </button>
          <div>
            <p className="eyebrow">Field Operations · JECS Quick Wash</p>
            <h1>Mobile Wash Pro</h1>
          </div>
        </div>

        <div className="header-right">
          {isSample && <span className="sample-badge">Sample Data</span>}
          {!canClaim && !isSample && (
            <span className="warn-badge" title="Complete onboarding to claim jobs">
              ⚠ Pending Approval
            </span>
          )}
          {claimableCount > 0 && (
            <span className="available-badge">⚡ {claimableCount} Available</span>
          )}
          <div className="user-chip">
            <span className="user-avatar">
              {(auth.profile?.full_name || auth.profile?.email || "?")[0].toUpperCase()}
            </span>
            <span className="user-name">
              {auth.profile?.full_name || auth.profile?.email}
            </span>
            <span className="user-role">
              {washPro?.worker_type === "independent_contractor" ? "Contractor" : auth.profile?.role}
            </span>
          </div>
          <button className="btn-refresh" onClick={reload} disabled={jobsLoading}
            title="Refresh">
            {jobsLoading ? "⟳" : "↻"}
            <span className="btn-refresh-label">&nbsp;Refresh</span>
          </button>
          <button className="btn-signout" onClick={auth.logout} title="Sign Out">
            ⏻
            <span className="btn-signout-label">&nbsp;Sign Out</span>
          </button>
        </div>
      </header>

      {/* ── Body ───────────────────────────────────────────────── */}
      <div className="map-workspace">
        {/* Backdrop — closes filter panel on mobile when tapped */}
        {sidebarOpen && (
          <div className="filter-backdrop"
            onClick={() => setSidebar(false)}
            aria-hidden="true"
          />
        )}

        {sidebarOpen && (
          <FilterPanel
            filters={filters}
            onChange={setFilters}
            jobCount={filtered.length}
            claimableCount={claimableCount}
            myJobsCount={myJobsCount}
          />
        )}

        <div className="map-panel">
          <div className="map-toolbar">
            <span className="toolbar-title">
              {jobsLoading
                ? "Loading jobs…"
                : `${claimableCount} available · ${myJobsCount} assigned`}
            </span>
            <div className="toolbar-right">
              <div className="view-toggle">
                <button type="button"
                  className={view === "map" ? "active" : ""}
                  onClick={() => setView("map")}>Map</button>
                <button type="button"
                  className={view === "day" ? "active" : ""}
                  onClick={() => setView("day")}>My Day</button>
                <button type="button"
                  className={view === "earnings" ? "active" : ""}
                  onClick={() => setView("earnings")}>Earnings</button>
              </div>
              {view === "map" && (
              <select
                value={filters.status}
                onChange={e => setFilters(f => ({ ...f, status: e.target.value }))}
                className="compact-filter">
                <option value="all">All Statuses</option>
                <option value="Pending">Pending (Claimable)</option>
                {["Requested","Confirmed","En Route","In Progress","Quality Check","Completed","Cancelled"]
                  .map(s => <option key={s} value={s}>{s}</option>)}
              </select>
              )}
            </div>
          </div>

          {/* The hook computed this and nothing showed it, so a load failure
              looked exactly like a quiet day. */}
          {error && (
            <div className="load-error-banner" role="alert">
              {error}
              <button type="button" onClick={reload}>Retry</button>
            </div>
          )}
          {view === "map" && unmappable.length > 0 && (
            <div className="unmappable-banner">
              <strong>{unmappable.length} job{unmappable.length === 1 ? "" : "s"} can't
              be put on the map</strong> — no coordinates saved for the address.
              <ul>
                {unmappable.map(j => (
                  <li key={j.appointment_id}>
                    {j.customer_name}
                    {j.formatted_address ? ` — ${j.formatted_address}` : ""}
                    {j.is_claimable ? " (new request)" : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {view === "map" ? (
          <MapContainer center={mapCenter} zoom={12} className="job-map">
            <TileLayer
              url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
              maxZoom={19}
              attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
            />
            <MapFitter jobs={filtered} />
            {filtered.filter(j => j.mappable).map(job => (
              <JobMarker
                key={job.appointment_id}
                job={job}
                onAdvance={handleAdvance}
                onClaim={handleClaim}
                isSample={isSample}
              />
            ))}
            {routePoints.length > 1 && (
              <Polyline
                positions={routePoints}
                color="#0284C7"
                weight={3}
                opacity={0.7}
                dashArray="8 10"
              />
            )}
          </MapContainer>
          ) : view === "day" ? (
            <DayPlan
              session={auth.session}
              onClaim={handleClaim}
              canClaim={canClaim || isSample}
            />
          ) : (
            <Earnings session={auth.session} />
          )}

          {view === "map" && <MetricsStrip jobs={jobs} lastUpdated={lastUpdated} />}
        </div>
      </div>

      {toast && (
        <div className={`toast toast-${toast.type}`}>{toast.msg}</div>
      )}
    </div>
  );
}

// ── Root App — handles auth gating ───────────────────────────────────────────
export default function App() {
  const auth = useAuth();

  // Restoring saved session
  if (auth.loading) return <Splash message="Restoring session…" />;

  // Not logged in — show login screen
  if (!auth.isAuthenticated) {
    return (
      <LoginScreen
        onLogin={auth.login}
        loading={auth.loading}
        error={auth.error}
      />
    );
  }

  // Authenticated — show map
  return <MapView auth={auth} />;
}
