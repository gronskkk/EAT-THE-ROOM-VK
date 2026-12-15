import '@fontsource/fredoka/latin-500.css';
import '@fontsource/fredoka/latin-600.css';
import '@fontsource/fredoka/latin-700.css';
import '@fontsource/nunito/latin-400.css';
import '@fontsource/nunito/latin-600.css';
import '@fontsource/nunito/latin-700.css';
import '@fontsource/nunito/latin-800.css';
import './styles/main.css';

import Phaser from 'phaser';
import { GameScene } from './game/GameScene';
import { SKIN_BY_ID } from './data/skins';
import { AudioManager } from './systems/AudioManager';
import { SaveManager } from './systems/SaveManager';
import { VkPlatform } from './systems/VkPlatform';
import {
  VK_INTERSTITIAL_COOLDOWN_MS,
  VK_REWARDED_COIN_BONUS,
} from './vk-config';
import { coinWordGenitive, getLocale, setLocale, skinName, t, type Locale } from './i18n';
import { UIController } from './ui/UIController';
import { formatScore } from './ui/format';
import type { ToggleSettingKey, UIActions } from './ui/UIActions';
import type {
  Category,
  GameBridge,
  HudState,
  LevelDef,
  RunResult,
  RunSummary,
  TouchStickState,
} from './types';

class GameApp implements GameBridge, UIActions {
  private save = new SaveManager();
  private audio: AudioManager;
  private vk: VkPlatform;
  private ui!: UIController;
  private scene: GameScene | null = null;
  private phaserGame: Phaser.Game | null = null;

  private startPending = false;
  private tutorialPendingStart = false;
  private rewardedAvailable = false;
  private rewardedBusy = false;
  private adInProgress = false;
  private viewHidden = false;
  private externalBlurGuard = 0;

  constructor() {
    this.audio = new AudioManager(this.save.data.settings);
    this.vk = new VkPlatform({
      onViewHide: () => this.handleViewHide(),
      onViewRestore: () => this.handleViewRestore(),
    });
  }

  async boot(): Promise<void> {
    // 1. Connect VK early (no-op outside VK) and restore cloud progress.
    this.save.attachCloud(this.vk);
    await this.vk.init();
    if (this.vk.isAvailable()) {
      await this.save.syncCloud();
    }

    // 2. Apply the (possibly synced) settings before building the UI.
    setLocale(this.save.data.settings.language);
    this.applyDocumentLanguage();
    this.audio.setSettings(this.save.data.settings);

    const uiRoot = document.getElementById('ui-root');
    if (!uiRoot) throw new Error('Missing #ui-root');
    this.ui = new UIController(uiRoot, this);

    window.addEventListener('pointerdown', this.handleFirstGesture, { capture: true, passive: true });
    window.addEventListener('keydown', this.handleKeyDown);
    document.addEventListener('visibilitychange', this.handleVisibility);
    window.addEventListener('blur', this.handleWindowBlur);
    window.addEventListener('pagehide', this.handlePageHide);

    // Make sure the local Fredoka/Nunito files are ready before Phaser bakes
    // any canvas text (floating score popups). Never block the boot for long.
    try {
      await Promise.race([
        document.fonts.ready,
        new Promise<void>((resolve) => window.setTimeout(resolve, 1200)),
      ]);
    } catch {
      // Font loading API unavailable — system fallbacks are fine.
    }
    this.startPhaser();
    void this.refreshRewardedAvailability();
  }

  private applyDocumentLanguage(): void {
    const language = getLocale();
    document.documentElement.lang = language;
    document.title = t('meta.title');
    const meta = document.querySelector('meta[name="description"]');
    if (meta) meta.setAttribute('content', t('meta.description'));
  }

