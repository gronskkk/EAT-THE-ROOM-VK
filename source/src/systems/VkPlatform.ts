import type { CloudSaveProvider } from './SaveManager';
import type { SaveData } from '../types';
import { VK_CLOUD_KEY } from '../vk-config';

type AnyRecord = Record<string, unknown>;

export interface VkBridgeLike {
  send(method: string, params?: AnyRecord): Promise<unknown>;
  subscribe?(listener: (event: { detail?: { type?: string; data?: unknown } }) => void): void;
  unsubscribe?(listener: (event: { detail?: { type?: string; data?: unknown } }) => void): void;
}

declare global {
  interface Window {
    vkBridge?: VkBridgeLike;
    __vkInitSent?: boolean;
  }
}

export interface VkPlatformCallbacks {
  onViewHide?: () => void;
  onViewRestore?: () => void;
}

const VK_HOST_RE = /(^|\.)(vk\.com|vk\.ru|vk\.me|userapi\.com|ok\.ru|vk-apps\.com|vk-cdn\.net|vk-portal\.net)$/i;

/** Mirrors the early-detection logic in index.html. */
export function looksLikeVkEnvironment(): boolean {
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('vk') === '1') return true;
    if (params.has('vk_app_id') || params.has('vk_user_id')) return true;
    return VK_HOST_RE.test(window.location.hostname);
  } catch {
    return false;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(`${label} timeout`)), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function asRecord(value: unknown): AnyRecord | null {
  return value && typeof value === 'object' ? (value as AnyRecord) : null;
}

/**
 * VK Games platform layer built on the official VK Bridge.
 *
 * Outside VK (local preview / offline hosting) every method is a safe no-op,
 * so the very same build keeps working as a regular web game.
 *
 * Responsibilities:
 *  - confirms the VK launch environment via VKWebAppGetLaunchParams;
 *  - VK Storage cloud progress (CloudSaveProvider);
 *  - VKWebAppViewHide / VKWebAppViewRestore lifecycle events;
 *  - native ads: rewarded and interstitial between runs;
 *  - VKWebAppShare for the result screen.
 *
 * VKWebAppInit itself is sent as early as possible by an inline snippet in
 * index.html, before the game bundle starts loading.
 */
export class VkPlatform implements CloudSaveProvider {
  private bridge: VkBridgeLike | null = null;
  private callbacks: VkPlatformCallbacks;
  private launchParams: AnyRecord | null = null;
  private available = false;
  private adBusy = false;
  private subscribed: ((event: { detail?: { type?: string; data?: unknown } }) => void) | null = null;

  constructor(callbacks: VkPlatformCallbacks = {}) {
    this.callbacks = callbacks;
  }

  get appId(): number | null {
    const fromParams = this.launchParams?.vk_app_id;
    if (typeof fromParams === 'number' && Number.isFinite(fromParams)) return fromParams;
    if (typeof fromParams === 'string' && /^\d+$/.test(fromParams)) return Number(fromParams);
    try {
      const fromUrl = new URLSearchParams(window.location.search).get('vk_app_id');
      if (fromUrl && /^\d+$/.test(fromUrl)) return Number(fromUrl);
    } catch {
      // ignore
    }
    return null;
  }

  get userId(): number | null {
    const fromParams = this.launchParams?.vk_user_id;
    if (typeof fromParams === 'number' && Number.isFinite(fromParams)) return fromParams;
    if (typeof fromParams === 'string' && /^\d+$/.test(fromParams)) return Number(fromParams);
    return null;
  }

  /**
   * Detects the VK environment. Resolves true only when VK Bridge answered
   * VKWebAppGetLaunchParams; on ordinary hosts it resolves false immediately.
   */
  async init(): Promise<boolean> {
    const bridge = window.vkBridge;
    if (!bridge || typeof bridge.send !== 'function' || !looksLikeVkEnvironment()) {
      this.available = false;
      return false;
    }
    this.bridge = bridge;

    // Normally index.html has already sent VKWebAppInit. This is just a safety
    // net in case the inline bootstrap could not run for some reason.
    if (!window.__vkInitSent) {
      window.__vkInitSent = true;
      try {
        void Promise.resolve(bridge.send('VKWebAppInit', {})).catch(() => undefined);
      } catch {
        // ignore
      }
    }

    this.subscribeLifecycle(bridge);

    try {
      const response = await withTimeout(
        bridge.send('VKWebAppGetLaunchParams', {}),
        3500,
        'VKWebAppGetLaunchParams',
      );
      const params = asRecord(response);
      if (!params) throw new Error('Empty launch params');
      this.launchParams = params;
      this.available = true;
      return true;
    } catch (error) {
      // Fallback: VK always appends signed launch parameters to the iframe URL.
      // If getLaunchParams is unavailable in an older client, trust the URL.
      try {
        const urlParams = new URLSearchParams(window.location.search);
        if (urlParams.has('vk_app_id') || urlParams.has('vk_user_id')) {
          this.launchParams = {
            vk_app_id: urlParams.get('vk_app_id') ?? undefined,
            vk_user_id: urlParams.get('vk_user_id') ?? undefined,
          };
          this.available = true;
          return true;
        }
      } catch {
        // ignore
      }
      console.warn('[VK] VK Bridge не ответил, игра работает в локальном режиме:', error);
      this.available = false;
      return false;
    }
  }

