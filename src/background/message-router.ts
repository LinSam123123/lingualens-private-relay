import { ProviderManager } from '../providers/manager';
import { getCached, setCache, clearCache as clearTranslationCache, getCacheStats, cacheGeneration } from './cache';
import type {
  AppSettings,
  ConnectionTestResult,
  ModelListResult,
  ProviderConfig,
  RelayUsageSummary,
  TranslateRequest,
  MessageResponse,
  TranslateResult,
  TranslationBatchRequest,
  TranslationBatchResult,
} from '../shared/types';
import { DEFAULT_SETTINGS, PRIVATE_RELAY_PROVIDER_ID } from '../shared/constants';
import { clearApiKey, clearOtherApiKeys, getApiKey, getSecretStatus, writeApiKey } from './secret-store';
import { canUsePersistentKeyStorage } from './credential-idb';
import { normalizeSecretStorageMode } from './secret-policy';
import { canUseLocalKeyStorage } from './storage-access';
import { validateBaseUrl } from '../shared/url-policy';
import { publicCredentialIsolationProbe } from '../shared/credential-isolation';
import { isOrdinaryHttpTabUrl } from '../shared/translatable-tab';
import { normalizeReasoningEffort } from '../shared/relay-protocol';
import { enforceRelayUsageLimits, fetchRelayUsage, normalizeRelayUsageLimits } from './relay-usage';
import {
  isOptionsSender,
  isOwnExtensionSender,
  isTranslateRequest,
  isTranslationBatchRequest,
  type RuntimeSenderLike,
} from './message-policy';
import { RelayAdapter } from '../providers/relay';
import { TranslationScheduler } from './scheduler';
import { getTaskJournal, ensureTaskControl } from './task-journal';
import { combineBatchResult } from './batch-result';
import { autoPages } from './auto-pages';
import { removeOtherDocumentJournals } from './task-journal';
import { cacheOnlyDiagnostic, recordBatchDiagnostic } from './batch-diagnostics';
import {
  batchDiagnosticsSnapshot,
  clearBatchDiagnostics,
  setBatchDiagnosticsEnabled,
} from './batch-diagnostics';

const providerManager = new ProviderManager();
const translationScheduler = new TranslationScheduler();
const diagnosticLocks = new Map<string, Promise<unknown>>();
const navigationBarriers = new Map<number, Promise<void>>();

function singleFlight<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const active = diagnosticLocks.get(key);
  if (active) return active as Promise<T>;
  const promise = operation().finally(() => diagnosticLocks.delete(key));
  diagnosticLocks.set(key, promise);
  return promise;
}

export async function handleTabRemoved(tabId: number): Promise<void> {
  await autoPages.remove(tabId);
  await translationScheduler.cancelTab(tabId);
}

export function handleTabNavigation(tabId: number, url: string | undefined, loading: boolean, completed = false): Promise<void> {
  const previous = navigationBarriers.get(tabId) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(async () => {
    const enabled = await autoPages.navigation(tabId, url, loading, completed);
    if (enabled === false) {
      await translationScheduler.cancelTab(tabId);
      await browser.tabs.sendMessage(tabId, { type: 'PAGE_AUTO_DISABLED' }).catch(() => undefined);
    } else if (enabled) {
      // Let the page stop old-route work immediately; the handshake remains fenced while loading.
      await browser.tabs.sendMessage(tabId, { type: 'PAGE_AUTO_CHECK' }).catch(() => undefined);
    }
  });
  navigationBarriers.set(tabId, operation);
  void operation.finally(() => {
    if (navigationBarriers.get(tabId) === operation) navigationBarriers.delete(tabId);
  }).catch(() => undefined);
  return operation;
}

function stripSecrets(config: ProviderConfig): ProviderConfig {
  const { apiKey: _apiKey, ...publicConfig } = config;
  return publicConfig;
}

