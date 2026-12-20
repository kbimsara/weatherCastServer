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
        color: isSelected ? "#38bdf8" : "#e2e8f0",
        weight: isSelected ? 3 : 1.5,
        fillColor: isSelected ? "#0284c7" : "#475569",
        fillOpacity: isSelected ? 0.95 : 0.85,
      });

      marker.bindTooltip(
        `<div style="font-size:12px;line-height:1.35">
          <strong>${district.name}</strong><br/>
          <span style="color:#94a3b8">${district.province} · ${district.region}</span>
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
    <div className="flex h-full flex-col rounded-2xl border border-slate-800/90 bg-slate-900/75 p-4 sm:p-5">
      <div className="mb-3 flex items-center justify-between">
        <div>
          <h2 className="text-base font-semibold text-white">Sri Lanka District Map</h2>
          <p className="text-xs text-slate-400">
            Click any district marker to load its 24-hour forecast
          </p>
        </div>
        <span className="rounded-full border border-slate-700 bg-slate-950/70 px-2.5 py-0.5 text-xs text-slate-300">
          {districts.length} districts
        </span>
      </div>
      <div
        ref={containerRef}
        className="h-[420px] w-full flex-1 overflow-hidden rounded-xl border border-slate-800 lg:min-h-[470px]"
        aria-label="Interactive Sri Lanka District Weather Map"
      />
    </div>
  );
}
