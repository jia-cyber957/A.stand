import { useSyncExternalStore } from "react";
import { api } from "../../../core/ui-runtime.js";
import type { PluginRecord } from "./plugin-model";

export interface PluginDataSnapshot {
  rows: PluginRecord[] | null;
  error: string;
  busy: boolean;
  version: number;
}

let rows: PluginRecord[] | null = null;
let error = "";
let busy = false;
let snapshotVersion = 0;
let inFlight: Promise<void> | null = null;
let queuedReload = false;
let snapshot: PluginDataSnapshot = { rows: null, error: "", busy: false, version: 0 };
const listeners = new Set<() => void>();

function publish(): void {
  snapshot = { rows, error, busy, version: ++snapshotVersion };
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getSnapshot(): PluginDataSnapshot {
  return snapshot;
}

export function usePluginData(): PluginDataSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function findPlugin(id: string | undefined): PluginRecord | undefined {
  if (!id) return undefined;
  return rows?.find((plugin) => plugin.id === id);
}

export function setPluginBusy(next: boolean): void {
  if (busy === next) return;
  busy = next;
  publish();
}

export function isPluginBusy(): boolean {
  return busy;
}

/** Serialized GET /api/plugins loader: concurrent forced refreshes queue behind the in-flight request. */
export function refreshPlugins(force = false): Promise<void> {
  if (inFlight) {
    if (force) queuedReload = true;
    return inFlight;
  }
  const run = async (): Promise<void> => {
    try {
      const data = await api("/api/plugins");
      rows = Array.isArray(data?.plugins) ? (data.plugins as PluginRecord[]) : [];
      error = "";
    } catch (err: any) {
      error = err?.message || String(err);
    }
    inFlight = null;
    publish();
    if (queuedReload) {
      queuedReload = false;
      await refreshPlugins(true);
    }
  };
  inFlight = run();
  return inFlight;
}