  private startPhaser(): void {
    const skinId = this.save.data.selectedSkin;
    this.phaserGame = new Phaser.Game({
      type: Phaser.AUTO,
      parent: 'game-root',
      backgroundColor: '#0f0a22',
      banner: false,
      disableContextMenu: true,
      scale: {
        mode: Phaser.Scale.RESIZE,
        autoCenter: Phaser.Scale.CENTER_BOTH,
        width: window.innerWidth,
        height: window.innerHeight,
      },
      render: {
        antialias: true,
        roundPixels: false,
        powerPreference: 'high-performance',
      },
      fps: {
        target: 60,
        min: 30,
        smoothStep: true,
      },
      audio: { noAudio: true },
      scene: [GameScene],
      callbacks: {
        preBoot: (game) => {
          game.registry.set('bridge', this);
          game.registry.set('skinId', skinId);
        },
      },
    });

    // Music scheduling is driven by the main loop (works on every screen).
    this.phaserGame.events.on(Phaser.Core.Events.PRE_STEP, (_time: number, delta: number) => {
      const gameplay = this.scene?.currentState === 'playing';
      this.audio.update(delta, gameplay ? 'game' : 'menu');
    });
  }

  // ── First gesture unlocks Web Audio ─────────────────────────────────────
  private handleFirstGesture = (): void => {
    this.audio.unlock();
  };

  private handleWindowBlur = (): void => {
    if (Date.now() < this.externalBlurGuard) return;
    if (this.scene?.currentState === 'playing') this.onPause();
  };

  private handleVisibility = (): void => {
    if (document.hidden) {
      if (this.scene?.currentState === 'playing') this.onPause();
    }
  };

  /** VK Bridge: VKWebAppViewHide — mini app / WebView went to background. */
  private handleViewHide(): void {
    this.viewHidden = true;
    this.audio.setExternallyMuted(true);
    if (this.scene?.currentState === 'playing') this.onPause();
  }

  /** VK Bridge: VKWebAppViewRestore — player is back; stays on the pause screen. */
  private handleViewRestore(): void {
    this.viewHidden = false;
    if (!this.adInProgress) this.audio.setExternallyMuted(false);
  }

  private handlePageHide = (): void => {
    this.save.flushCloud();
  };

  private handleKeyDown = (event: KeyboardEvent): void => {
    if (!this.audio.isUnlocked) this.audio.unlock();
    if (event.repeat) return;
    if (event.code === 'Escape' || event.key === 'Escape') {
      if (this.ui.hasModal) {
        event.preventDefault();
        if (this.ui.modalName === 'shop') this.onShopClose();
        else if (this.ui.modalName === 'tutorial') this.onTutorialClose();
        else this.onSettingsClose();
        return;
      }
      const state = this.scene?.currentState;
      if (state === 'playing') {
        event.preventDefault();
        this.onPause();
      } else if (state === 'paused') {
        event.preventDefault();
        this.onResume();
      }
    } else if ((event.key === 'p' || event.key === 'P') && !this.ui.hasModal) {
      const state = this.scene?.currentState;
      if (state === 'playing') this.onPause();
      else if (state === 'paused') this.onResume();
    }
  };

  // ── GameBridge (called by GameScene) ────────────────────────────────────
  onSceneReady(scene: unknown): void {
    this.scene = scene as GameScene;
    this.scene.setSkin(this.save.data.selectedSkin);
    this.scene.setSensitivity(this.save.data.settings.sensitivity);
    this.ui.showMenu(this.save.data);
  }

  onHud(state: HudState): void {
    this.ui.updateHud(state);
  }

  onTouchStick(stick: TouchStickState | null): void {
    this.ui.updateTouchStick(stick);
  }

  onLevelUp(level: LevelDef): void {
    this.ui.showLevelUp(level);
    this.audio.playLevelUp();
    this.audio.vibrate([18, 35, 28]);
  }