  private subscribeLifecycle(bridge: VkBridgeLike): void {
    if (!bridge.subscribe || this.subscribed) return;
    this.subscribed = (event) => {
      const type = event?.detail?.type;
      if (type === 'VKWebAppViewHide') this.callbacks.onViewHide?.();
      else if (type === 'VKWebAppViewRestore') this.callbacks.onViewRestore?.();
    };
    try {
      bridge.subscribe(this.subscribed);
    } catch {
      this.subscribed = null;
    }
  }

  // ── Cloud saves (VK Storage) ─────────────────────────────────────────────
  isAvailable(): boolean {
    return this.available;
  }

  async loadCloud(): Promise<Partial<SaveData> | null> {
    if (!this.available || !this.bridge) return null;
    try {
      const response = await withTimeout(
        this.bridge.send('VKWebAppStorageGet', { keys: [VK_CLOUD_KEY] }),
        5000,
        'VKWebAppStorageGet',
      );
      const record = asRecord(response);
      const keys = record?.keys;
      if (!Array.isArray(keys)) return null;
      const entry = keys.find((item) => asRecord(item)?.key === VK_CLOUD_KEY);
      const value = asRecord(entry)?.value;
      if (typeof value !== 'string' || value.length === 0) return null;
      const parsed: unknown = JSON.parse(value);
      return asRecord(parsed) ? (parsed as Partial<SaveData>) : null;
    } catch (error) {
      console.warn('[VK] Не удалось прочитать облачное сохранение:', error);
      return null;
    }
  }

  async saveCloud(data: SaveData): Promise<void> {
    if (!this.available || !this.bridge) return;
    try {
      const value = JSON.stringify(data);
      await withTimeout(
        this.bridge.send('VKWebAppStorageSet', { key: VK_CLOUD_KEY, value }),
        5000,
        'VKWebAppStorageSet',
      );
    } catch (error) {
      console.warn('[VK] Не удалось сохранить прогресс в VK Storage:', error);
    }
  }

  // ── Sharing ──────────────────────────────────────────────────────────────
  /** Link to the VK mini app (https://vk.com/app<id>) or the current page. */
  getShareLink(): string {
    const id = this.appId;
    if (id) return `https://vk.com/app${id}`;
    try {
      const url = new URL(window.location.href);
      url.search = '';
      url.hash = '';
      return url.toString();
    } catch {
      return window.location.href;
    }
  }

  /** Opens VK's native share dialog. Resolves false if unavailable/cancelled. */
  async share(link: string): Promise<boolean> {
    if (!this.available || !this.bridge) return false;
    try {
      await withTimeout(this.bridge.send('VKWebAppShare', { link }), 120_000, 'VKWebAppShare');
      return true;
    } catch (error) {
      console.warn('[VK] VKWebAppShare недоступен:', error);
      return false;
    }
  }

  // ── Native ads ───────────────────────────────────────────────────────────
  /**
   * Rewarded button may only be shown when VK confirms that ad materials are
   * ready (official VK requirement).
   */
  async checkRewardedAd(): Promise<boolean> {
    if (!this.available || !this.bridge) return false;
    try {
      const response = await withTimeout(
        this.bridge.send('VKWebAppCheckNativeAds', { ad_format: 'reward' }),
        5000,
        'VKWebAppCheckNativeAds',
      );
      return asRecord(response)?.result === true;
    } catch {
      return false;
    }
  }

  async showRewardedAd(): Promise<boolean> {
    return this.showNativeAd('reward');
  }

  async showInterstitial(): Promise<boolean> {
    return this.showNativeAd('interstitial');
  }

  private async showNativeAd(format: 'reward' | 'interstitial'): Promise<boolean> {
    if (!this.available || !this.bridge || this.adBusy) return false;
    this.adBusy = true;
    try {
      const response = await withTimeout(
        this.bridge.send('VKWebAppShowNativeAds', { ad_format: format }),
        180_000,
        'VKWebAppShowNativeAds',
      );
      return asRecord(response)?.result === true;
    } catch (error) {
      console.warn(`[VK] Реклама ${format} не показана:`, error);
      return false;
    } finally {
      this.adBusy = false;
    }
  }
}
