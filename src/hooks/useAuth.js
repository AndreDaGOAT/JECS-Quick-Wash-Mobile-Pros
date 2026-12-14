import { useState, useEffect, useCallback, useRef } from "react";
import {
  signIn, signOut, fetchProfile, refreshSession,
  getSavedSession, saveSession, clearSession,
} from "../lib/auth";

// Seconds until a Supabase access token expires (negative once it has).
function secondsLeft(accessToken) {
  try {
    const payload = JSON.parse(atob(accessToken.split(".")[1]));
    return payload.exp ? payload.exp - Date.now() / 1000 : Infinity;
  } catch (_) {
    return -1;   // unreadable token: treat as expired
  }
}

// Refresh this long before expiry. Phones pause timers while locked, so the
// wake-up check below matters as much as the timer.
const REFRESH_MARGIN_S = 5 * 60;

export function useAuth() {
  const [session,  setSession]  = useState(null);   // Supabase auth session
  const [profile,  setProfile]  = useState(null);   // profiles table row
  const [loading,  setLoading]  = useState(true);   // initial session restore
  const [error,    setError]    = useState("");

  // ── Restore session on mount ──────────────────────────────────────────────
  useEffect(() => {
    (async () => {
      const saved = getSavedSession();
      if (saved?.access_token && saved?.user?.id) {
        try {
          // Check if token is expired (Supabase JWT has exp claim in seconds)
          const payload = JSON.parse(atob(saved.access_token.split(".")[1]));
          const isExpired = payload.exp && payload.exp * 1000 < Date.now();

          let activeSession = saved;

          if (isExpired && saved.refresh_token) {
            // Attempt silent refresh using the refresh token
            const refreshed = await refreshSession(saved.refresh_token);
            if (refreshed?.access_token) {
              saveSession(refreshed);
              activeSession = refreshed;
            } else {
              // Refresh failed — force re-login
              clearSession();
              setLoading(false);
              return;
            }
          } else if (isExpired) {
            // No refresh token — force re-login
            clearSession();
            setLoading(false);
            return;
          }

          const prof = await fetchProfile(activeSession.user.id, activeSession.access_token);
          setSession(activeSession);
          setProfile(prof);
        } catch (err) {
          // Session expired or role changed — clear it
          clearSession();
        }
      }
      setLoading(false);
    })();
  }, []);

  // ── Keep the session alive while the app is open ──────────────────────────
  // The token used to be refreshed only when the app first loaded. Supabase
  // tokens last about an hour, and a Wash Pro keeps the app open in Safari all
  // day — so after an hour every call was made with a dead token.
  const refreshing = useRef(false);

  const refreshNow = useCallback(async () => {
    const current = getSavedSession();
    if (!current?.refresh_token || refreshing.current) return;
    refreshing.current = true;
    try {
      const refreshed = await refreshSession(current.refresh_token);
      if (refreshed?.access_token) {
        saveSession(refreshed);
        setSession(refreshed);          // useJobs reloads with the new token
      } else {
        // Refresh token revoked or expired: only a fresh sign-in can fix it.
        clearSession();
        setSession(null);
        setProfile(null);
        setError("Your session ended. Please sign in again.");
      }
    } finally {
      refreshing.current = false;
    }
  }, []);

  // Timer: refresh a few minutes before the token runs out.
  useEffect(() => {
    if (!session?.access_token) return;
    const wait = Math.max(secondsLeft(session.access_token) - REFRESH_MARGIN_S, 10);
    const t = setTimeout(refreshNow, wait * 1000);
    return () => clearTimeout(t);
  }, [session?.access_token, refreshNow]);

  // Wake-up: a locked phone freezes the timer, so check whenever the app
  // comes back to the foreground.
  useEffect(() => {
    if (!session?.access_token) return;
    const check = () => {
      if (document.visibilityState === "visible" &&
          secondsLeft(session.access_token) < REFRESH_MARGIN_S) {
        refreshNow();
      }
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
    };
  }, [session?.access_token, refreshNow]);

  // ── Login ─────────────────────────────────────────────────────────────────
  const login = useCallback(async (email, password) => {
    setError("");
    setLoading(true);
    try {
      const sess = await signIn(email, password);
      const prof = await fetchProfile(sess.user.id, sess.access_token);
      saveSession(sess);
      setSession(sess);
      setProfile(prof);
    } catch (err) {
      setError(err.message || "Login failed.");
      throw err;
    } finally {
      setLoading(false);
    }
  }, []);

  // ── Logout ────────────────────────────────────────────────────────────────
  const logout = useCallback(async () => {
    if (session?.access_token) {
      try { await signOut(session.access_token); } catch (_) {}
    }
    clearSession();
    setSession(null);
    setProfile(null);
    setError("");
  }, [session]);

  return {
    session,
    profile,
    loading,
    error,
    isAuthenticated: !!session && !!profile,
    login,
    logout,
  };
}
