/**
 * Doubao refuses a blocked turn with a plain-text notice instead of an error, e.g.
 * "近 7 天免费额度已用完…请开通豆包订阅". A.stand must read that notice as an exhausted quota
 * (cooldown + account fallback), never as a delivered answer.
 *
 * The notice may embed a subscription URL, a log id and the user id, so nothing from the
 * provider text is copied into the error, a log line or an API payload: the failure carries a
 * fixed, redacted message instead of the upstream wording.
 */

/** A provider notice is short. Anything longer is an answer that merely mentions a quota. */
const NOTICE_MAX_CHARS = 200;
const NOTICE_MAX_SENTENCES = 3;
/** A single short statement may stand on its own; a longer text needs a second signal. */
const NOTICE_MAX_STANDALONE_CHARS = 80;

/** The account ran out of something. */
const QUOTA_TERM = /(?:免费额度|免费次数|剩余额度|使用额度|额度|配额|quota|credits?)/i;
/** ...and that something is exhausted. */
const EXHAUSTED_TERM = /(?:已?用完|已?用尽|已?耗尽|用光|耗尽|达到上限|已达上限|超出上限|已用光|exhausted|used\s+up|no\s+(?:quota|credits?)\s+(?:left|remaining))/i;
/** The notice asks the user to buy or subscribe. */
const ACTION_TERM = /(?:开通|订阅|续费|升级|购买|会员|套餐|subscribe|subscription|upgrade|top\s+up)/i;
/** The notice names the window that ran out. */
const WINDOW_TERM = /(?:近\s*\d+\s*(?:天|日|周|月)|最近\s*\d+\s*(?:天|周|月)|本周|本月|每日|每月|daily|weekly|monthly)/i;
/** The notice may also embed a subscription link or a reset/recovery hint. */
const RECOVERY_TERM = /(?:恢复|重置|刷新|reset|restore|recover|https?:\/\/|www\.)/i;
/** The answer quotes or restates the notice the user pasted instead of being the provider itself. */
const QUOTING_TERM = /(?:翻译|译成|译文|复述|原文|如下|以下是|以上是|意思是|含义|指的是|这条(?:提示|通知|文案)|说明一下|translate|translation|repeat|as\s+follows)/i;
/** An answer that explains a quota is not a provider notice. */
const EXPLAINING_TERM = /(?:因为|由于|也就是说|意味着|一般来说|通常情况下|如果|假如|原因是|建议您|可以尝试|for\s+example|that\s+means|because|if\s+you)/i;
/** A general statement about quotas ("额度用完后需要…") is not a provider notice either. */
const GENERAL_TERM = /(?:需要|将会|一旦|之后|通常|一般)|\b(?:when|after|once|should|would|need to|needs to)\b/i;

/**
 * True only when the whole turn reads like a provider quota notice: an exhausted quota in the
 * very first sentence, no tool call at all, a short body, corroborated by a subscription call
 * to action, a quota window or a recovery/link hint, and without the markers of an ordinary or
 * quoting answer. `hasToolActions` is supplied by the ACP turn: a tool call means the model was
 * working on the user's request, so any quota wording is part of the answer, not the provider.
 */
export function detectDoubaoQuotaNotice(text, { hasToolActions = false } = {}) {
  if (hasToolActions) return false;
  const body = String(text || "").trim();
  if (!body || body.length > NOTICE_MAX_CHARS) return false;
  if (body.includes("```")) return false;
  if (QUOTING_TERM.test(body)) return false;
  if (EXPLAINING_TERM.test(body)) return false;
  // `?` is also a URL query separator: only treat it as sentence punctuation before
  // whitespace/end-of-text so a subscription link does not become its own trailing sentence.
  const sentences = body.split(/[。！？!]+|\.\s+|\?(?=\s|$)/).map((part) => part.trim()).filter(Boolean);
  if (!sentences.length || sentences.length > NOTICE_MAX_SENTENCES) return false;
  const index = sentences.findIndex((sentence) => QUOTA_TERM.test(sentence) && EXHAUSTED_TERM.test(sentence));
  // A notice leads with the limit and is the turn's only assistant text: a later mention is
  // part of an answer that quotes or discusses the notice.
  if (index !== 0) return false;
  if (GENERAL_TERM.test(sentences[index])) return false;
  // The notice is the turn's only assistant text: everything after the opening sentence must
  // still be notice material (subscription call, quota window, recovery hint or link). Ordinary
  // prose after the quota sentence means the model was answering, not the provider.
  if (sentences.slice(1).some((sentence) =>
    !ACTION_TERM.test(sentence) && !WINDOW_TERM.test(sentence) && !RECOVERY_TERM.test(sentence))) return false;
  const corroborated = ACTION_TERM.test(body) || WINDOW_TERM.test(body) || RECOVERY_TERM.test(body) ||
    (body.length <= NOTICE_MAX_STANDALONE_CHARS && sentences.length === 1 && !/[?？]/.test(body));
  return corroborated;
}

/**
 * The quota failure raised for a Doubao notice. The wording is fixed on purpose: the
 * upstream text may carry a subscription URL, a log id and the user id, and none of them may
 * reach a log line, a cooldown record or an API payload.
 */
export function doubaoQuotaNoticeError(engineId = "doubao") {
  const error = new Error(
    `[${engineId}] [QUOTA_NOTICE] Doubao reported that this account's quota is exhausted. ` +
    "The provider notice was redacted; use another account or wait for the quota window to reset."
  );
  error.isQuotaDepleted = true;
  error.code = "DOUBAO_QUOTA_NOTICE";
  return error;
}

/** Per-engine notice detectors. Only engines known to answer with a quota notice belong here. */
const NOTICE_DETECTORS = { doubao: detectDoubaoQuotaNotice };

/**
 * Turn a finished turn into a quota failure when the provider answered with a limit notice.
 * Returns null for every normal answer and for every engine without such a notice.
 */
export function detectEngineQuotaNotice(engineId, text, options = {}) {
  const detector = NOTICE_DETECTORS[String(engineId || "").toLowerCase()];
  if (!detector || !detector(text, options)) return null;
  return doubaoQuotaNoticeError(engineId);
}
