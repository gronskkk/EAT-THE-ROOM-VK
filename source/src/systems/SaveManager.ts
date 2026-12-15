import type { SaveData, Settings } from '../types';
import { DEFAULT_SKIN_ID, SKIN_BY_ID } from '../data/skins';
import { isLocale, type Locale } from '../i18n';

const STORAGE_KEY = 'eat-the-room-save-v1';
const SAVE_VERSION = 3;

export interface CloudSaveProvider {
  isAvailable(): boolean;
  loadCloud(): Promise<Partial<SaveData> | null>;
  saveCloud(data: SaveData): Promise<void>;
}

export function defaultSettings(): Settings {
  return { sound: true, music: true, vibration: true, language: 'ru', sensitivity: 1 };
}

export function defaultSave(): SaveData {
  return {
    version: SAVE_VERSION,
    bestScore: 0,
    coins: 0,
    ownedSkins: [DEFAULT_SKIN_ID],
    selectedSkin: DEFAULT_SKIN_ID,
    settings: defaultSettings(),
    totalObjects: 0,
    gamesPlayed: 0,
    bestLevel: 1,
    tutorialSeen: false,
    lastInterstitialAt: 0,
  };
}

function finiteNumber(value: unknown, fallback: number, min = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(min, value);
  return fallback;
}

function sanitize(raw: unknown): SaveData {
  const base = defaultSave();
  if (!raw || typeof raw !== 'object') return base;
  const data = raw as Partial<SaveData>;
  const owned = new Set<string>([DEFAULT_SKIN_ID]);
  if (Array.isArray(data.ownedSkins)) {
    for (const id of data.ownedSkins) {
      if (typeof id === 'string' && SKIN_BY_ID[id]) owned.add(id);
    }
  }
  const selected =
    typeof data.selectedSkin === 'string' && owned.has(data.selectedSkin) && SKIN_BY_ID[data.selectedSkin]
      ? data.selectedSkin
      : DEFAULT_SKIN_ID;
  const settingsRaw = (data.settings ?? {}) as Partial<Settings>;
  // Russian is always the fallback; English is used only when explicitly saved.
  const language: Locale = isLocale(settingsRaw.language) ? settingsRaw.language : 'ru';
  // Older saves have no sensitivity value — default to the comfortable 100%.
  const sensitivity = Math.min(
    1.5,
    Math.max(0.5, Math.round(finiteNumber(settingsRaw.sensitivity, 1, 0.5) / 0.05) * 0.05),
  );
  return {
    version: SAVE_VERSION,
    bestScore: Math.floor(finiteNumber(data.bestScore, 0)),
    coins: Math.floor(finiteNumber(data.coins, 0)),
    ownedSkins: [...owned],
    selectedSkin: selected,
    settings: {
      sound: typeof settingsRaw.sound === 'boolean' ? settingsRaw.sound : true,
      music: typeof settingsRaw.music === 'boolean' ? settingsRaw.music : true,
      vibration: typeof settingsRaw.vibration === 'boolean' ? settingsRaw.vibration : true,
      language,
      sensitivity,
    },
    totalObjects: Math.floor(finiteNumber(data.totalObjects, 0)),
    gamesPlayed: Math.floor(finiteNumber(data.gamesPlayed, 0)),
    bestLevel: Math.min(7, Math.max(1, Math.floor(finiteNumber(data.bestLevel, 1, 1)))),
    tutorialSeen: data.tutorialSeen === true,
    lastInterstitialAt: finiteNumber(data.lastInterstitialAt, 0),
  };
}

function progressScore(save: SaveData): number {
  return save.bestScore * 10 + save.totalObjects * 3 + save.gamesPlayed * 40 + save.coins;
}

/**
 * Single source of truth for meta progress.
 * LocalStorage always works offline; when VK Bridge is available the same data
 * is transparently mirrored to VK Storage through a CloudSaveProvider.
 */
export class SaveManager {
  data: SaveData = defaultSave();
  private cloud: CloudSaveProvider | null = null;
  private saveTimer: number | null = null;
  private cloudPending = false;

  constructor() {
    this.loadLocal();
  }

  loadLocal(): SaveData {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      this.data = raw ? sanitize(JSON.parse(raw)) : defaultSave();
    } catch {
      this.data = defaultSave();
    }
    return this.data;
  }

  attachCloud(cloud: CloudSaveProvider | null): void {
    this.cloud = cloud;
  }

  /**
   * Pulls the VK Storage save and keeps whichever progress is further along.
   * Owned skins are unioned so purchases from another device are never lost.
   */
  async syncCloud(): Promise<boolean> {
    if (!this.cloud || !this.cloud.isAvailable()) return false;
    try {
      const remoteRaw = await this.cloud.loadCloud();
      if (!remoteRaw) {
        await this.cloud.saveCloud({ ...this.data });
        return false;
      }
      const remote = sanitize(remoteRaw);
      if (progressScore(remote) > progressScore(this.data)) {
        const owned = new Set<string>([...this.data.ownedSkins, ...remote.ownedSkins]);
        remote.ownedSkins = [...owned];
        if (!remote.ownedSkins.includes(remote.selectedSkin)) remote.selectedSkin = DEFAULT_SKIN_ID;
        this.data = remote;
        this.writeLocal();
        return true;
      }
      // Local progress is ahead (or equal): mirror it to VK Storage.
      await this.cloud.saveCloud({ ...this.data });
      return false;
    } catch (error) {
      console.warn('[SaveManager] VK cloud sync skipped:', error);
      return false;
    }
  }

  /** Writes LocalStorage immediately and debounces the VK Storage write. */
  save(immediateCloud = false): void {
    this.writeLocal();
    if (!this.cloud || !this.cloud.isAvailable()) return;
    this.cloudPending = true;
    if (immediateCloud) {
      this.flushCloud();
      return;
    }
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      this.flushCloud();
    }, 450);
  }

  flushCloud(): void {
    if (!this.cloud || !this.cloud.isAvailable() || !this.cloudPending) return;
    this.cloudPending = false;
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    void this.cloud.saveCloud({ ...this.data }).catch((error) => {
      console.warn('[SaveManager] VK cloud save failed:', error);
    });
  }

  resetProgress(): void {
    const settings = { ...this.data.settings };
    this.data = { ...defaultSave(), settings, tutorialSeen: true };
    this.save(true);
  }

  private writeLocal(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.data));
    } catch {
      // Private mode / storage full — the session still works in memory.
    }
  }
}