  onObjectEaten(payload: {
    x: number;
    y: number;
    points: number;
    combo: number;
    category: Category;
    radius: number;
  }): void {
    switch (payload.category) {
      case 'tiny':
      case 'small':
        this.audio.playEatSmall(payload.combo);
        break;
      case 'medium':
        this.audio.playEatMedium();
        break;
      case 'large':
        this.audio.playEatBig();
        this.audio.vibrate(16);
        break;
      case 'massive':
        this.audio.playEatBig();
        this.audio.playEatMedium();
        this.audio.vibrate([22, 30, 35]);
        break;
    }
  }

  onTimerTick(_secondsLeft: number): void {
    this.audio.playTick();
  }

  onGameOver(summary: RunSummary): void {
    this.audio.setMusicPaused(false);

    const data = this.save.data;
    const previousBest = data.bestScore;
    const isNewBest = summary.score > previousBest && summary.score > 0;
    data.bestScore = Math.max(previousBest, summary.score);
    data.coins += summary.coinsEarned;
    data.totalObjects += summary.objectsEaten;
    data.gamesPlayed += 1;
    data.bestLevel = Math.max(data.bestLevel, summary.maxLevel);
    this.save.save(true);

    const result: RunResult = {
      ...summary,
      isNewBest,
      bestScore: data.bestScore,
      totalCoins: data.coins,
    };
    this.audio.playGameOver();
    this.audio.vibrate([30, 40, 70]);
    this.ui.showGameOver(result);
    // Coin reward jingle lands just after the result card slides in.
    window.setTimeout(() => {
      if (this.ui.baseScreen === 'gameover') this.audio.playCoin();
    }, 480);
  }

  // ── UIActions ───────────────────────────────────────────────────────────
  onUiSound(): void {
    this.audio.playClick();
  }

  onPlay(): void {
    if (this.startPending) return;
    // VK moderation requirement: a short how-to-play tutorial for new players.
    if (!this.save.data.tutorialSeen) {
      this.tutorialPendingStart = true;
      this.ui.openTutorial('first');
      return;
    }
    void this.beginRunActual();
  }

  onRetry(): void {
    void this.beginRunActual();
  }

  onMenu(): void {
    this.audio.setMusicPaused(false);
    this.scene?.endToMenu();
    this.ui.showMenu(this.save.data);
  }

  onHelp(): void {
    this.tutorialPendingStart = false;
    this.ui.openTutorial('help');
  }

  onTutorialClose(): void {
    const shouldStart = this.tutorialPendingStart;
    this.tutorialPendingStart = false;
    if (!this.save.data.tutorialSeen) {
      this.save.data.tutorialSeen = true;
      this.save.save(true);
    }
    this.ui.closeModal();
    if (shouldStart) {
      void this.beginRunActual();
    } else if (this.ui.baseScreen === 'menu') {
      this.ui.refreshMenu(this.save.data);
    }
  }

  onPause(): void {
    if (!this.scene || this.scene.currentState !== 'playing') return;
    this.scene.pauseGame();
    this.audio.setMusicPaused(true);
    this.ui.showPause();
  }

  onResume(): void {
    if (!this.scene || this.scene.currentState !== 'paused') return;
    this.scene.resumeGame();
    this.audio.setMusicPaused(false);
    this.ui.resumeHud();
  }

  onQuit(): void {
    this.tutorialPendingStart = false;
    this.audio.setMusicPaused(false);
    this.scene?.endToMenu();
    this.ui.showMenu(this.save.data);
  }

  onShopOpen(): void {
    if (this.ui.baseScreen !== 'menu') return;
    this.ui.openShop(this.save.data, this.rewardedAvailable, this.rewardedBusy);
    // VK requires checking ad availability before offering a rewarded button.
    void this.refreshRewardedAvailability();
  }

  onShopClose(): void {
    this.ui.closeModal();
    this.ui.refreshMenu(this.save.data);
  }

  onSettingsOpen(): void {
    this.ui.openSettings(this.save.data);
  }

  onSettingsClose(): void {
    this.ui.closeModal();
    if (this.ui.baseScreen === 'menu') this.ui.refreshMenu(this.save.data);
  }

