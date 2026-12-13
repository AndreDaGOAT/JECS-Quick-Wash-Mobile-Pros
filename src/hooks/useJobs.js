import { useState, useEffect, useCallback } from "react";
import {
  fetchPendingRequests,
  fetchMyJobs,
  fetchWashProProfile,
  advanceJobStatus,
  claimServiceRequest,
  SAMPLE_JOBS,
} from "../lib/supabase";

export function useJobs(session, profile) {
  const [jobs, setJobs]           = useState([]);
  const [washPro, setWashPro]     = useState(null);  // wash_pro_profiles row
  const [loading, setLoading]     = useState(true);
  const [isSample, setIsSample]   = useState(false);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [error, setError]         = useState(null);

  const accessToken = session?.access_token;
  const profileId   = profile?.id || session?.user?.id;

  // ── Load wash pro profile + all jobs ─────────────────────────────────────
  const load = useCallback(async () => {
    if (!accessToken || !profileId) return;
    setLoading(true);
    setError(null);

    try {
      // 1. Fetch the tech's wash_pro_profiles row
      const wp = await fetchWashProProfile(profileId, accessToken);
      setWashPro(wp);

      // 2. Fetch claimable pending requests + tech's own jobs in parallel.
      //
      // These used to be .catch(() => []), which turned any failure — the RPC
      // missing, a permission change, a dropped connection — into "no new
      // requests". A Wash Pro cannot tell the difference between no work and
      // a broken app, so the failures are kept and reported instead.
      const [pendingRes, myJobsRes] = await Promise.allSettled([
        fetchPendingRequests(accessToken),
        wp?.wash_pro_id
          ? fetchMyJobs(wp.wash_pro_id, profileId, accessToken)
          : Promise.resolve([]),
      ]);

      const pending = pendingRes.status === "fulfilled" ? pendingRes.value : [];
      const myJobs  = myJobsRes.status  === "fulfilled" ? myJobsRes.value  : [];

      const failures = [];
      if (pendingRes.status === "rejected") {
        console.error("[JECS] New requests failed to load:", pendingRes.reason);
        failures.push("new requests");
      }
      if (myJobsRes.status === "rejected") {
        console.error("[JECS] Assigned jobs failed to load:", myJobsRes.reason);
        failures.push("your assigned jobs");
      }

      // Merge — pending requests shown on map with "Claim" CTA
      // Tech's jobs shown with status advancement buttons
      // Deduplicate by appointment_id in case a job appears in both
      const seen = new Set();
      const merged = [...pending, ...myJobs].filter(j => {
        if (seen.has(j.appointment_id)) return false;
        seen.add(j.appointment_id);
        return true;
      });

      // Sample data used to fill in whenever the list came back empty, so a
      // Wash Pro with a loading failure saw invented jobs with a small badge.
      // Now it only stands in for an account that has no Wash Pro record at
      // all — a genuine first-run demo. A real Pro with nothing on today sees
      // an honest empty screen, and a Pro whose data failed sees the failure.
      if (merged.length > 0) {
        setJobs(merged);
        setIsSample(false);
        setError(failures.length
          ? `Couldn't load ${failures.join(" or ")}. Pull to refresh.`
          : null);
      } else if (failures.length) {
        setJobs([]);
        setIsSample(false);
        setError(`Couldn't load ${failures.join(" or ")}. ` +
                 `This is a problem loading them, not an empty schedule. ` +
                 `Pull to refresh, and tell dispatch if it keeps happening.`);
      } else if (!wp?.wash_pro_id) {
        setJobs(SAMPLE_JOBS);
        setIsSample(true);
      } else {
        setJobs([]);
        setIsSample(false);
      }
    } catch (err) {
      // Reaching here means even the Wash Pro profile would not load, so
      // nothing on screen can be trusted. Showing sample jobs here was the
      // most misleading case of all: it looked like a working app.
      console.error("[JECS] Job load failed:", err.message);
      setJobs([]);
      setIsSample(false);
      setError(`Couldn't load your jobs: ${err.message}. Pull to refresh.`);
    } finally {
      setLoading(false);
      setLastUpdated(new Date());
    }
  }, [accessToken, profileId]);

  useEffect(() => { load(); }, [load]);

  // ── Claim a pending service request ──────────────────────────────────────
  const claimJob = useCallback(async (job) => {
    if (isSample) {
      // Simulate claim in sample mode
      setJobs(prev => prev.map(j =>
        j.appointment_id === job.appointment_id
          ? { ...j, appointment_status: "Assigned", is_claimable: false,
              customer_name: "Claimed — " + j.customer_name }
          : j
      ));
      return { claimed: true };
    }

    const result = await claimServiceRequest(job.request_id, accessToken);
    // Reload to get fresh state — removes request from pending, adds to my jobs
    await load();
    return result;
  }, [isSample, accessToken, load]);

  // ── Advance appointment status ────────────────────────────────────────────
  const advanceStatus = useCallback(async (job, newStatus) => {
    // Optimistic update
    setJobs(prev => prev.map(j =>
      j.appointment_id === job.appointment_id
        ? { ...j, appointment_status: newStatus }
        : j
    ));

    if (isSample) return { capture: null };

    try {
      // Carries { capture } back to the caller. The status change and the
      // payment capture can succeed independently, so the caller needs to
      // know which happened rather than assuming a tick means both.
      const result = await advanceJobStatus(job, newStatus, accessToken);
      setLastUpdated(new Date());
      return result;
    } catch (err) {
      // Revert on failure
      setJobs(prev => prev.map(j =>
        j.appointment_id === job.appointment_id
          ? { ...j, appointment_status: job.appointment_status }
          : j
      ));
      throw err;
    }
  }, [isSample, accessToken]);

  return {
    jobs, washPro, loading, isSample,
    lastUpdated, error,
    reload: load,
    claimJob,
    advanceStatus,
  };
}
