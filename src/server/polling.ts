import { GrammyError } from "grammy";

export interface PollerOptions {
  // Pause before the given retry (1 = first).
  retryMs: (attempt: number) => number;
  // How often to repeat the reminder while a conflict lasts.
  reminderMs: number;
  isStopping: () => boolean;
  onConflict: () => void;
  onStillConflicting: (durationMs: number) => void;
  onTookOver: (durationMs: number) => void;
}

export function isConflict(err: unknown): boolean {
  return err instanceof GrammyError && err.error_code === 409;
}

// Keeps Telegram long polling alive through 409 conflicts (another copy polling the same token).
// It never gives up: exiting would also take down the companion API, and a hosting platform would
// restart the process straight back into the same conflict.
export class TelegramPoller {
  private conflictSince: number | null = null;
  private lastReminder = 0;
  private attempts = 0;

  constructor(private readonly options: PollerOptions) {}

  // Call after every completed getUpdates: the only proof that this copy is the one receiving messages.
  polled(): void {
    if (this.conflictSince === null) return;
    const duration = Date.now() - this.conflictSince;
    this.conflictSince = null;
    this.attempts = 0;
    this.options.onTookOver(duration);
  }

  async run(start: () => Promise<void>): Promise<void> {
    for (;;) {
      try {
        await start();
        return;
      } catch (err) {
        if (this.options.isStopping()) return;
        if (!isConflict(err)) throw err;
        const now = Date.now();
        if (this.conflictSince === null) {
          this.conflictSince = now;
          this.lastReminder = now;
          this.options.onConflict();
        } else if (now - this.lastReminder >= this.options.reminderMs) {
          this.lastReminder = now;
          this.options.onStillConflicting(now - this.conflictSince);
        }
        this.attempts++;
        await Bun.sleep(this.options.retryMs(this.attempts));
        if (this.options.isStopping()) return;
      }
    }
  }
}
