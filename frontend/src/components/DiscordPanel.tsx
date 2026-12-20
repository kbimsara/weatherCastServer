"use client";

import { useState } from "react";
import { BellRing, CheckCircle2, ChevronDown, ChevronUp, Send, AlertCircle } from "lucide-react";
import { sendDiscordForecast, sendDiscordTest } from "@/lib/api";
import type { District } from "@/lib/types";

interface DiscordPanelProps {
  token: string;
  username: string;
  selectedDistrict: District | undefined;
  onAuthExpired?: () => void;
}

type StatusState =
  | { kind: "idle" }
  | { kind: "success"; text: string }
  | { kind: "error"; text: string };

export function DiscordPanel({
  token,
  username,
  selectedDistrict,
  onAuthExpired,
}: DiscordPanelProps) {
  const [expanded, setExpanded] = useState(true);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [sendingAction, setSendingAction] = useState<"test" | "forecast" | null>(null);
  const [status, setStatus] = useState<StatusState>({ kind: "idle" });

  async function handleTestPing() {
    setSendingAction("test");
    setStatus({ kind: "idle" });
    try {
      const res = await sendDiscordTest(token, webhookUrl);
      setStatus({
        kind: "success",
        text: res.message || "Discord test ping delivered successfully.",
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to send test ping";
      if (message.startsWith("401")) {
        onAuthExpired?.();
      }
      setStatus({ kind: "error", text: message });
    } finally {
      setSendingAction(null);
    }
  }

  async function handleSendForecast() {
    if (!selectedDistrict) return;
    setSendingAction("forecast");
    setStatus({ kind: "idle" });
    try {
      const res = await sendDiscordForecast(token, selectedDistrict.slug, webhookUrl);
      const alertSuffix =
        typeof res.alerts_included === "number"
          ? ` (${res.alerts_included} alert${res.alerts_included === 1 ? "" : "s"} included)`
          : "";
      setStatus({
        kind: "success",
        text:
          res.message ||
          `24h Weather Report for ${selectedDistrict.name} sent to Discord${alertSuffix}.`,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to send forecast report";
      if (message.startsWith("401")) {
        onAuthExpired?.();
      }
      setStatus({ kind: "error", text: message });
    } finally {
      setSendingAction(null);
    }
  }

  return (
    <section
      aria-label="Discord Notifications"
      className="rounded-2xl border border-indigo-500/30 bg-slate-900/80 p-4 shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-indigo-500/15 ring-1 ring-indigo-400/30">
            <BellRing className="h-4 w-4 text-indigo-400" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-white">Discord Notify</h2>
            <p className="text-xs text-slate-400">
              Signed in as <span className="font-medium text-indigo-300">{username}</span>
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950/70 px-2.5 py-1 text-xs font-medium text-slate-300 transition hover:text-white"
        >
          {expanded ? (
            <>
              Hide <ChevronUp className="h-3.5 w-3.5" />
            </>
          ) : (
            <>
              Open <ChevronDown className="h-3.5 w-3.5" />
            </>
          )}
        </button>
      </div>

      {expanded && (
        <div className="mt-3.5 flex flex-col gap-3 border-t border-slate-800/80 pt-3.5">
          <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center">
            <div className="flex-1">
              <label htmlFor="discord-webhook-override" className="sr-only">
                Optional Discord Webhook URL Override
              </label>
              <input
                id="discord-webhook-override"
                type="url"
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                placeholder="Optional Discord Webhook URL override (leave blank for server default)"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-xs text-slate-100 placeholder-slate-500 outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/25"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleTestPing}
                disabled={sendingAction !== null}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-xs font-medium text-slate-200 transition hover:border-indigo-500/60 hover:text-white disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5 text-indigo-400" />
                {sendingAction === "test" ? "Pinging..." : "Test Ping"}
              </button>

              <button
                type="button"
                onClick={handleSendForecast}
                disabled={sendingAction !== null || !selectedDistrict}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-500 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-indigo-400 disabled:opacity-50"
              >
                <BellRing className="h-3.5 w-3.5" />
                {sendingAction === "forecast"
                  ? "Sending..."
                  : `Send ${selectedDistrict?.name ?? "District"} 24h Report`}
              </button>
            </div>
          </div>

          {status.kind !== "idle" && (
            <div
              role="status"
              className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs ${
                status.kind === "success"
                  ? "border-emerald-500/40 bg-emerald-950/35 text-emerald-200"
                  : "border-rose-500/40 bg-rose-950/35 text-rose-200"
              }`}
            >
              {status.kind === "success" ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
              ) : (
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
              )}
              <span>{status.text}</span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
