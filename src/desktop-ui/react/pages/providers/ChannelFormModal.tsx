import { useState } from "react";
import { t } from "../../../core/translations.js";
import { state as legacyState, ui } from "../../../core/ui-state.js";
import { api, applyPayload, refreshState } from "../../../core/ui-runtime.js";
import { Icon } from "../../components/Icon";
import { ModalShell } from "../../components/ModalShell";
import { closeModal, setToast } from "../../store";
import type { UiModal } from "../../types";
import { L } from "./provider-data";

interface ChannelDraft {
  id: string;
  name: string;
  providerId: string;
  baseUrl: string;
  apiKey: string;
  hasApiKey: boolean;
  availableModels: { id: string }[];
  selectedModels: string[];
  manualModel: string;
  search: string;
}

function initialDraft(): ChannelDraft {
  const providers = legacyState?.providers || [];
  const preset = providers.find((p: any) => p.id === "deepseek") || providers[0];
  const f = ui.channelForm;
  if (f) {
    return {
      id: f.id || "",
      name: f.name || "",
      providerId: f.providerId || preset?.id || "custom",
      baseUrl: f.baseUrl || "",
      apiKey: f.apiKey || "",
      hasApiKey: Boolean(f.hasApiKey),
      availableModels: Array.isArray(f.availableModels) ? f.availableModels.map((m: any) => ({ id: typeof m === "string" ? m : m.id })).filter((m: any) => m.id) : [],
      selectedModels: [...new Set<string>((f.selectedModels || []).map(String))],
      manualModel: f.manualModel || "",
      search: f.search || "",
    };
  }
  return {
    id: "",
    name: "",
    providerId: preset?.id || "custom",
    baseUrl: preset?.baseUrl || "",
    apiKey: "",
    hasApiKey: false,
    availableModels: [],
    selectedModels: [],
    manualModel: "",
    search: "",
  };
}