function normalizeSettings(settings: AppSettings): AppSettings {
  const configuredRelay = settings.providers?.find(
    (provider) => provider.id === PRIVATE_RELAY_PROVIDER_ID
      && (provider.type === 'relay' || provider.type === 'openai-compat'),
  );
  const relay = stripSecrets({
    ...DEFAULT_SETTINGS.providers[0],
    ...(configuredRelay ?? {}),
  } as ProviderConfig);
  return {
    ...settings,
    relayUsageLimits: normalizeRelayUsageLimits(settings.relayUsageLimits),
    defaultPageDisplayMode: settings.defaultPageDisplayMode === 'replace' ? 'replace' : 'bilingual',
    defaultProvider: PRIVATE_RELAY_PROVIDER_ID,
    fallbackProviders: [],
    providers: [{
      ...relay,
      id: PRIVATE_RELAY_PROVIDER_ID,
      type: 'relay',
      enabled: true,
      fastMode: relay.fastMode === true,
      reasoningEffort: normalizeReasoningEffort(relay.reasoningEffort),
    }],
    keyStorageMode: normalizeSecretStorageMode(settings.keyStorageMode, {
      local: canUseLocalKeyStorage(),
      persistent: canUsePersistentKeyStorage(),
    }),
  };
}

function translationConfigFingerprint(settings: AppSettings): string {
  const relay = settings.providers[0];
  return JSON.stringify({
    baseUrl: relay?.baseUrl ?? '',
    model: relay?.model ?? '',
    protocol: relay?.protocol ?? 'chat-completions',
    fastMode: relay?.fastMode === true,
    reasoningEffort: relay?.reasoningEffort,
    promptTemplate: settings.promptTemplate ?? '',
  });
}

export async function getSettings(): Promise<AppSettings> {
  const result = await browser.storage.local.get('settings');
  if (!result.settings) return DEFAULT_SETTINGS;
  const raw = { ...DEFAULT_SETTINGS, ...(result.settings as AppSettings) };
  const legacyKey = raw.providers?.find((provider) => provider.apiKey)?.apiKey;
  const normalized = normalizeSettings(raw);
  if (legacyKey) {
    await writeApiKey(legacyKey, normalized.keyStorageMode);
    await browser.storage.local.set({ settings: normalized });
    await clearOtherApiKeys(normalized.keyStorageMode);
  } else if (raw.keyStorageMode === 'local' && normalized.keyStorageMode !== 'local') {
    await browser.storage.local.set({ settings: normalized });
  }
  return normalized;
}

export async function saveSettings(partial: Partial<AppSettings>): Promise<AppSettings> {
  if (partial.keyStorageMode === 'local' && !canUseLocalKeyStorage()) {
    throw new Error('LOCAL_KEY_STORAGE_UNAVAILABLE');
  }
  if (partial.keyStorageMode === 'persistent' && !canUsePersistentKeyStorage()) {
    throw new Error('PERSISTENT_KEY_STORAGE_UNAVAILABLE');
  }
  const current = await getSettings();
  const previousTranslationConfig = translationConfigFingerprint(current);
  const draftKey = partial.providers?.find((provider) => provider.apiKey)?.apiKey;
  const existingKey = current.keyStorageMode !== partial.keyStorageMode
    ? await getApiKey(current.keyStorageMode)
    : '';
  const updated = { ...current, ...partial };
  if (partial.providers) updated.providers = partial.providers;
  const normalized = normalizeSettings(updated);
  const relay = normalized.providers[0];
  if (relay.name.length < 1 || relay.name.length > 80) throw new Error('PROVIDER_NAME_INVALID');
  if (relay.baseUrl) relay.baseUrl = validateBaseUrl(relay.baseUrl).baseUrl;
  if ((relay.model?.length ?? 0) > 200) throw new Error('MODEL_NAME_TOO_LONG');
  if ((normalized.promptTemplate?.length ?? 0) > 12_000) throw new Error('PROMPT_TOO_LONG');
  relay.timeoutMs = Math.min(120_000, Math.max(5_000, relay.timeoutMs ?? 25_000));
  relay.maxConcurrency = Math.min(10, Math.max(1, relay.maxConcurrency ?? 2));
  relay.streamTranslations = relay.streamTranslations === true;
  relay.maxCharsPerRequest = Math.min(20_000, Math.max(500, relay.maxCharsPerRequest ?? 8_000));
  relay.maxItemsPerRequest = Math.min(200, Math.max(0, Math.floor(relay.maxItemsPerRequest ?? 0) || 0));
  relay.maxPageChars = Math.min(1_000_000, Math.max(1_000, relay.maxPageChars ?? 100_000));
  relay.maxPageRequests = Math.min(1_000, Math.max(1, relay.maxPageRequests ?? 100));
  const nextKey = draftKey?.trim() || existingKey;
  if (nextKey) await writeApiKey(nextKey, normalized.keyStorageMode);
  await browser.storage.local.set({ settings: normalized });
  if (nextKey) await clearOtherApiKeys(normalized.keyStorageMode);
  if (previousTranslationConfig !== translationConfigFingerprint(normalized) || Boolean(draftKey?.trim())) {
    await clearTranslationCache();
  }
  providerManager.clearCache();
  return normalized;
}

