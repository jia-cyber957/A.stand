import { ui } from "../../core/ui-state.js";
import { useStoreSnapshot } from "../store";
import { StrategyModal } from "./StrategyModal";
import { RoutingNoteModal } from "./RoutingNoteModal";
import { ConfirmModal } from "./ConfirmModal";
import { UpdateModal } from "./UpdateModal";
import { CliCatalogModal } from "./CliCatalogModal";
import { CliDetailModal } from "./CliDetailModal";
import { PageModals as RolesPageModals } from "../pages/RolesPage";
import { PageModals as SettingsPageModals } from "../pages/SettingsPage";
import { PageModals as ActivityPageModals } from "../pages/ActivityPage";
import { PageModals as UpstreamsPageModals } from "../pages/UpstreamsPage";
import { PageModals as ProvidersPageModals } from "../pages/ProvidersPage";
import { PageModals as ObservabilityPageModals } from "../pages/ObservabilityPage";
import { PageModals as ExtensionsPageModals } from "../pages/ExtensionsPage";
import { PageModals as PluginsPageModals } from "../pages/PluginsPage";

/**
 * Global modal dispatcher. Page-owned modal slots delegate to each page file's
 * exported `PageModals`, so Batch 2 writers can add native modals inside their
 * own two page files without ever editing this dispatcher.
 */
export function GlobalModals() {
  useStoreSnapshot();
  const modal = ui.modal;
  if (!modal) return null;
  return (
    <>
      {modal.type === "strategy" ? <StrategyModal modal={modal} /> : null}
      {modal.type === "routing-note" ? <RoutingNoteModal modal={modal} /> : null}
      {modal.type === "confirm" ? <ConfirmModal modal={modal} /> : null}
      {modal.type === "update" ? <UpdateModal modal={modal} /> : null}
      {modal.type === "cli-catalog" ? <CliCatalogModal modal={modal} /> : null}
      {modal.type === "cli-detail" ? <CliDetailModal modal={modal} /> : null}
      <RolesPageModals modal={modal} />
      <SettingsPageModals modal={modal} />
      <ActivityPageModals modal={modal} />
      <UpstreamsPageModals modal={modal} />
      <ProvidersPageModals modal={modal} />
      <ObservabilityPageModals modal={modal} />
      <ExtensionsPageModals modal={modal} />
      <PluginsPageModals modal={modal} />
    </>
  );
}
