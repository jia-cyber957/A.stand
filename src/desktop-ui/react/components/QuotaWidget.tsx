import { renderQuotaWidget } from "../../core/quota-widget.js";
import { renderQuotaMarkCell } from "../../core/queue-quota.js";
import type { QuotaItem } from "../types";

interface QuotaWidgetProps {
  item: QuotaItem;
  variant?: string;
  size?: number;
  label?: string;
  options?: Record<string, unknown>;
}

/**
 * Renders the shared headless quota widget HTML (including the hidden
 * `<template class="qw-tip-payload">`) without any layout wrapper box, so the
 * singleton `#astand-tooltip-portal` bubble works identically on every surface.
 */
export function QuotaWidget({ item, variant = "account", size = 32, label, options }: QuotaWidgetProps) {
  const html = renderQuotaWidget(item, { variant, size, label, ...options });
  return <span className="display-contents" dangerouslySetInnerHTML={{ __html: html }} />;
}

export function QuotaMarkCell({ item }: { item: QuotaItem }) {
  const html = renderQuotaMarkCell(item);
  return <span className="display-contents" dangerouslySetInnerHTML={{ __html: html }} />;
}
