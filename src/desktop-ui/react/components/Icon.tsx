import { clientIconSvg, engineIconSvg, iconSvg } from "../../core/icons.js";

interface IconProps {
  name?: string;
  size?: number;
  engine?: string;
  clientIcon?: string;
  svg?: string;
  className?: string;
}

/** Renders one of the offline inline SVG icons from icons.js. */
export function Icon({ name = "info", size = 18, engine, clientIcon, svg, className }: IconProps) {
  const markup = svg ?? (engine ? engineIconSvg(engine, size) : clientIcon ? clientIconSvg(clientIcon, size) : iconSvg(name, size));
  return <span className={className} style={{ display: "inline-flex", flexShrink: 0 }} aria-hidden="true" dangerouslySetInnerHTML={{ __html: markup }} />;
}
