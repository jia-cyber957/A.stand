import fs from "node:fs";
import path from "node:path";
import { atomicWriteJson } from "./store/fs-utils.mjs";
import { loadCooldowns, loadReceipts, loadSecrets, loadSessions, loadSettings } from "./store/settings-loader.mjs";
import {
  clearAccountCooldown, clearCooldown, getActiveCooldown, getAllActiveCooldowns, listAccountCooldowns, setCooldown,
} from "./store/cooldowns.mjs";
import { getReceipt, listReceipts, putReceipt } from "./store/receipts.mjs";
import { pruneExpiredSessions } from "./store/retention.mjs";
import {
  deleteChannel,
  getChannelById,
  getPublicState,
  removeChannelModel,
  setChannelEnabled,
  upsertChannel,
} from "./store/channels.mjs";
import {
  deleteModel,
  getModelById,
  getModelWhitelistState,
  isModelEnabledForDispatch,
  listDiscoveredModels,
  upsertModel,
  upsertModelsBatch,
} from "./store/models.mjs";
import { mergePricing, pricingForModel, updatePricing } from "./store/pricing.mjs";
import {
  addCliAccountProfile,
  deleteCliAccountProfile,
  deleteCustomCliEngine,
  getCliAccountProfiles,
  getCliModelWhitelist,
  getRawCliAccountProfiles,
  isDefaultAccountUnbound,
  reconcileCliAccountLogin,
  reorderCliAccountProfiles,
  restoreDefaultCliAccount,
  setCliModelWhitelist,
  updateCliAccountProfile,
  upsertCustomCliEngine,
} from "./store/cli-engine-config.mjs";
import { getRoleConfig, syncRoleQueue, updateTopSettings } from "./store/top-settings.mjs";
import {
  deleteSessionById,
  getSession,
  getSessionById,
  listSessions,
  sessionKey,
  setSession,
  setSessionById,
} from "./store/sessions.mjs";

export { assertCanReuseApiKey, isDynamicModelId } from "./store/model-refs.mjs";
export { maskSecret } from "./store/fs-utils.mjs";

