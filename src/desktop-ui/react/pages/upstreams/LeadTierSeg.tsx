import { L, setClientLeadTier } from "./upstream-api";

interface LeadTierSegProps {
  client: any;
  disabled?: boolean;
}

/** Compact `强主脑 | 普通主脑` capsule. Never bubbles up to the client card row. */
export function LeadTierSeg({ client, disabled = false }: LeadTierSegProps) {
  const tier = client?.leadTier === "normal" ? "normal" : "strong";
  const btn = (value: "strong" | "normal", zh: string, enText: string) => (
    <button
      type="button"
      className={`lead-tier-btn ${tier === value ? "active" : ""}`}
      data-client={client.id}
      data-tier={value}
      aria-pressed={tier === value}
      disabled={disabled}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (tier !== value) void setClientLeadTier(client.id, value);
      }}
    >
      {L(zh, enText)}
    </button>
  );
  return (
    <span
      className="lead-tier-seg"
      role="group"
      aria-label={L("主脑能力档位", "Lead strength")}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {btn("strong", "强主脑", "Strong lead")}
      {btn("normal", "普通主脑", "Normal lead")}
    </span>
  );
}
