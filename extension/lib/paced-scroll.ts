/**
 * Smooth auto-scroller.
 *
 * Uses requestAnimationFrame when visible. Only when the user explicitly opts
 * into background capture (`backgroundAllowed() === true`) does it arm a
 * bounded setTimeout fallback so unfocused or minimized tabs keep advancing.
 */
export const MAX_FRAME_DISTANCE = 160;
export const BACKGROUND_TICK_MS = 200;
export const SCROLL_RATE = Object.freeze({ min: 40, max: 2000, default: 360 });

export function validScrollRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= SCROLL_RATE.min && value <= SCROLL_RATE.max;
}

export class PacedScroller {
  private target: HTMLElement | null = null;
  private frame: number | null = null;
  private timer: number | null = null;
  private generation = 0;
  private lastFrame = 0;
  private velocity = 0;
  private fraction = 0;

  constructor(
    private readonly rate: () => number,
    private readonly allowed: () => boolean,
    private readonly moved: (target: HTMLElement) => void,
    private readonly stalled: (target: HTMLElement, atEnd: boolean) => void,
    private readonly backgroundAllowed: () => boolean = () => false,
  ) {}

  get running(): boolean {
    return this.target !== null;
  }

  run(target: HTMLElement): void {
    if (this.target === target) return;
    this.stop();
    this.target = target;
    this.lastFrame = performance.now();
    this.schedule();
  }

  stop(): void {
    this.generation += 1;
    if (this.frame !== null) window.cancelAnimationFrame(this.frame);
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.frame = null;
    this.timer = null;
    this.target = null;
    this.velocity = 0;
    this.fraction = 0;
  }

  private schedule(): void {
    if (!this.target) return;
    const generation = ++this.generation;
    const step = (): void => {
      if (generation !== this.generation || !this.target) return;
      if (this.frame !== null) window.cancelAnimationFrame(this.frame);
      if (this.timer !== null) window.clearTimeout(this.timer);
      this.frame = null;
      this.timer = null;
      const now = performance.now();
      const maxElapsed = this.backgroundAllowed() ? 250 : 100;
      const elapsed = Math.max(0, Math.min(maxElapsed, now - this.lastFrame));
      this.lastFrame = now;
      const target = this.target;
      if (this.allowed() && target.isConnected) {
        this.velocity += (this.rate() - this.velocity) * Math.min(1, elapsed / 120);
        this.fraction += Math.min(MAX_FRAME_DISTANCE, (this.velocity * elapsed) / 1000);
        const distance = Math.floor(this.fraction);
        this.fraction -= distance;
        if (distance > 0) {
          const before = target.scrollTop;
          const atEndBefore = before + target.clientHeight >= target.scrollHeight - 2;
          if (typeof target.scrollBy === 'function') {
            target.scrollBy({ top: distance, behavior: 'instant' });
          }
          const after = target.scrollTop;
          if (after > before) {
            this.moved(target);
          } else {
            const atEndAfter = after + target.clientHeight >= target.scrollHeight - 2;
            this.stalled(target, atEndBefore || atEndAfter);
          }
        }
      } else {
        this.velocity = 0;
        this.fraction = 0;
      }
      if (this.target && generation === this.generation) this.schedule();
    };
    this.frame = window.requestAnimationFrame(step);
    if (this.backgroundAllowed()) {
      this.timer = window.setTimeout(step, BACKGROUND_TICK_MS);
    }
  }
}
