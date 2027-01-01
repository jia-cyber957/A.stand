import { engineLabelText, engineSvg, iconMarkup } from "./activity-utils";
import type { JobMeta, Lang } from "./activity-utils";

interface EngineAvatarProps {
  job: any;
  meta: JobMeta;
  L: Lang;
  size?: number;
  className?: string;
}

export function EngineAvatar({ job, meta, L, size = 20, className = "act-engine-ico" }: EngineAvatarProps) {
  const swap = meta.resolveEngineSwap(job);
  if (!swap) {
    const eng = meta.resolveJobEngine(job);
    return (
      <span className={className} title={eng.label}>
        <span className="display-contents" dangerouslySetInnerHTML={{ __html: engineSvg(eng.id, size) }} />
      </span>
    );
  }
  const fromLabel = engineLabelText(swap.fromEngine);
  const toLabel = engineLabelText(swap.toEngine);
  return (
    <span className={`act-engine-swap ${className}`} title={L(`由 ${fromLabel} 切换至 ${toLabel}`, `Switched from ${fromLabel} to ${toLabel}`)}>
      <span className="act-engine-swap-ico" dangerouslySetInnerHTML={{ __html: engineSvg(swap.fromEngine, size) }} />
      <span className="act-engine-swap-arrow" dangerouslySetInnerHTML={{ __html: iconMarkup("arrowRight", Math.max(10, size - 8)) }} />
      <span className="act-engine-swap-ico current" dangerouslySetInnerHTML={{ __html: engineSvg(swap.toEngine, size) }} />
    </span>
  );
}
