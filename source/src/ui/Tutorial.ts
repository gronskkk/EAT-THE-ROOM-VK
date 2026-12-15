import { t } from '../i18n';
import type { UIActions } from './UIActions';
import { releaseFocus } from './a11y';
import { icon } from './icons';

export type TutorialMode = 'first' | 'help';

interface StepSpec {
  titleKey: string;
  descKey: string;
  iconName: string;
  artClass: string;
}

const STEPS: StepSpec[] = [
  { titleKey: 'tutorial.title1', descKey: 'tutorial.desc1', iconName: 'mouse', artClass: 'art-move' },
  { titleKey: 'tutorial.title2', descKey: 'tutorial.desc2', iconName: 'sparkle', artClass: 'art-eat' },
  { titleKey: 'tutorial.title3', descKey: 'tutorial.desc3', iconName: 'trophy', artClass: 'art-grow' },
];

/**
 * Short three-step onboarding wizard. Shown automatically before the first
 * run (VK moderation requirement) and re-openable from the menu "?" button.
 */
export class Tutorial {
  readonly root: HTMLElement;
  private panel!: HTMLElement;
  private actions: UIActions;
  private mode: TutorialMode = 'first';
  private step = 0;

  constructor(actions: UIActions) {
    this.actions = actions;
    this.root = document.createElement('div');
    this.root.id = 'modal-tutorial';
    this.root.className = 'modal-layer tutorial-layer';
    this.root.innerHTML = '<div class="modal-backdrop"></div><div class="panel tutorial-panel" data-tutorial-panel></div>';
    this.panel = this.root.querySelector('[data-tutorial-panel]') as HTMLElement;

    this.root.addEventListener('click', (event) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>('[data-tutorial-action]');
      if (!target) return;
      const action = target.dataset.tutorialAction;
      if (action === 'skip') {
        this.actions.onTutorialClose();
      } else if (action === 'prev') {
        if (this.step > 0) {
          this.step -= 1;
          this.render();
        }
      } else if (action === 'next') {
        if (this.step < STEPS.length - 1) {
          this.step += 1;
          this.render();
        }
      } else if (action === 'finish') {
        this.actions.onTutorialClose();
      }
    });
  }

  open(mode: TutorialMode): void {
    this.mode = mode;
    this.step = 0;
    this.render();
    this.setActive(true);
  }

  refreshLanguage(): void {
    if (this.root.classList.contains('active')) this.render();
  }

  private render(): void {
    const step = STEPS[this.step];
    const isFirst = this.step === 0;
    const isLast = this.step === STEPS.length - 1;
    const primaryLabel = isLast ? (this.mode === 'first' ? t('tutorial.start') : t('tutorial.done')) : t('tutorial.next');
    const primaryAction = isLast ? 'finish' : 'next';
    const primaryIcon = isLast ? 'check' : 'arrowRight';

    this.root.setAttribute('aria-label', t('tutorial.aria'));
    this.panel.setAttribute('role', 'dialog');
    this.panel.setAttribute('aria-modal', 'true');
    this.panel.setAttribute('aria-labelledby', 'tutorial-title');
    this.panel.innerHTML = `
      <div class="tutorial-head">
        <div>
          <p class="eyebrow tutorial-eyebrow">${t('tutorial.eyebrow')}</p>
          <span class="tutorial-step-label">${t('tutorial.step', { n: this.step + 1 })}</span>
        </div>
        <button class="icon-btn tutorial-close" type="button" data-tutorial-action="skip" aria-label="${t('tutorial.skip')}">
          ${icon('close', 21)}
        </button>
      </div>

      <div class="tutorial-art ${step.artClass}" aria-hidden="true">
        <span class="tutorial-art-ring ring-one"></span>
        <span class="tutorial-art-ring ring-two"></span>
        <span class="tutorial-art-hole"></span>
        <span class="tutorial-art-icon">${icon(step.iconName, 30)}</span>
        <span class="tutorial-art-dot dot-a"></span>
        <span class="tutorial-art-dot dot-b"></span>
        <span class="tutorial-art-dot dot-c"></span>
      </div>

      <h2 class="panel-title tutorial-title" id="tutorial-title">${t(step.titleKey)}</h2>
      <p class="tutorial-desc">${t(step.descKey)}</p>

      <div class="tutorial-dots" role="presentation">
        ${STEPS.map((_, index) => `<i class="${index === this.step ? 'active' : ''}"></i>`).join('')}
      </div>

      <div class="tutorial-actions">
        ${
          isFirst
            ? `<button class="btn btn-ghost tutorial-btn tutorial-skip" type="button" data-tutorial-action="skip"><span>${t('tutorial.skip')}</span></button>`
            : `<button class="btn btn-ghost tutorial-btn tutorial-prev" type="button" data-tutorial-action="prev"><span class="tutorial-back-arrow">${icon('arrowRight', 20)}</span><span>${t('tutorial.prev')}</span></button>`
        }
        <button class="btn btn-primary tutorial-btn tutorial-next" type="button" data-tutorial-action="${primaryAction}">
          <span>${primaryLabel}</span>${icon(primaryIcon, 20)}
        </button>
      </div>
    `;

    window.setTimeout(() => {
      if (!this.root.classList.contains('active')) return;
      this.panel.querySelector<HTMLButtonElement>('.tutorial-next')?.focus({ preventScroll: true });
    }, 50);
  }

  setActive(active: boolean): void {
    const wasActive = this.root.classList.contains('active');
    if (!active) releaseFocus(this.root);
    this.root.classList.toggle('active', active);
    this.root.inert = !active;
    this.root.setAttribute('aria-hidden', String(!active));
    if (active && !wasActive) {
      window.setTimeout(() => {
        if (this.root.classList.contains('active')) {
          this.panel.querySelector<HTMLButtonElement>('.tutorial-next')?.focus({ preventScroll: true });
        }
      }, 80);
    }
  }
}