  onOpenLink(url: string): void {
    if (!/^(https?:\/\/|mailto:|tel:)/i.test(url)) return;
    try {
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      // Some embedded WebViews disallow popups; the link simply does nothing.
    }
  }

  onToggleSetting(key: ToggleSettingKey, value: boolean): void {
    this.save.data.settings[key] = value;
    this.audio.setSettings(this.save.data.settings);
    this.save.save();
    this.ui.refreshSettings(this.save.data);
    if (key === 'sound' && value) this.audio.playClick();
    if (key === 'vibration' && value) this.audio.vibrate(22);
  }

  onSensitivityChange(value: number, commit: boolean): void {
    const safe = Math.min(1.5, Math.max(0.5, Math.round(value * 100) / 100));
    this.save.data.settings.sensitivity = safe;
    this.scene?.setSensitivity(safe);
    // Applied live while dragging; written to LocalStorage / VK Storage on commit.
    if (commit) this.save.save();
  }

  onLanguageChange(language: Locale): void {
    if (language === getLocale()) return;
    this.save.data.settings.language = language;
    setLocale(language);
    this.save.save();
    this.applyDocumentLanguage();
    this.audio.setSettings(this.save.data.settings);
    this.ui.applyLanguage(this.save.data, language);
  }

  onBuyOrSelectSkin(skinId: string): void {
    const skin = SKIN_BY_ID[skinId];
    if (!skin) return;
    const data = this.save.data;
    const owned = data.ownedSkins.includes(skinId);
    const name = skinName(skinId);

    if (owned) {
      if (data.selectedSkin === skinId) return;
      data.selectedSkin = skinId;
      this.save.save();
      this.scene?.setSkin(skinId);
      this.audio.vibrate(12);
      this.ui.refreshShop(data, this.rewardedAvailable, this.rewardedBusy);
      this.ui.showToast(t('toast.skinEquipped', { name }), 'success', 'sparkle');
      return;
    }

    if (data.coins < skin.price) {
      const missing = skin.price - data.coins;
      this.audio.playDenied();
      this.ui.shakeSkin(skinId);
      this.ui.showToast(
        t('toast.notEnoughCoins', {
          n: missing,
          word: coinWordGenitive(missing),
          skin: name,
        }),
        'warn',
        'coin',
      );
      return;
    }

    data.coins -= skin.price;
    data.ownedSkins.push(skinId);
    data.selectedSkin = skinId;
    this.save.save();
    this.scene?.setSkin(skinId);
    this.audio.playPurchase();
    this.audio.vibrate([18, 28, 24]);
    this.ui.refreshShop(data, this.rewardedAvailable, this.rewardedBusy);
    this.ui.showToast(t('toast.skinUnlocked', { name }), 'success', 'sparkle');
  }

  onWatchRewarded(): void {
    if (this.rewardedBusy || !this.rewardedAvailable || !this.vk.isAvailable()) return;
    this.rewardedBusy = true;
    this.ui.refreshShop(this.save.data, this.rewardedAvailable, true);
    void (async () => {
      let rewarded = false;
      try {
        rewarded = await this.runWithAdMute(() => this.vk.showRewardedAd());
      } catch {
        rewarded = false;
      }
      this.rewardedBusy = false;
      if (rewarded) {
        this.save.data.coins += VK_REWARDED_COIN_BONUS;
        this.save.save(true);
        this.audio.playCoin();
        this.ui.showToast(t('toast.rewardAdded', { n: VK_REWARDED_COIN_BONUS }), 'success', 'coin');
      }
      this.ui.refreshShop(this.save.data, this.rewardedAvailable, false);
      void this.refreshRewardedAvailability();
    })();
  }

  onShare(result: RunResult): void {
    void this.shareResult(result);
  }

