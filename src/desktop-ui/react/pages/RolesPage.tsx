import { useCallback, useEffect, useState } from "react";
import { useStoreSnapshot } from "../store";
import { StrategyBarCard } from "./roles/StrategyBarCard";
import { RoutingStrip } from "./roles/RoutingStrip";
import { RoleCard } from "./roles/RoleCard";
import { RoleConcurrencyPopover } from "./roles/ConcurrencyPopover";
import type { ConcTarget } from "./roles/ConcurrencyPopover";
import type { PickerRequest } from "./roles/ModelPickerPopover";
import type { UiModal } from "../types";

/** Native React Roles & Queue page. */
export default function RolesPage() {
  useStoreSnapshot();
  const [picker, setPicker] = useState<PickerRequest | null>(null);
  const [concTarget, setConcTarget] = useState<ConcTarget | null>(null);

  const closePicker = useCallback(() => setPicker(null), []);
  const closeConc = useCallback(() => setConcTarget(null), []);

  const togglePicker = useCallback((req: PickerRequest) => {
    setConcTarget(null);
    setPicker((prev) => (prev && prev.role === req.role && prev.index === req.index ? null : req));
  }, []);

  const openConc = useCallback((target: ConcTarget | null) => {
    setPicker(null);
    setConcTarget(target);
  }, []);

  // Outside click / Escape dismisses floating pickers uniformly.
  useEffect(() => {
    if (!picker) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (target.closest(".model-picker") || target.closest("[data-open-picker]")) return;
      setPicker(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) setPicker(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [picker]);

  return (
    <div className="content-inner" data-react-roles-page="1">
      <StrategyBarCard />
      <RoutingStrip picker={picker} onTogglePicker={togglePicker} onClosePicker={closePicker} />
      <div className="card-grid two">
        <RoleCard role="oracle" picker={picker} onTogglePicker={togglePicker} onClosePicker={closePicker} concTarget={concTarget} onOpenConc={openConc} />
        <RoleCard role="hephaestus" picker={picker} onTogglePicker={togglePicker} onClosePicker={closePicker} concTarget={concTarget} onOpenConc={openConc} />
      </div>
      <RoleConcurrencyPopover target={concTarget} onClose={closeConc} />
    </div>
  );
}

export function PageModals({ modal }: { modal: UiModal }) {
  // Strategy / routing-note / confirm modals are core modals owned by GlobalModals.
  void modal;
  return null;
}
