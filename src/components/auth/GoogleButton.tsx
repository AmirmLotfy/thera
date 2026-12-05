import * as React from "react";
import { useAuth } from "@/lib/auth";
import { useNavigate } from "@tanstack/react-router";
import { consumePostLoginRedirect, savePostLoginRedirect } from "@/lib/auth-redirect";

export function GoogleButton({ label = "Continue with Google", redirectTo }: { label?: string; redirectTo?: string }) {
  const { signInWithGoogle, configured, effectiveRole } = useAuth();
  const nav = useNavigate();
  const [loading, setLoading] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);

  async function handle() {
    setErr(null);
    if (!configured) { setErr("Connect Firebase to enable Google sign-in."); return; }
    // Persist the intended destination so it survives a full-page redirect
    // (the popup→redirect fallback navigates away and back).
    if (redirectTo) savePostLoginRedirect(redirectTo);
    setLoading(true);
    try {
      await signInWithGoogle();
      const stored = consumePostLoginRedirect();
      if (stored.startsWith("/book/") || (stored !== "/auth/role" && stored.startsWith("/"))) {
        window.location.assign(stored);
        return;
      }
      if (effectiveRole) {
        void nav({ to: "/dashboard/$role", params: { role: effectiveRole } });
        return;
      }
      void nav({ to: "/auth/role" });
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Google sign-in failed");
    } finally { setLoading(false); }
  }

  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={handle}
        disabled={loading}
        className="flex w-full items-center justify-center gap-3 rounded-full border border-border bg-background px-5 py-3 text-sm font-semibold text-foreground transition-colors hover:bg-muted disabled:opacity-60"
      >
        <GoogleIcon />
        {loading ? "Opening Google…" : label}
      </button>
      {err && <p className="text-xs text-destructive">{err}</p>}
    </div>
  );
}

function GoogleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden>
      <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.49h4.84a4.14 4.14 0 0 1-1.79 2.71v2.26h2.9c1.7-1.56 2.69-3.87 2.69-6.62Z"/>
      <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.9-2.26c-.8.54-1.83.86-3.06.86-2.35 0-4.34-1.59-5.05-3.72H.95v2.33A9 9 0 0 0 9 18Z"/>
      <path fill="#FBBC05" d="M3.95 10.7A5.41 5.41 0 0 1 3.66 9c0-.59.1-1.16.29-1.7V4.97H.95A8.99 8.99 0 0 0 0 9c0 1.45.35 2.82.95 4.03l3-2.33Z"/>
      <path fill="#EA4335" d="M9 3.58c1.32 0 2.5.46 3.44 1.35l2.58-2.58A8.97 8.97 0 0 0 9 0 9 9 0 0 0 .95 4.97l3 2.33C4.66 5.17 6.65 3.58 9 3.58Z"/>
    </svg>
  );
}