  private async shareResult(result: RunResult): Promise<void> {
    const text = t('share.text', { score: formatScore(result.score) });
    const link = this.vk.getShareLink();

    if (this.vk.isAvailable()) {
      const shared = await this.vk.share(link);
      if (shared) {
        this.ui.showToast(t('toast.shareDone'), 'success', 'share');
        return;
      }
    }

    // Outside VK (or if VK share is unavailable): on touch devices use the
    // native share sheet; on desktop copy the result + link to the clipboard.
    const prefersNativeShare =
      typeof navigator.share === 'function' && Boolean(window.matchMedia?.('(pointer: coarse)').matches);

    const tryNativeShare = async (): Promise<boolean> => {
      if (typeof navigator.share !== 'function') return false;
      try {
        await navigator.share({ title: t('meta.title'), text, url: link });
        this.ui.showToast(t('toast.shareDone'), 'success', 'share');
        return true;
      } catch (error) {
        // AbortError means the player simply closed the share sheet.
        if ((error as DOMException | undefined)?.name === 'AbortError') return true;
        return false;
      }
    };

    if (prefersNativeShare && (await tryNativeShare())) return;

    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(`${text} ${link}`);
        this.ui.showToast(t('toast.shareCopied'), 'success', 'share');
        return;
      }
    } catch {
      // fall through to native share / warning toast
    }

    if (!prefersNativeShare && (await tryNativeShare())) return;
    this.ui.showToast(t('toast.shareUnavailable'), 'warn', 'share');
  }

  // ── Session orchestration & VK ads ──────────────────────────────────────
  private async beginRunActual(): Promise<void> {
    if (this.startPending || !this.scene) return;
    if (this.scene.currentState === 'playing') return;
    this.startPending = true;

    try {
      // Interstitial only between runs: never on the first run, never during
      // gameplay and not more than once per minute.
      const data = this.save.data;
      const canShowAd =
        this.vk.isAvailable() &&
        data.gamesPlayed > 0 &&
        Date.now() - data.lastInterstitialAt >= VK_INTERSTITIAL_COOLDOWN_MS;
      if (canShowAd) {
        const shown = await this.runWithAdMute(() => this.vk.showInterstitial());
        if (shown) {
          data.lastInterstitialAt = Date.now();
          this.save.save();
        }
      }
      this.launchSession();
    } finally {
      this.startPending = false;
    }
  }

  private launchSession(): void {
    if (!this.scene) return;
    this.audio.unlock();
    this.audio.setMusicPaused(false);
    this.tutorialPendingStart = false;
    // HUD must be active before the scene emits its first snapshot.
    this.ui.showHud();
    this.scene.startSession();
    // Avoid the window-blur that some browsers fire when focus moves into
    // the canvas after an overlay button click.
    this.externalBlurGuard = Date.now() + 250;
  }

  private async runWithAdMute<T>(action: () => Promise<T>): Promise<T> {
    this.adInProgress = true;
    this.audio.setExternallyMuted(true);
    try {
      return await action();
    } finally {
      this.adInProgress = false;
      if (!this.viewHidden) this.audio.setExternallyMuted(false);
    }
  }

  private async refreshRewardedAvailability(): Promise<void> {
    const available = this.vk.isAvailable() ? await this.vk.checkRewardedAd() : false;
    if (available === this.rewardedAvailable) return;
    this.rewardedAvailable = available;
    if (this.ui.modalName === 'shop') {
      this.ui.refreshShop(this.save.data, this.rewardedAvailable, this.rewardedBusy);
    }
  }
}

const app = new GameApp();
if (import.meta.env.DEV) {
  // Development-only handle for automated smoke tests and balance tuning.
  (window as unknown as { __EAT_THE_ROOM__?: unknown }).__EAT_THE_ROOM__ = app;
}
void app.boot().catch((error) => {
  console.error('[EAT THE ROOM] Failed to start:', error);
  const root = document.getElementById('ui-root');
  if (root) {
    root.innerHTML = `
      <div class="screen loading-screen active">
        <div class="loading-inner">
          <div class="loading-title">${t('meta.title')}</div>
          <div class="loading-sub">${t('app.loadError')}</div>
        </div>
      </div>
    `;
  }
});