function getEnabledProvider(settings: AppSettings, id: string): ProviderConfig | undefined {
  return settings.providers.find((p) => p.id === id && p.enabled);
}

function buildProviderChain(settings: AppSettings): ProviderConfig[] {
  const chain: ProviderConfig[] = [];
  const seen = new Set<string>();

  const defaultConfig = getEnabledProvider(settings, settings.defaultProvider);
  if (defaultConfig) {
    chain.push(defaultConfig);
    seen.add(defaultConfig.id);
  }

  for (const id of settings.fallbackProviders ?? []) {
    if (seen.has(id)) continue;
    const config = getEnabledProvider(settings, id);
    if (config) {
      chain.push(config);
      seen.add(config.id);
    }
  }

  return chain;
}

async function translateWithProvider(
  request: TranslateRequest,
  providerConfig: ProviderConfig,
  settings: AppSettings,
): Promise<TranslateResult> {
  const cacheEpoch = cacheGeneration();
  const cached = await getCached(
    request.text, request.sourceLang, request.targetLang, providerConfig.id,
  );
  if (cached) return cached;

  let config = providerConfig;
  if (settings.promptTemplate && !config.systemPrompt) {
    config = { ...config, systemPrompt: settings.promptTemplate };
  }

  config = { ...config, apiKey: await getApiKey(settings.keyStorageMode) };
  await enforceRelayUsageLimits(config, settings.relayUsageLimits);
  const provider = providerManager.getProvider(config, { useCache: false });
  const result = await provider.translate(request);

  await setCache(request.text, request.sourceLang, request.targetLang, config.id, result, cacheEpoch);

  return result;
}

export async function handleTranslate(
  request: TranslateRequest,
): Promise<MessageResponse<TranslateResult>> {
  const settings = await getSettings();
  const chain = buildProviderChain(settings);

  if (chain.length === 0) {
    return { success: false, error: 'NO_PROVIDER' };
  }

  let lastError = '';

  for (const providerConfig of chain) {
    try {
      const result = await translateWithProvider(request, providerConfig, settings);
      return { success: true, data: result };
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'TRANSLATION_FAILED';
    }
  }

  return { success: false, error: lastError };
}

export async function handleVerifyConfig(
  providerConfig: ProviderConfig,
): Promise<MessageResponse<string>> {
  try {
    if (providerConfig.id !== PRIVATE_RELAY_PROVIDER_ID || providerConfig.type !== 'relay') {
      return { success: false, error: 'RELAY_PROVIDER_REQUIRED' };
    }
    validateBaseUrl(providerConfig.baseUrl);
    const settings = await getSettings();
    const apiKey = providerConfig.apiKey?.trim() || await getApiKey(settings.keyStorageMode);
    await enforceRelayUsageLimits({ baseUrl: providerConfig.baseUrl, apiKey }, settings.relayUsageLimits);
    const provider = providerManager.getProvider({ ...providerConfig, apiKey }, { useCache: false });
    const result = await provider.translate({
      text: 'Hello',
      sourceLang: 'en',
      targetLang: 'zh',
    });
    if (!result.translated.trim()) {
      return { success: false, error: 'Provider returned empty translation' };
    }
    return { success: true, data: result.translated };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Verification failed' };
  }
}

async function configuredRelay(): Promise<RelayAdapter> {
  const settings = await getSettings();
  const config = settings.providers[0];
  return providerManager.getProvider({
    ...config,
    apiKey: await getApiKey(settings.keyStorageMode),
  }, { useCache: false }) as RelayAdapter;
}

