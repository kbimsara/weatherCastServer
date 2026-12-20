"use client";

import { useState, type FormEvent } from "react";
import { Lock, LogIn, X } from "lucide-react";
import { loginUser } from "@/lib/api";
import type { AuthLoginResponse } from "@/lib/types";

interface LoginModalProps {
  open: boolean;
  onClose: () => void;
  onSuccess: (auth: AuthLoginResponse) => void;
}

export function LoginModal({ open, onClose, onSuccess }: LoginModalProps) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!username.trim() || !password) {
      setError("Please enter both username and password.");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const auth = await loginUser(username.trim(), password);
      setPassword("");
      onSuccess(auth);
      onClose();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Sign in failed";
      setError(message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="login-modal-title"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm rounded-xl border border-emerald-500/40 bg-zinc-950 p-5 shadow-[0_0_32px_rgba(16,185,129,0.18)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-500/15 ring-1 ring-emerald-400/40">
              <Lock className="h-4 w-4 text-emerald-400" />
            </div>
            <div>
              <h2
                id="login-modal-title"
                className="font-mono text-sm font-semibold uppercase tracking-wide text-emerald-300"
              >
                &gt; ADMIN_AUTH
              </h2>
              <p className="text-xs text-zinc-400">
                Unlock Discord city &amp; hourly alerts
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close sign in modal"
            className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-emerald-500/10 hover:text-emerald-300"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3.5">
          <div>
            <label
              htmlFor="auth-username"
              className="mb-1 block font-mono text-xs font-medium text-emerald-300/90"
            >
              USERNAME
            </label>
            <input
              id="auth-username"
              type="text"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="admin"
              className="w-full rounded-lg border border-emerald-500/30 bg-black px-3.5 py-2 font-mono text-sm text-emerald-100 placeholder-zinc-600 outline-none transition focus:border-emerald-400 focus:ring-2 focus:ring-emerald-500/20"
              required
            />
          </div>

          <div>
            <label
              htmlFor="auth-password"
              className="mb-1 block font-mono text-xs font-medium text-emerald-300/90"
            >
              PASSWORD
            </label>
            <input
              id="auth-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              className="w-full rounded-lg border border-emerald-500/30 bg-black px-3.5 py-2 font-mono text-sm text-emerald-100 placeholder-zinc-600 outline-none transition focus:border-emerald-400 focus:ring-2 focus:ring-emerald-500/20"
              required
            />
          </div>

          {error && (
            <p className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-3 py-2 font-mono text-xs text-rose-200">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-800 bg-black px-3.5 py-2 font-mono text-xs font-medium text-zinc-400 transition hover:text-white"
            >
              CANCEL
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-2 font-mono text-xs font-bold text-black transition hover:bg-emerald-400 disabled:opacity-50"
            >
              <LogIn className="h-3.5 w-3.5" />
              {submitting ? "AUTH..." : "SIGN_IN"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