export class RelayStore {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.settingsPath = path.join(this.dataDir, "settings.json");
    this.secretsPath = path.join(this.dataDir, "secrets.json");
    this.sessionsPath = path.join(this.dataDir, "sessions.json");
    this.cooldownsPath = path.join(this.dataDir, "cooldowns.json");
    this.receiptsPath = path.join(this.dataDir, "receipts.json");
    this.secrets = loadSecrets(this);
    this.settings = loadSettings(this);
    this.sessions = loadSessions(this);
    this.cooldowns = loadCooldowns(this);
    this.receipts = loadReceipts(this);
    this.pruneExpiredSessions();
  }

  saveSettings() {
    atomicWriteJson(this.settingsPath, this.settings);
  }

  saveSecrets() {
    atomicWriteJson(this.secretsPath, this.secrets, 0o600);
  }

  saveSessions() {
    atomicWriteJson(this.sessionsPath, this.sessions);
  }

  saveCooldowns(next = this.cooldowns) {
    atomicWriteJson(this.cooldownsPath, next);
    this.cooldowns = next;
  }

  saveReceipts() {
    atomicWriteJson(this.receiptsPath, this.receipts);
  }

  getReceipt(jobId, kind = "result_ack") {
    return getReceipt(this, jobId, kind);
  }

  putReceipt(jobId, kind = "result_ack", info = {}) {
    return putReceipt(this, jobId, kind, info);
  }

  listReceipts() {
    return listReceipts(this);
  }

  pruneExpiredSessions() {
    return pruneExpiredSessions(this);
  }

  setCooldown(modelId, options) {
    return setCooldown(this, modelId, options);
  }

  clearCooldown(modelId, options) {
    return clearCooldown(this, modelId, options);
  }

  clearAccountCooldown(modelId, options) {
    return clearAccountCooldown(this, modelId, options);
  }

  listAccountCooldowns() {
    return listAccountCooldowns(this);
  }

  getActiveCooldown(modelId, options) {
    return getActiveCooldown(this, modelId, options);
  }

  getAllActiveCooldowns() {
    return getAllActiveCooldowns(this);
  }

  getChannelById(id) {
    return getChannelById(this, id);
  }

  setChannelEnabled(channelId, enabled) {
    return setChannelEnabled(this, channelId, enabled);
  }

  getPublicState() {
    return getPublicState(this);
  }

  syncRoleQueue(fromRole) {
    return syncRoleQueue(this, fromRole);
  }

  getSettingsForUi() {
    return getPublicState(this);
  }

  getCliModelWhitelist() {
    return getCliModelWhitelist(this);
  }

  setCliModelWhitelist(engineId, modelIds) {
    return setCliModelWhitelist(this, engineId, modelIds);
  }

  getCliAccountProfiles(engineId) {
    return getCliAccountProfiles(this, engineId);
  }

  getRawCliAccountProfiles(engineId) {
    return getRawCliAccountProfiles(this, engineId);
  }

  isDefaultAccountUnbound(engineId) {
    return isDefaultAccountUnbound(this, engineId);
  }

  restoreDefaultCliAccount(engineId, options) {
    return restoreDefaultCliAccount(this, engineId, options);
  }

  reconcileCliAccountLogin(engineId, profileId, fingerprint) {
    return reconcileCliAccountLogin(this, engineId, profileId, fingerprint);
  }

  reorderCliAccountProfiles(engineId, profileIds) {
    return reorderCliAccountProfiles(this, engineId, profileIds);
  }

  addCliAccountProfile(engineId, label) {
    return addCliAccountProfile(this, engineId, label);
  }

  updateCliAccountProfile(engineId, profileId, patch = {}) {
    return updateCliAccountProfile(this, engineId, profileId, patch);
  }

  deleteCliAccountProfile(engineId, profileId) {
    return deleteCliAccountProfile(this, engineId, profileId);
  }

  getModelById(modelId) {
    return getModelById(this, modelId);
  }

  getModelWhitelistState(engineId) {
    return getModelWhitelistState(this, engineId);
  }

  isModelEnabledForDispatch(model) {
    return isModelEnabledForDispatch(this, model);
  }

  listDiscoveredModels() {
    return listDiscoveredModels(this);
  }

  getPricing() {
    return structuredClone(this.settings.pricing);
  }

  getModelPricing(modelId) {
    return pricingForModel(this.settings.pricing, modelId);
  }

  updatePricing(patch = {}) {
    return updatePricing(this, patch);
  }

  previewPricing(patch = {}) {
    return mergePricing(this.settings.pricing, patch);
  }

  getRoleConfig(role) {
    return getRoleConfig(this, role);
  }

  updateTopSettings(patch = {}) {
    return updateTopSettings(this, patch);
  }

  upsertChannel(input) {
    return upsertChannel(this, input);
  }

  deleteChannel(channelId) {
    return deleteChannel(this, channelId);
  }

  removeChannelModel(channelId, modelName, modelId) {
    return removeChannelModel(this, channelId, modelName, modelId);
  }

  upsertModel(input) {
    return upsertModel(this, input);
  }

  upsertModelsBatch(input) {
    return upsertModelsBatch(this, input);
  }

  deleteModel(modelId) {
    return deleteModel(this, modelId);
  }

  upsertCustomCliEngine(input) {
    return upsertCustomCliEngine(this, input);
  }

  deleteCustomCliEngine(id) {
    return deleteCustomCliEngine(this, id);
  }

  sessionKey(cwd, role, slot = "default", modelId = "") {
    return sessionKey(cwd, role, slot, modelId);
  }

  getSession(cwd, role, slot = "default", modelId = "") {
    return getSession(this, cwd, role, slot, modelId);
  }

  setSession(cwd, role, info, slot = "default", modelId = "") {
    return setSession(this, cwd, role, info, slot, modelId);
  }

  getSessionById(sessionId) {
    return getSessionById(this, sessionId);
  }

  setSessionById(sessionId, info = {}) {
    return setSessionById(this, sessionId, info);
  }

  deleteSessionById(sessionId) {
    return deleteSessionById(this, sessionId);
  }

  listSessions() {
    return listSessions(this);
  }
}
