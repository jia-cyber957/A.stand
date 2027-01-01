declare module "*.css" {
  const css: string;
  export default css;
}

declare module "*channel-form.js" {
  export const renderChannelModal: any;
}

declare module "*client-data.js" {
  export const visibleClients: any;
}

declare module "*default-endpoint.js" {
  export const resolveApiBase: any;
}

declare module "*dom-state.js" {
  export const captureFocus: any;
  export const captureInnerScrolls: any;
  export const composingContains: any;
  export const isComposing: any;
  export const restoreFocus: any;
  export const restoreInnerScrolls: any;
}

declare module "*formatting.js" {
  export const bilingual: any;
  export const esc: any;
  export const fmtElapsedSec: any;
  export const modalHeader: any;
  export const overlayShell: any;
  export const roleName: any;
}

declare module "*icons.js" {
  export const clientIconSvg: any;
  export const engineIconSvg: any;
  export const iconSvg: any;
}

declare module "*lazy-panels.js" {
  export const loadVisiblePanel: any;
  export const panels: any;
}

declare module "*model-catalog.js" {
  export const shortEngineLabel: any;
}

declare module "*obs-actions.js" {
  export const handleObsAction: any;
  export const obsActions: any;
}

declare module "*observability-view.js" {
  export const renderObservabilityPage: any;
}

declare module "*page-version.js" {
  export const pageVersion: any;
}

declare module "*plugins-view.js" {
  export const preservePluginFields: any;
}

declare module "*pricing-actions.js" {
  export const loadPricing: any;
}

declare module "*provider-actions.js" {
  export const handleProviderAction: any;
  export const providerActions: any;
}

declare module "*providers-view.js" {
  export const renderProvidersPage: any;
}

declare module "*queue-quota.js" {
  export const QUOTA_CELLS_PER_PAGE: any;
  export const renderQuotaMarkCell: any;
}

declare module "*quota-select.js" {
  export const queueQuotaItems: any;
}

declare module "*quota-store.js" {
  export const clearQuotas: any;
  export const invalidateChangedQuotaAccounts: any;
  export const queueQuotaItems: any;
  export const refreshQuotas: any;
}

declare module "*quota-widget.js" {
  export const renderQuotaWidget: any;
}

declare module "*role-actions.js" {
  export const handleRoleAction: any;
  export const roleActions: any;
}

declare module "*roles-view.js" {
  export const renderRolesPage: any;
  export const roleSections: any;
}

declare module "*settings-actions.js" {
  export const handleSettingsAction: any;
  export const settingsActions: any;
}

declare module "*settings-view.js" {
  export const renderSettingsPage: any;
}

declare module "*strategy-bar.js" {
  export const closeStrategyPopover: any;
  export const handleStrategyBarAction: any;
}

declare module "*strategy-modal.js" {
  export const handleStrategyAction: any;
}

declare module "*tooltip-portal.js" {
  export const hideTooltipPortal: any;
  export const installTooltipPortal: any;
}

declare module "*translations.js" {
  export const isEn: any;
  export const t: any;
}

declare module "*ui-events.js" {
  export const bindEvents: any;
  export const dismissFloatingLayers: any;
}

declare module "*ui-runtime.js" {
  export const SIDEBAR_STORAGE_KEY: any;
  export const api: any;
  export const applyPayload: any;
  export const applyTheme: any;
  export const closeModal: any;
  export const configureRuntime: any;
  export const connectEvents: any;
  export const cycleTheme: any;
  export const getLocalRenderVersion: any;
  export const initializeUiToken: any;
  export const loadPreferences: any;
  export const openModal: any;
  export const refreshState: any;
  export const saveSettings: any;
  export const scheduleRender: any;
  export const setLanguage: any;
  export const setPrivacyMask: any;
  export const showError: any;
  export const showToast: any;
  export const sidebarViewport: any;
  export const startPolling: any;
  export const themeIcon: any;
  export const themeLabel: any;
  export const watchSseStaleness: any;
}

declare module "*ui-state.js" {
  export const setState: any;
  export const state: any;
  export const ui: any;
}

declare module "*update-modal.js" {
  export const cliUpgradeProgress: any;
  export const cliUpgradeStatusLabel: any;
}

declare module "*upstream-actions.js" {
  export const clientActions: any;
  export const handleClientAction: any;
}

declare module "*upstreams-view.js" {
  export const renderClientDrawer: any;
  export const renderClientsPage: any;
  export const renderSetupModal: any;
}

declare module "*view-bridges.js" {
  export const checkAppUpdates: any;
  export const cliUpgradeActions: any;
  export const getActivityView: any;
  export const getCliCatalogModal: any;
  export const getCliDetailModal: any;
  export const getExtensionsView: any;
  export const getPluginsView: any;
  export const updateActions: any;
}

