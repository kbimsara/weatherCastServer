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
      className="rounded-xl border border-emerald-500/35 bg-zinc-950/95 p-4 shadow-[0_0_24px_rgba(16,185,129,0.08)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 ring-1 ring-emerald-400/40">
            <BellRing className="h-4 w-4 text-emerald-400" />
          </div>
          <div>
            <h2 className="font-mono text-sm font-semibold uppercase tracking-wide text-emerald-300">
              &gt; DISCORD_NOTIFY // HOURLY_CITY_ALERTS
            </h2>
            <p className="font-mono text-[11px] text-zinc-400">
              AUTH: <span className="text-lime-400">{username}</span>
              {lastSentAt && (
                <span className="ml-2 text-zinc-500">
                  · LAST_HOURLY:{" "}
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
          className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-black px-2.5 py-1 font-mono text-xs font-medium text-emerald-300 transition hover:border-emerald-400"
        >
          {expanded ? (
            <>
              HIDE <ChevronUp className="h-3.5 w-3.5" />
            </>
          ) : (
            <>
              OPEN <ChevronDown className="h-3.5 w-3.5" />
            </>
          )}
        </button>
      </div>

      {expanded && (
        <div className="mt-3.5 flex flex-col gap-3 border-t border-emerald-500/20 pt-3.5">
          {/* City Setup & Hourly Schedule Row */}
          <div className="flex flex-col gap-2.5 rounded-lg border border-emerald-500/20 bg-black/80 p-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2">
                <label
                  htmlFor="notify-city-select"
                  className="font-mono text-xs font-medium text-emerald-300"
                >
                  CITY:
                </label>
                <select
                  id="notify-city-select"
                  value={notifyCitySlug}
                  onChange={(e) => setNotifyCitySlug(e.target.value)}
                  className="rounded-lg border border-emerald-500/35 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs font-medium text-emerald-100 outline-none focus:border-emerald-400"
                >
                  {districts.map((d) => (
                    <option key={d.slug} value={d.slug}>
                      {d.name} ({d.province})
                    </option>
                  ))}
                </select>
              </div>

              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-zinc-200">
                <input
                  type="checkbox"
                  checked={hourlyEnabled}
                  onChange={(e) => setHourlyEnabled(e.target.checked)}
                  className="h-4 w-4 rounded border-emerald-500/40 bg-black text-emerald-500 focus:ring-emerald-500"
                />
                <span>Send next-hour weather possibility every hour</span>
              </label>
            </div>

            <button
              type="button"
              onClick={handleSaveCitySchedule}
              disabled={sendingAction !== null}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 font-mono text-xs font-bold text-black transition hover:bg-emerald-400 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {sendingAction === "save" ? "SAVING..." : "SAVE_CITY_SCHEDULE"}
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
                placeholder="Optional webhook URL override (leave blank for server default)"
                className="w-full rounded-lg border border-emerald-500/25 bg-black px-3.5 py-2 font-mono text-xs text-emerald-100 placeholder-zinc-600 outline-none transition focus:border-emerald-400 focus:ring-2 focus:ring-emerald-500/20"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleTestPing}
                disabled={sendingAction !== null}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-black px-3 py-2 font-mono text-xs font-medium text-emerald-300 transition hover:border-emerald-400 disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                {sendingAction === "test" ? "PINGING..." : "TEST_PING"}
              </button>

              <button
                type="button"
                onClick={handleSendNextHour}
                disabled={sendingAction !== null}
                className="inline-flex items-center gap-1.5 rounded-lg border border-lime-400/40 bg-lime-950/30 px-3 py-2 font-mono text-xs font-semibold text-lime-300 transition hover:border-lime-400 disabled:opacity-50"
              >
                <Clock className="h-3.5 w-3.5" />
                {sendingAction === "next_hour" ? "SENDING..." : "NEXT_HOUR_NOW"}
              </button>

              <button
                type="button"
                onClick={handleSendForecast}
                disabled={sendingAction !== null}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/50 bg-emerald-950/40 px-3.5 py-2 font-mono text-xs font-semibold text-emerald-200 transition hover:border-emerald-300 disabled:opacity-50"
              >
                <BellRing className="h-3.5 w-3.5" />
                {sendingAction === "forecast" ? "SENDING..." : "SEND_24H_REPORT"}
              </button>
            </div>
          </div>

          {status.kind !== "idle" && (
            <div
              role="status"
              className={`flex items-center gap-2 rounded-lg border px-3 py-2 font-mono text-xs ${
                status.kind === "success"
                  ? "border-emerald-500/40 bg-emerald-950/30 text-emerald-200"
                  : "border-rose-500/40 bg-rose-950/30 text-rose-200"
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
