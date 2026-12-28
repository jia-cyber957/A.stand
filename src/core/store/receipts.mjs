import { atomicWriteJson } from "./fs-utils.mjs";

// ---- Durable handoff receipts (result ACK vs. user acceptance are distinct kinds) ----
function receiptKey(jobId, kind) {
  return `${String(jobId || "").trim()}::${kind === "user_accept" ? "user_accept" : "result_ack"}`;
}

export function getReceipt(store, jobId, kind = "result_ack") {
  const key = receiptKey(jobId, kind);
  return store.receipts.items[key] || null;
}

// Idempotent: the first user acceptance wins. result_ack may advance to a newer output version
// or a newer completion time, but same-version repeats return the durable original receipt.
export function putReceipt(store, jobId, kind = "result_ack", info = {}) {
  const receiptKind = kind === "user_accept" ? "user_accept" : "result_ack";
  const key = receiptKey(jobId, receiptKind);
  const prev = store.receipts.items[key];
  if (prev) {
    if (receiptKind !== "result_ack") return { ...prev, duplicate: true };
    const nextVersion = Number(info.outputVersion) || 0;
    const prevVersion = Number(prev.outputVersion) || 0;
    const nextFinishedAt = Number(info.finishedAt) || 0;
    const prevCreatedAt = Date.parse(prev.createdAt) || 0;
    if (!(nextVersion > prevVersion || nextFinishedAt > prevCreatedAt)) {
      return { ...prev, duplicate: true };
    }
  }
  const receipt = {
    ...(prev || {}),
    key,
    jobId: String(jobId || "").trim(),
    kind: receiptKind,
    ...info,
    createdAt: new Date().toISOString(),
  };
  // A failed write must not leave a receipt that a retry would treat as durable.
  const next = { ...store.receipts, items: { ...store.receipts.items, [key]: receipt } };
  atomicWriteJson(store.receiptsPath, next);
  store.receipts = next;
  return { ...receipt, duplicate: false };
}

export function listReceipts(store) {
  return Object.values(store.receipts.items).sort((a, b) =>
    String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
  );
}
