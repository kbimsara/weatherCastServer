"use client";

import { useEffect, useRef } from "react";
import L from "leaflet";
import type { District } from "@/lib/types";

interface SriLankaMapProps {
  districts: District[];
  selectedSlug: string;
  onSelectDistrict: (slug: string) => void;
}

export default function SriLankaMap({
  districts,
  selectedSlug,
  onSelectDistrict,
}: SriLankaMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layerGroupRef = useRef<L.LayerGroup | null>(null);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: [7.8731, 80.7718],
      zoom: 7,
      minZoom: 6,
      maxZoom: 11,
      zoomControl: true,
      scrollWheelZoom: false,
    });

    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap contributors",
      maxZoom: 18,
    }).addTo(map);

    layerGroupRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    return () => {
      map.remove();
      mapRef.current = null;
      layerGroupRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const layerGroup = layerGroupRef.current;
    if (!map || !layerGroup) return;

    layerGroup.clearLayers();

    districts.forEach((district) => {
      const isSelected = district.slug === selectedSlug;

      const marker = L.circleMarker([district.latitude, district.longitude], {
        radius: isSelected ? 10 : 6.5,
        color: isSelected ? "#a3e635" : "#34d399",
        weight: isSelected ? 3 : 1.5,
        fillColor: isSelected ? "#22c55e" : "#065f46",
        fillOpacity: isSelected ? 0.95 : 0.85,
      });

      marker.bindTooltip(
        `<div style="font-size:12px;line-height:1.35">
          <strong style="color:#4ade80">${district.name}</strong><br/>
          <span style="color:#a7f3d0">${district.province} · ${district.region}</span>
        </div>`,
        { direction: "top", offset: [0, -8] }
      );

      marker.on("click", () => {
        onSelectDistrict(district.slug);
      });

      marker.addTo(layerGroup);

      if (isSelected) {
        marker.bringToFront();
      }
    });
  }, [districts, selectedSlug, onSelectDistrict]);

  return (
    <div className="flex h-full flex-col rounded-xl border border-emerald-500/25 bg-zinc-950/90 p-4 shadow-[0_0_24px_rgba(16,185,129,0.05)] sm:p-5">
      <div className="mb-3 flex items-center justify-between">
        <div>
          <h2 className="font-mono text-sm font-semibold uppercase tracking-wide text-emerald-300">
            &gt; RADAR_GRID // SRI_LANKA
          </h2>
          <p className="mt-0.5 text-xs text-zinc-400">
            Select any district node to load 24h telemetry
          </p>
        </div>
        <span className="rounded border border-emerald-500/35 bg-black px-2.5 py-0.5 font-mono text-xs text-emerald-300">
          {districts.length} NODES
        </span>
      </div>
      <div
        ref={containerRef}
        className="h-[420px] w-full flex-1 overflow-hidden rounded-lg border border-emerald-500/25 lg:min-h-[470px]"
        aria-label="Interactive Sri Lanka District Weather Map"
      />
    </div>
  );
}
