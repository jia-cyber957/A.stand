import { bilingual } from "../../../core/formatting.js";
import { isEn, t } from "../../../core/translations.js";
import type { PluginItem } from "../../types";

export interface PluginCredentialSlot {
  id: string;
  label: string;
  internal?: boolean;
  domainScoped?: boolean;
  localSign?: boolean;
  fileExtension?: string;
  [key: string]: unknown;
}

export interface PluginAuthOption {
  id: string;
  label: string;
}

export interface PluginLastError {
  messageZh?: string;
  messageEn?: string;
  slot?: string;
  host?: string;
  httpStatus?: string | number;
  code?: string;
  [key: string]: unknown;
}

export interface PluginRecord extends PluginItem {
  id: string;
  nameZh?: string;
  nameEn?: string;
  version?: string;
  descriptionZh?: string;
  descriptionEn?: string;
  description?: string;
  allowedDomains?: string[];
  credentials?: PluginCredentialSlot[];
  authorization?: boolean;
  authorizationOptions?: PluginAuthOption[];
  accountLabels?: string[];
  configuredSlots?: string[];
  enabled?: boolean;
  running?: string | boolean | null;
  status?: string;
  lastError?: PluginLastError | null;
  snapshots?: any[];
  sourceBound?: boolean;
  sourcePath?: string;
  bundled?: boolean;
  needsLocalSigning?: boolean;
  needsCliLogin?: boolean;
  crossCli?: boolean;
  [key: string]: any;
}

export interface PluginStatus {
  text: string;
  tone?: "warn" | "safe" | "";
  authorize?: boolean;
}

export function pluginName(p: PluginRecord): string {
  return bilingual(p.nameZh || "", p.nameEn || "") || p.name || "";
}

export function pluginDescription(p: PluginRecord): string {
  return bilingual(p.descriptionZh || "", p.descriptionEn || "") || p.description
    || bilingual("读取额度并同步到模型供应商与托盘", "Reads quota for Providers and the tray");
}

export function manualSlots(p: PluginRecord): PluginCredentialSlot[] {
  return (p.credentials || []).filter((slot) => !slot.internal);
}

export function hostOnly(p: PluginRecord): boolean {
  return Boolean((p.credentials || []).length && !p.authorization && !manualSlots(p).length);
}

export function pluginStatus(p: PluginRecord): PluginStatus {
  if (!p.enabled) return { text: bilingual("未启用", "Disabled") };
  if (p.running) {
    return { text: p.running === "authorize" ? t("pluginsPendingAuth") : t("testing") };
  }
  if (p.needsLocalSigning) return { tone: "warn", text: bilingual("需允许本地签名", "Signing permission") };
  if (p.needsCliLogin) return { tone: "warn", text: bilingual("需登录 CLI", "Sign in to CLI") };
  const invalid = p.status === "unauthenticated"
    || ["credential_missing", "credential_expired", "http_401"].includes(p.lastError?.code || "");
  const configured = p.configuredSlots || [];
  const missing = !configured.length || invalid;
  if (p.authorization && missing) {
    return { tone: "warn", text: bilingual("需浏览器授权", "Needs auth"), authorize: true };
  }
  const manual = manualSlots(p);
  if (manual.length && (invalid || manual.some((slot) => slot.localSign && !configured.includes(slot.id)))) {
    return { tone: "warn", text: bilingual("需配置凭据", "Needs credentials") };
  }
  if (p.lastError || ["error", "timeout"].includes(p.status || "")) {
    return { tone: "warn", text: bilingual("读取异常", "Check plugin") };
  }
  if (manual.length && missing) return { text: bilingual("可选凭据", "Optional creds") };
  return { tone: "safe", text: hostOnly(p) ? bilingual("自动复用 CLI", "Auto CLI reuse") : bilingual("已就绪", "Ready") };
}

export function securityNote(p: PluginRecord): string {
  const credentials = p.credentials || [];
  if (p.needsCliLogin) {
    return bilingual("请先登录本机 CLI，再为对应账号授权。", "Sign in to the local CLI before authorizing its account.");
  }
  if (hostOnly(p)) {
    return bilingual("由宿主代签复用已登录 CLI，插件进程不接触明文凭据。", "The host reuses the signed-in CLI without exposing tokens to the plugin.");
  }
  if (credentials.some((slot) => slot.localSign && !slot.domainScoped)) {
    return bilingual("凭据保存在本地加密库，允许后插件可读取签名凭据用于本地签名。", "Credentials are encrypted locally. Once approved, the plugin can read signing credentials to sign requests.");
  }
  if (credentials.some((slot) => slot.domainScoped === false)) {
    return bilingual("凭据保存在本地加密库。插件可读取未限定域名的凭据。", "Credentials are encrypted locally. The plugin can read credentials without a domain restriction.");
  }
  if (p.authorization) {
    return bilingual("浏览器授权后存入本地加密凭据库，宿主代为注入请求头。", "After browser authorization, the host stores credentials in the local encrypted vault and injects request headers.");
  }
  return credentials.length
    ? bilingual("凭据保存在本地加密凭据库，由宿主按白名单域名注入。", "The host stores credentials in the local encrypted vault and injects them only for allowed domains.")
    : bilingual("该插件无需配置凭据。", "This plugin needs no credentials.");
}

export function pluginAccounts(p: PluginRecord): string[] {
  if (p.accountLabels) return p.accountLabels;
  return [...new Set((p.snapshots || []).map((snapshot) => snapshot?.accountLabel).filter(Boolean))] as string[];
}

export function pluginSourceLine(p: PluginRecord): string {
  const source = p.bundled ? bilingual("内置", "Bundled") : p.sourceBound ? "" : bilingual("本地副本", "Local copy");
  return [source, p.sourcePath].filter(Boolean).join(" · ") || "—";
}

export function pluginDiagnostic(error: PluginLastError | null | undefined): string {
  if (!error) return "";
  return [error.slot, error.host, error.httpStatus && `HTTP ${error.httpStatus}`, error.code].filter(Boolean).join(" · ");
}

export function authOptionLabel(p: PluginRecord, option: PluginAuthOption, index: number, masked: boolean): string {
  if (p.accountLabels && (masked || isEn())) {
    return bilingual(`账号 ${index + 1}`, `Account ${index + 1}`);
  }
  return option.label;
}

export function authButtonText(p: PluginRecord): string {
  return (p.configuredSlots || []).length ? bilingual("重新授权", "Re-authorize") : t("pluginsAuthorize");
}
