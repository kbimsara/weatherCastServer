"use client";

import { useEffect, useState } from "react";
import {
  AlertCircle,
  BellRing,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Save,
  Send,
} from "lucide-react";
import {
  fetchNotificationSettings,
  saveNotificationSettings,
  sendDiscordForecast,
  sendDiscordNextHour,
  sendDiscordTest,
} from "@/lib/api";
import type { District } from "@/lib/types";

interface DiscordPanelProps {
  token: string;
  username: string;
  districts: District[];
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
  districts,
  selectedDistrict,
  onAuthExpired,
}: DiscordPanelProps) {
  const [expanded, setExpanded] = useState(true);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [notifyCitySlug, setNotifyCitySlug] = useState<string>(
    selectedDistrict?.slug ?? "kalutara"
  );
  const [hourlyEnabled, setHourlyEnabled] = useState<boolean>(true);
  const [lastSentAt, setLastSentAt] = useState<string | null>(null);
  const [sendingAction, setSendingAction] = useState<
    "test" | "forecast" | "next_hour" | "save" | null
  >(null);
  const [status, setStatus] = useState<StatusState>({ kind: "idle" });

  useEffect(() => {
    const controller = new AbortController();
    fetchNotificationSettings(token, controller.signal)
      .then((cfg) => {
        if (cfg.district_slug) {
          setNotifyCitySlug(cfg.district_slug);
        }
        setHourlyEnabled(cfg.hourly_enabled);
        setLastSentAt(cfg.last_hourly_sent_at);
      })
      .catch(() => {
        // Keep defaults if settings endpoint is unavailable
      });
    return () => controller.abort();
  }, [token]);

  const handleError = (err: unknown, fallbackMsg: string) => {
    const message = err instanceof Error ? err.message : fallbackMsg;
    if (message.startsWith("401")) {
      onAuthExpired?.();
    }
    setStatus({ kind: "error", text: message });
  };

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
      handleError(err, "Failed to send test ping");
    } finally {
      setSendingAction(null);
    }
  }

  async function handleSendForecast() {
    const targetSlug = notifyCitySlug || selectedDistrict?.slug;
    if (!targetSlug) return;
    setSendingAction("forecast");
    setStatus({ kind: "idle" });
    try {
      const res = await sendDiscordForecast(token, targetSlug, webhookUrl);
      const cityName =
        districts.find((d) => d.slug === targetSlug)?.name ?? targetSlug;
      const alertSuffix =
        typeof res.alerts_included === "number"
          ? ` (${res.alerts_included} alert${res.alerts_included === 1 ? "" : "s"} included)`
          : "";
      setStatus({
        kind: "success",
        text:
          res.message ||
          `24h Weather Report for ${cityName} sent to Discord${alertSuffix}.`,
      });
    } catch (err: unknown) {
      handleError(err, "Failed to send forecast report");
    } finally {
      setSendingAction(null);
    }
  }

  async function handleSendNextHour() {
    const targetSlug = notifyCitySlug || selectedDistrict?.slug;
    if (!targetSlug) return;
    setSendingAction("next_hour");
    setStatus({ kind: "idle" });
    try {
      const res = await sendDiscordNextHour(token, targetSlug, webhookUrl);
      const cityName =
        districts.find((d) => d.slug === targetSlug)?.name ?? targetSlug;
      setStatus({
        kind: "success",
        text: `Next-hour possibility for ${cityName} (${res.hour_label ?? "upcoming"}, ${res.rain_probability ?? 0}% rain) sent to Discord.`,
      });
    } catch (err: unknown) {
      handleError(err, "Failed to send next-hour notification");
    } finally {
      setSendingAction(null);
    }
  }

  async function handleSaveCitySchedule() {
    setSendingAction("save");
    setStatus({ kind: "idle" });
    try {
      const res = await saveNotificationSettings(token, {
        district_slug: notifyCitySlug,
        hourly_enabled: hourlyEnabled,
        webhook_url: webhookUrl,
        send_now: hourlyEnabled,
      });
      setLastSentAt(res.last_hourly_sent_at);
      const cityName =
        districts.find((d) => d.slug === res.district_slug)?.name ??
        res.district_slug;
      setStatus({
        kind: "success",
        text: res.hourly_enabled
          ? `Saved ${cityName} for hourly next-hour Discord updates (and sent an immediate update).`
          : `Saved ${cityName} preferences (hourly auto-updates paused).`,
      });
    } catch (err: unknown) {
      handleError(err, "Failed to save notification settings");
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
            <h2 className="text-sm font-semibold text-white">
              Discord Notify &amp; Hourly City Alerts
            </h2>
            <p className="text-xs text-slate-400">
              Signed in as <span className="font-medium text-indigo-300">{username}</span>
              {lastSentAt && (
                <span className="ml-2 text-slate-500">
                  · Last hourly sent:{" "}
                  {new Date(lastSentAt).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </span>
              )}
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
          {/* City Setup & Hourly Schedule Row */}
          <div className="flex flex-col gap-2.5 rounded-xl border border-slate-800 bg-slate-950/60 p-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2">
                <label
                  htmlFor="notify-city-select"
                  className="text-xs font-medium text-slate-300"
                >
                  Alert City:
                </label>
                <select
                  id="notify-city-select"
                  value={notifyCitySlug}
                  onChange={(e) => setNotifyCitySlug(e.target.value)}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-100 outline-none focus:border-indigo-500"
                >
                  {districts.map((d) => (
                    <option key={d.slug} value={d.slug}>
                      {d.name} ({d.province})
                    </option>
                  ))}
                </select>
              </div>

              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-200">
                <input
                  type="checkbox"
                  checked={hourlyEnabled}
                  onChange={(e) => setHourlyEnabled(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-600 bg-slate-900 text-indigo-500 focus:ring-indigo-500"
                />
                <span>Send next-hour weather possibility every hour</span>
              </label>
            </div>

            <button
              type="button"
              onClick={handleSaveCitySchedule}
              disabled={sendingAction !== null}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {sendingAction === "save" ? "Saving..." : "Save City & Hourly Schedule"}
            </button>
          </div>

          {/* Manual Trigger & Webhook Override Row */}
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
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-medium text-slate-200 transition hover:border-indigo-500/60 hover:text-white disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5 text-indigo-400" />
                {sendingAction === "test" ? "Pinging..." : "Test Ping"}
              </button>

              <button
                type="button"
                onClick={handleSendNextHour}
                disabled={sendingAction !== null}
                className="inline-flex items-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-950/40 px-3 py-2 text-xs font-semibold text-sky-200 transition hover:border-sky-400 hover:text-white disabled:opacity-50"
              >
                <Clock className="h-3.5 w-3.5 text-sky-400" />
                {sendingAction === "next_hour" ? "Sending..." : "Next-Hour Possibility"}
              </button>

              <button
                type="button"
                onClick={handleSendForecast}
                disabled={sendingAction !== null}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-500 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-indigo-400 disabled:opacity-50"
              >
                <BellRing className="h-3.5 w-3.5" />
                {sendingAction === "forecast" ? "Sending..." : "Send 24h Report"}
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