async function configuredRelayRuntime(): Promise<{ relay: RelayAdapter; config: ProviderConfig }> {
  const settings = await getSettings();
  const config = {
    ...settings.providers[0],
    ...(settings.promptTemplate ? { systemPrompt: settings.promptTemplate } : {}),
    apiKey: await getApiKey(settings.keyStorageMode),
  };
  const relay = providerManager.getProvider(config, { useCache: false }) as RelayAdapter;
  return { relay, config };
}

async function handleTranslationBatch(
  request: TranslationBatchRequest,
  tabId: number,
  frameId: number,
  sender: RuntimeSenderLike,
): Promise<TranslationBatchResult> {
  const cacheEpoch = cacheGeneration();
  await navigationBarriers.get(tabId);
  try { await autoPages.assertLiveDocument(request.sessionId, sender); }
  catch (error) {
    if (error instanceof Error && error.message === 'STALE_PAGE') throw new Error('PAGE_DOCUMENT_NOT_READY');
    throw error;
  }
  const { relay, config } = await configuredRelayRuntime();
  const cached = await Promise.all(request.items.map(async (item) => ({
    item,
    result: await getCached(item.text, request.sourceLang, request.targetLang, config.id),
  })));
  const missing = cached.filter((entry) => !entry.result).map((entry) => entry.item);

  let scheduled: TranslationBatchResult | null = null;
  if (missing.length === 0) {
    recordBatchDiagnostic(cacheOnlyDiagnostic({
      taskId: request.taskId,
      requestId: request.requestId,
      itemCount: request.items.length,
      sourceChars: request.items.reduce((sum, item) => sum + item.text.length, 0),
    }));
  }
  if (missing.length > 0) {
    scheduled = await translationScheduler.submit(
      { ...request, items: missing },
      tabId,
      frameId,
      relay,
      config,
      async () => enforceRelayUsageLimits(config, (await getSettings()).relayUsageLimits),
    );
    const sourceById = new Map(missing.map((item) => [item.id, item.text]));
    await Promise.all(scheduled.items.map(async (item) => {
      if (item.status !== 'completed' || item.translated === undefined) return;
      const source = sourceById.get(item.id);
      if (source === undefined) return;
      await setCache(source, request.sourceLang, request.targetLang, config.id, {
        translated: item.translated,
        provider: config.id,
        cached: false,
      }, cacheEpoch);
    }));
  }

  const scheduledById = new Map(scheduled?.items.map((item) => [item.id, item]) ?? []);
  return combineBatchResult(request, cached.map(({ item, result }) => ({
    id: item.id,
    cachedText: result?.translated ?? null,
    scheduled: scheduledById.get(item.id),
  })), scheduled);
}

async function handleGetModels(): Promise<MessageResponse<ModelListResult>> {
  try {
    const relay = await configuredRelay();
    const data = await singleFlight('models', () => relay.getModels('manual'));
    return { success: true, data };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'MODEL_LIST_FAILED' };
  }
}

async function handleTestConnection(): Promise<MessageResponse<ConnectionTestResult>> {
  try {
    const data = await singleFlight('connection-test', async () => {
      const { relay, config } = await configuredRelayRuntime();
      await enforceRelayUsageLimits(config, (await getSettings()).relayUsageLimits);
      return relay.testConnectionDetailed();
    });
    return { success: true, data };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'CONNECTION_FAILED' };
  }
}

async function handleGetRelayUsage(): Promise<MessageResponse<RelayUsageSummary>> {
  try {
    const settings = await getSettings();
    return { success: true, data: await fetchRelayUsage(settings.providers[0].baseUrl, await getApiKey(settings.keyStorageMode)) };
  } catch (error) {
    return { success: false, error: error instanceof Error && error.message === 'NO_API_KEY' ? 'NO_API_KEY' : 'RELAY_USAGE_UNAVAILABLE' };
  }
}

