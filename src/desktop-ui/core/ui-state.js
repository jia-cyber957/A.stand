export let state = null;

export const ui = {
  page: "roles",
  sidebarCollapsed: false,
  narrowSidebarOpen: false,
  theme: "light",
  masterUpdate: null,
  queueSaving: false,
  maskTokens: true,
  fatal: null,
  authError: false,
  offline: false,

  clientSearch: "",
  showDisabled: true,
  modal: null,
  setupTab: "prompt",
  setup: null,

  // 本机 AI 宿主一键适配（GET /api/upstream-hosts，按需懒加载；null = 从未加载）。
  upstreamHosts: null,
  upstreamHostsLoading: false,
  upstreamHostsError: "",
  upstreamHostBusy: "",
  upstreamHostNotice: null,

  jobDetail: null,
  jobLoading: false,
  jobError: "",

  picker: null,
  rulesDraft: {},
  rulesOpen: {},
  rulesSaving: false,

  channelForm: null,
  channelTest: null,
  channelFetchError: "",
  channelSaving: false,

  toast: "",
  toastKind: "ok",
  toastTimer: null,
  tokenCache: {},
  scrollTop: 0,

  detecting: false,
  creatingClient: false,
  registerError: "",
  registerName: "",
  diagExporting: false,
  diagExportResult: null,
  diagExportError: "",
  resetScroll: false,
  // Magpie-style privacy mask is opt-in and persisted in localStorage["astand_privacy_mask"].
  privacyMask: false,
  // Targeted optimistic tier save: only the clicked T1–T4 chip waits on the backend.
  tierSaving: "",
  updates: null,
  checkingUpdates: false,

  // #25 shared `/api/quotas` cache (null = never loaded).
  quotaItems: null,
  quotaLoading: false,
  quotaLoaded: false,
  quotaError: "",
  quotaPage: 0,

  // #27 background CLI upgrade run (null = idle).
  cliUpgrade: null,

  // #25 用量与定价 (loaded from GET /api/pricing, falls back to state.settings.pricing).
  pricing: null,
  pricingLoading: false,
  pricingError: "",
  pricingTableOpen: false,
  pricingCliOpen: {},

  // #25 观测 v2 — time range + heatmap mode (all client-side filtering).
  obsRange: "today",
  obsCustom: { from: "", to: "" },
  obsCalendarOpen: false,
  obsHeatMode: "tokens",
};

export function setState(next) { state = next; }