export function ChannelFormModal({ modal }: { modal: UiModal }) {
  void modal;
  const providers = legacyState?.providers || [];
  const [form, setForm] = useState<ChannelDraft>(initialDraft);
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; error: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const patch = (next: Partial<ChannelDraft>) => {
    setForm((prev) => {
      const merged = { ...prev, ...next };
      if (ui.channelForm) {
        ui.channelForm.name = merged.name;
        ui.channelForm.baseUrl = merged.baseUrl;
        ui.channelForm.apiKey = merged.apiKey;
        ui.channelForm.providerId = merged.providerId;
      }
      return merged;
    });
  };

  const selectedProvider = providers.find((p: any) => p.id === form.providerId) || providers[0];
  const isEdit = Boolean(form.id);
  const selected = new Set(form.selectedModels);
  const query = form.search.trim().toLowerCase();
  const filtered = form.availableModels.filter((m) => !query || String(m.id || "").toLowerCase().includes(query));

  const toggleModel = (id: string) => {
    const next = new Set(form.selectedModels);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    patch({ selectedModels: [...next] });
  };

  const addManualModel = () => {
    const name = form.manualModel.trim();
    if (!name) return;
    const available = [...form.availableModels];
    if (!available.some((m) => m.id === name)) available.push({ id: name });
    patch({
      availableModels: available,
      selectedModels: [...new Set([...form.selectedModels, name])],
      manualModel: "",
    });
  };

  const fetchModels = async () => {
    const baseUrl = form.baseUrl.trim();
    if (!baseUrl) { setFetchError(t("missingBaseUrl")); return; }
    setFetching(true);
    setFetchError("");
    try {
      const res = await api("/api/fetch-models", {
        method: "POST",
        body: { baseUrl, apiKey: form.apiKey || "", channelId: form.id || undefined },
      });
      if (res?.ok && Array.isArray(res.models)) {
        const merged = new Map(form.availableModels.map((m) => [m.id, m]));
        const fetchedIds: string[] = [];
        for (const m of res.models) {
          const id = typeof m === "string" ? m : m.id || m.modelName || m.name;
          if (id) { merged.set(id, { id }); fetchedIds.push(id); }
        }
        patch({
          availableModels: [...merged.values()],
          selectedModels: [...new Set([...form.selectedModels, ...fetchedIds])],
        });
      } else {
        setFetchError(`${t("fetchFailed")}${res?.error ? `: ${res.error}` : ""}`);
      }
    } catch (err: any) {
      setFetchError(`${t("fetchFailed")}: ${err?.message || ""}`);
    } finally {
      setFetching(false);
    }
  };

  const testConnection = async () => {
    const baseUrl = form.baseUrl.trim();
    const apiKey = form.apiKey.trim();
    if (!baseUrl) { setError(t("missingBaseUrl")); return; }
    if (/^https?:\/\//i.test(apiKey)) { setError(t("keyLooksLikeUrl")); return; }
    setError("");
    setTestResult(null);
    setTesting(true);
    try {
      const res = await api("/api/test-connection", {
        method: "POST",
        body: { mode: "api", baseUrl, apiKey, channelId: form.id || undefined, modelId: form.selectedModels[0] },
      });
      setTestResult({ ok: Boolean(res?.ok), error: res?.error || "" });
    } catch (err: any) {
      setTestResult({ ok: false, error: err?.message || "" });
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    const baseUrl = form.baseUrl.trim();
    const apiKey = form.apiKey.trim();
    const modelNames = [...new Set(form.selectedModels)];
    if (!baseUrl) { setError(t("missingBaseUrl")); return; }
    if (!form.id && !apiKey) { setError(t("missingKey")); return; }
    if (!modelNames.length) { setError(t("noModelsSelected")); return; }
    setError("");
    setSaving(true);
    try {
      const res = await api("/api/channels", {
        method: "POST",
        body: {
          id: form.id || undefined,
          name: form.name || "",
          providerId: form.providerId || "custom",
          baseUrl,
          apiKey: apiKey || undefined,
          modelNames,
        },
      });
      applyPayload(res);
      if (!res?.state) await refreshState({ silent: true });
      ui.channelForm = null;
      closeModal();
      setToast(t("channelSaved"));
    } catch (err: any) {
      setError(err?.message || t("saveFailed"));
      setSaving(false);
    }
  };

  return (
    <ModalShell
      title={isEdit ? t("editChannel") : t("addChannel")}
      subtitle={t("apiChannels")}
      className="channel-form-modal"
      footer={
        <>
          <button type="button" className="btn" disabled={testing} onClick={() => void testConnection()}>
            <Icon name="zap" size={14} /> {testing ? t("testing") : t("testConnection")}
          </button>
          <div className="spacer" />
          <button type="button" className="btn" onClick={() => closeModal()}>{t("cancel")}</button>
          <button type="button" className="btn primary" disabled={saving} onClick={() => void save()}>
            {saving ? t("loading") : t("saveChannel")}
          </button>
        </>
      }
    >
      <div className="channel-note" style={{ marginBottom: 12 }}>
        <Icon name="info" size={14} />
        <span>{L(
          "当前自定义第三方 API 渠道统一通过 DeepSeek (dsh) 引擎承载调用；保存后可在「角色与队列 → 添加备选 → DeepSeek」下选用（暂不挂载到 WorkBuddy 等其他 CLI）。",
          "Custom third-party API channels are hosted by the DeepSeek (dsh) engine; after saving, pick them under Roles & Queue → Add fallback → DeepSeek (not mounted onto WorkBuddy or other CLIs).",
        )}</span>
      </div>

      <div className="field-grid">
        <div className="field">
          <label className="field-label">{t("providerLabel")}</label>
          <select className="select" value={form.providerId} onChange={(e) => {
            const nextId = e.target.value;
            const preset = providers.find((p: any) => p.id === nextId);
            patch({ providerId: nextId, ...(preset?.baseUrl ? { baseUrl: preset.baseUrl } : {}) });
          }}>
            {providers.map((p: any) => (
              <option key={p.id} value={p.id}>{L(p.nameZh || p.nameEn, p.nameEn || p.nameZh)}</option>
            ))}
            {!providers.some((p: any) => p.id === form.providerId) ? <option value={form.providerId}>{form.providerId}</option> : null}
          </select>
        </div>
        <div className="field">
          <label className="field-label">{t("channelName")}</label>
          <input className="input" placeholder={t("channelNamePlaceholder")} value={form.name} maxLength={60} onChange={(e) => patch({ name: e.target.value })} />
        </div>
      </div>

      <div className="field">
        <label className="field-label">{t("baseUrl")}</label>
        <input className="input mono" placeholder={selectedProvider?.baseUrl || ""} value={form.baseUrl} spellCheck={false} autoComplete="off" onChange={(e) => patch({ baseUrl: e.target.value })} />
      </div>

      <div className="field">
        <label className="field-label">{t("apiKey")}</label>
        <input className="input mono" type="password" placeholder={form.hasApiKey ? t("apiKeyKeep") : t("apiKeyPlaceholder")} value={form.apiKey} spellCheck={false} autoComplete="new-password" onChange={(e) => patch({ apiKey: e.target.value })} />
      </div>

      <div className="field">
        <div className="row">
          <span className="field-label" style={{ flex: 1 }}>{t("fetchedModels")}{selected.size ? ` · ${t("selectedCount", selected.size)}` : ""}</span>
          <button type="button" className="btn xs" disabled={fetching} onClick={() => void fetchModels()}>
            <Icon name="refresh" size={13} /> {fetching ? t("fetching") : t("autoFetchModels")}
          </button>
        </div>
        {fetchError ? <div className="field-hint" style={{ color: "var(--red)" }}>{fetchError}</div> : null}
        {form.availableModels.length ? (
          <>
            <div className="search-field" style={{ maxWidth: "none" }}>
              <Icon name="search" size={14} />
              <input className="input" type="search" placeholder={t("search")} value={form.search} onChange={(e) => patch({ search: e.target.value })} />
            </div>
            <div className="model-select-grid">
              {filtered.map((m) => {
                const on = selected.has(m.id);
                return (
                  <button key={m.id} type="button" className={`model-option${on ? " selected" : ""}`} aria-pressed={on} onClick={() => toggleModel(m.id)}>
                    {on ? <Icon name="check" size={13} /> : null}<span>{m.id}</span>
                  </button>
                );
              })}
            </div>
            <div className="row">
              <button type="button" className="btn xs ghost" onClick={() => patch({ selectedModels: [] })}>{t("clearSelection")}</button>
            </div>
          </>
        ) : (
          <div className="field-hint">{t("noModelsFetched")}</div>
        )}
      </div>

      <div className="field">
        <label className="field-label">{t("manualModel")}</label>
        <div className="field-row">
          <input
            className="input mono"
            placeholder={selectedProvider?.placeholderModel || "model-name"}
            value={form.manualModel}
            spellCheck={false}
            onChange={(e) => patch({ manualModel: e.target.value })}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); addManualModel(); } }}
          />
          <button type="button" className="btn sm" onClick={addManualModel}>{t("addModel")}</button>
        </div>
      </div>

      {testResult ? (
        <div className="field-hint" role="status" style={{ color: testResult.ok ? "var(--green)" : "var(--red)" }}>
          {testResult.ok ? t("connOk") : `${t("connFail")}${testResult.error ? `: ${testResult.error}` : ""}`}
        </div>
      ) : null}
      {error ? <div className="field-hint" role="alert" style={{ color: "var(--red)" }}>{error}</div> : null}
    </ModalShell>
  );
}
