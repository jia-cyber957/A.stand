const MESSAGES = {
  credential_missing: ["请配置或重新导入凭据。", "Configure or re-import the credential."],
  credential_expired: ["凭据已过期，请重新授权。", "The credential expired. Authorize again."],
  domain_not_allowed: ["凭据或请求域名超出插件权限。", "The credential or request host is outside the plugin permissions."],
  http_401: ["服务拒绝登录，请更新凭据。", "The service rejected authentication. Update the credential."],
  http_403: ["服务拒绝访问，请查看账号权限。", "The service denied access. Check account permissions."],
  http_429: ["服务限流，请稍后刷新。", "The service rate-limited the request. Retry later."],
  http_5xx: ["服务器暂时出错，请稍后刷新。", "The service is temporarily unavailable. Retry later."],
  redirect_forbidden: ["服务跳转已被阻止，请检查插件地址。", "The redirect was blocked. Check the plugin endpoint."],
  dns_forbidden: ["域名解析结果不在许可范围。", "The host did not resolve to an allowed public address."],
  response_not_json: ["服务返回了非 JSON 内容。", "The service response was not JSON."],
  no_usage_fields: ["服务响应缺少可识别的额度字段。", "The response contained no recognizable quota fields."],
  timeout: ["插件执行超时，请重试。", "The plugin timed out. Retry the operation."],
  worker_crash: ["插件进程异常退出，请检查插件版本。", "The plugin worker exited unexpectedly. Check the plugin version."],
  rpc_rejected: ["插件操作被拒绝，请检查权限和网络。", "The plugin operation was rejected. Check permissions and connectivity."],
  unsupported_version: ["当前插件版本不支持该操作。", "This plugin version does not support the operation."],
  special_permission_required: ["该插件需要先确认本地签名特殊权限。", "This plugin requires the special local-signing confirmation first."],
  browser_unavailable: ["未检测到可用的 Edge 或 Chrome 浏览器。", "No supported Edge or Chrome browser was found."],
  account_binding_changed: ["豆包账号槽位已发生变化，请重新选择槽位授权。", "The Doubao account slot changed. Select a slot and authorize again."],
  account_binding_mismatch: ["当前网页会话与所选豆包账号不符或已绑定至其他槽位。", "The web session does not match this Doubao account or already belongs to another slot."],
  auth_cancelled: ["已取消授权或关闭了登录窗口。", "Authorization was cancelled or the login window was closed."],
};

export function pluginError(pluginCode, message, details) {
  return Object.assign(new Error(message ?? MESSAGES[pluginCode]?.[1]), { pluginCode, ...details });
}

export function safePluginError(manifest, value, fallback = null) {
  const candidate = value?.pluginCode ?? value?.code;
  const code = typeof candidate === "string" && Object.hasOwn(MESSAGES, candidate) ? candidate : fallback;
  if (!code) return null;
  const [messageZh, messageEn] = MESSAGES[code];
  const slot = manifest.credentials.find(({ id }) => id === value?.slot)?.id ?? null;
  const host = manifest.allowedDomains.find((domain) => domain === value?.host) ?? null;
  const status = value?.httpStatus;
  const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
  return { code, messageZh, messageEn, slot, host, httpStatus };
}

export function pluginHttpError(status) {
  if ([401, 403, 429].includes(status)) return "http_" + status;
  return status >= 500 && status < 600 ? "http_5xx" : null;
}
