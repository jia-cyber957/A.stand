import { useEffect, useState } from "react";
import { clientIconSvg } from "../../../core/icons.js";
import { resolveApiBase } from "../../../core/default-endpoint.js";
import { getStoredUiToken } from "../../store";

const dataUrlCache = new Map<string, string>();
const inflight = new Map<string, Promise<string>>();

async function fetchIconDataUrl(clientId: string): Promise<string> {
  const cached = dataUrlCache.get(clientId);
  if (cached) return cached;
  const existing = inflight.get(clientId);
  if (existing) return existing;
  const task = (async () => {
    const headers: Record<string, string> = {};
    const token = getStoredUiToken();
    if (token) headers["X-Astand-UI-Token"] = token;
    const base = typeof resolveApiBase === "function" ? resolveApiBase() : "";
    const res = await fetch(`${base}/api/clients/${encodeURIComponent(clientId)}/icon`, {
      method: "GET", headers, cache: "no-store", credentials: "same-origin",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const contentType = String(res.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!contentType.startsWith("image/")) throw new Error("Not an image");
    const blob = await res.blob();
    if (!blob.size || blob.size > 512 * 1024) throw new Error("Icon size out of bounds");
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("Icon read failed"));
      reader.readAsDataURL(blob);
    });
    dataUrlCache.set(clientId, dataUrl);
    return dataUrl;
  })();
  inflight.set(clientId, task);
  task.finally(() => { inflight.delete(clientId); }).catch(() => {});
  return task;
}

interface ClientAvatarProps {
  client: any;
  size?: number;
  iconKeyOverride?: string;
}

export function ClientAvatar({ client, size = 22, iconKeyOverride }: ClientAvatarProps) {
  const iconKey = iconKeyOverride || client?.iconKey || "generic";
  const clientId = client?.id || "";
  const canFetch = Boolean(clientId && client?.hasClientIcon && !iconKeyOverride);
  const [dataUrl, setDataUrl] = useState(() => (canFetch ? dataUrlCache.get(clientId) || "" : ""));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (!canFetch) { setDataUrl(""); return; }
    if (dataUrlCache.has(clientId)) { setDataUrl(dataUrlCache.get(clientId)!); return; }
    let alive = true;
    fetchIconDataUrl(clientId).then((url) => { if (alive) setDataUrl(url); }).catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [clientId, canFetch]);

  if (canFetch && dataUrl && !failed) {
    return <img className="client-avatar-img" src={dataUrl} width={size} height={size} alt="" loading="lazy" data-client-icon={clientId} onError={() => setFailed(true)} />;
  }
  return <span className="display-contents" dangerouslySetInnerHTML={{ __html: clientIconSvg(iconKey, size) }} />;
}