export async function handleMessage(
  message: Record<string, unknown>,
  sender: RuntimeSenderLike = {},
): Promise<MessageResponse> {
  const extensionId = browser.runtime.id;
  if (!isOwnExtensionSender(sender, extensionId)) return { success: false, error: 'UNTRUSTED_SENDER' };

  switch (message.type) {
    case 'PAGE_AUTO_START':
    case 'PAGE_AUTO_READY':
    case 'PAGE_AUTO_STOP':
    case 'PAGE_AUTO_PAUSE':
    case 'PAGE_AUTO_MODE': {
      try {
        if (sender.tab?.id !== undefined) await navigationBarriers.get(sender.tab.id);
        const state = await autoPages.message(String(message.type), message.payload, sender,
          async () => { if (sender.tab?.id !== undefined) await translationScheduler.cancelTab(sender.tab.id, true); });
        if (['PAGE_AUTO_READY', 'PAGE_AUTO_START'].includes(String(message.type)) && sender.tab?.id !== undefined) {
          await removeOtherDocumentJournals(sender.tab.id, (message.payload as { documentId: string }).documentId);
        }
        return { success: true, data: state };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'AUTO_PAGE_FAILED' };
      }
    }
    case 'TRANSLATE': {
      if (!isTranslateRequest(message.payload)) return { success: false, error: 'INVALID_TRANSLATE_REQUEST' };
      return handleTranslate(message.payload);
    }
    case 'VERIFY_CONFIG':
      if (!isOptionsSender(sender, extensionId)) return { success: false, error: 'OPTIONS_ONLY' };
      return handleVerifyConfig((message.payload as { providerConfig: ProviderConfig }).providerConfig);
    case 'GET_SETTINGS':
      return { success: true, data: await getSettings() };
    case 'GET_SECRET_STATUS': {
      if (!isOptionsSender(sender, extensionId)) return { success: false, error: 'OPTIONS_ONLY' };
      const settings = await getSettings();
      return { success: true, data: await getSecretStatus(settings.keyStorageMode) };
    }
    case 'GET_MODELS':
      if (!isOptionsSender(sender, extensionId)) return { success: false, error: 'OPTIONS_ONLY' };
      return handleGetModels();
    case 'GET_RELAY_USAGE':
      if (!isOptionsSender(sender, extensionId)) return { success: false, error: 'OPTIONS_ONLY' };
      return handleGetRelayUsage();
    case 'TEST_CONNECTION':
      if (!isOptionsSender(sender, extensionId)) return { success: false, error: 'OPTIONS_ONLY' };
      return handleTestConnection();
    case 'TRANSLATE_BATCH': {
      const tabId = sender.tab?.id;
      if (tabId == null) return { success: false, error: 'CONTENT_SCRIPT_REQUIRED' };
      if (!isTranslationBatchRequest(message.payload)) return { success: false, error: 'INVALID_BATCH_REQUEST' };
      try {
        const data = await handleTranslationBatch(
          message.payload as TranslationBatchRequest,
          tabId,
          sender.frameId ?? 0,
          sender,
        );
        return { success: true, data } as MessageResponse<TranslationBatchResult>;
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'BATCH_FAILED' };
      }
    }
    case 'TASK_CONTROL': {
      const tabId = sender.tab?.id;
      const payload = message.payload as { taskId?: string; sessionId?: string; action?: string; generation?: number };
      if (!payload || (payload.generation !== undefined && (!Number.isSafeInteger(payload.generation) || payload.generation < 1))
        || tabId == null || !/^[a-zA-Z0-9-]{8,128}$/.test(payload.taskId ?? '')
        || !/^[a-zA-Z0-9-]{8,128}$/.test(payload.sessionId ?? '')) {
        return { success: false, error: 'INVALID_TASK_CONTROL' };
      }
      const allowed = ['pause', 'resume', 'cancel', 'restore', 'complete', 'suspend'] as const;
      if (!allowed.includes(payload.action as typeof allowed[number])) {
        return { success: false, error: 'INVALID_TASK_CONTROL' };
      }
      const taskId = payload.taskId!;
      const sessionId = payload.sessionId!;
      let journal = await getTaskJournal(taskId, sessionId);
      if (journal && journal.tabId !== tabId) return { success: false, error: 'TASK_NOT_FOUND' };
      if (!journal && payload.action === 'complete') return { success: false, error: 'TASK_NOT_FOUND' };
      try {
        journal = await ensureTaskControl(taskId, sessionId, tabId, payload.action as typeof allowed[number], payload.generation);
      } catch { return { success: false, error: 'TASK_NOT_FOUND' }; }
      const changed = await translationScheduler.control(
        taskId,
        sessionId,
        payload.action as typeof allowed[number],
      );
      return { success: true, data: changed };
    }
    case 'GET_TASK_RECOVERY': {
      const tabId = sender.tab?.id;
      const payload = message.payload as { taskId?: string; sessionId?: string };
      if (tabId == null || !payload.taskId || !payload.sessionId) {
        return { success: false, error: 'INVALID_RECOVERY_REQUEST' };
      }
      const journal = await getTaskJournal(payload.taskId, payload.sessionId);
      return journal?.tabId === tabId
        ? { success: true, data: journal }
        : { success: false, error: 'TASK_NOT_FOUND' };
    }
    case 'SAVE_SETTINGS': {
      if (!isOptionsSender(sender, extensionId)) return { success: false, error: 'OPTIONS_ONLY' };
      try {
        return { success: true, data: await saveSettings(message.payload as Partial<AppSettings>) };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'SAVE_FAILED' };
      }
    }
    case 'UPDATE_RUNTIME_SETTINGS': {
      const payload = message.payload as Partial<AppSettings> | undefined;
      if (!payload || typeof payload !== 'object') return { success: false, error: 'INVALID_SETTINGS' };
      const patch: Partial<AppSettings> = {};
      if (['icon', 'instant', 'modifier', 'off'].includes(String(payload.selectionTriggerMode))) {
        patch.selectionTriggerMode = payload.selectionTriggerMode;
      }
      if (['ctrl', 'alt', 'shift'].includes(String(payload.selectionModifierKey))) {
        patch.selectionModifierKey = payload.selectionModifierKey;
      }
      return { success: true, data: await saveSettings(patch) };
    }
    case 'PROBE_CONTENT_SCRIPT_ISOLATION': {
      if (!isOptionsSender(sender, extensionId)) return { success: false, error: 'OPTIONS_ONLY' };
      const tabId = Number((message.payload as { tabId?: number } | undefined)?.tabId);
      if (!Number.isInteger(tabId) || tabId < 0) return { success: false, error: 'TAB_REQUIRED' };
      let tabUrl: string | undefined;
      try {
        tabUrl = (await browser.tabs.get(tabId)).url;
      } catch {
        return { success: false, error: 'UNSUPPORTED_TAB' };
      }
      if (!isOrdinaryHttpTabUrl(tabUrl)) return { success: false, error: 'UNSUPPORTED_TAB' };
      try {
        const response = await browser.tabs.sendMessage(tabId, { type: 'PROBE_CREDENTIAL_ISOLATION' }) as {
          data?: Record<string, unknown>;
        };
        return { success: true, data: publicCredentialIsolationProbe(response?.data ?? {}) };
      } catch {
        return { success: false, error: 'CONTENT_SCRIPT_MISSING' };
      }
    }
    case 'CLEAR_SECRET':
      if (!isOptionsSender(sender, extensionId)) return { success: false, error: 'OPTIONS_ONLY' };
      await clearApiKey();
      return { success: true, data: null };
    case 'CLEAR_CACHE':
      if (!isOptionsSender(sender, extensionId)) return { success: false, error: 'OPTIONS_ONLY' };
      await clearTranslationCache();
      return { success: true, data: null };
    case 'GET_CACHE_STATS':
      if (!isOptionsSender(sender, extensionId)) return { success: false, error: 'OPTIONS_ONLY' };
      return { success: true, data: await getCacheStats() };
    case 'GET_BATCH_DIAGNOSTICS':
      if (!isOptionsSender(sender, extensionId)) return { success: false, error: 'OPTIONS_ONLY' };
      return { success: true, data: batchDiagnosticsSnapshot() };
    case 'SET_BATCH_DIAGNOSTICS_ENABLED': {
      if (!isOptionsSender(sender, extensionId)) return { success: false, error: 'OPTIONS_ONLY' };
      const enabled = (message.payload as { enabled?: unknown } | undefined)?.enabled === true;
      setBatchDiagnosticsEnabled(enabled);
      return { success: true, data: batchDiagnosticsSnapshot() };
    }
    case 'CLEAR_BATCH_DIAGNOSTICS':
      if (!isOptionsSender(sender, extensionId)) return { success: false, error: 'OPTIONS_ONLY' };
      clearBatchDiagnostics();
      return { success: true, data: batchDiagnosticsSnapshot() };
    default:
      return { success: false, error: `Unknown message type: ${message.type}` };
  }
}
