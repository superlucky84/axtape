import { RingBuffer, type BugTapeAdapter } from '@bugtape/core';

export interface LithentRenewRecord {
  t: number;
  component: string;
  reason?: string;
}

export interface LithentAdapterHooks {
  /** Lithent's `nextTick()` helper for flushing scheduled DOM updates. */
  nextTick?: () => Promise<void>;
  /** `lithent-concurrent`'s `whenIdle()` signal. */
  whenIdle?: () => Promise<void>;
  /** `lithent-concurrent`'s `hasPending()` indicator. */
  hasPending?: () => boolean;
  /** Optional `@lithent/router` navigation state reader. */
  getRouterState?: () => { state: string; location?: string };
  maxRenews?: number;
}

export interface LithentBugTapeAdapter extends BugTapeAdapter {
  recordRenew: (component: string, reason?: string) => void;
  clear: () => void;
}

export function createLithentAdapter(hooks: LithentAdapterHooks = {}): LithentBugTapeAdapter {
  const renews = new RingBuffer<LithentRenewRecord>(hooks.maxRenews ?? 40);
  const t0 = Date.now();

  return {
    name: 'lithent',

    recordRenew(component: string, reason?: string) {
      renews.push({
        t: Date.now() - t0,
        component,
        ...(reason ? { reason } : {}),
      });
    },

    clear() {
      renews.clear();
    },

    async waitForStable(timeoutMs = 1500): Promise<{ settled: boolean; reason?: string }> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<{ settled: false; reason: string }>(resolve => {
        timer = setTimeout(
          () => resolve({ settled: false, reason: `Lithent scheduler did not settle within ${timeoutMs}ms` }),
          timeoutMs,
        );
      });

      const settleWork = (async (): Promise<{ settled: true }> => {
        if (hooks.whenIdle) {
          await hooks.whenIdle();
        }
        if (hooks.nextTick) {
          await hooks.nextTick();
        }
        return { settled: true };
      })();

      try {
        return await Promise.race([settleWork, timeoutPromise]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },

    captureTurnTrace() {
      return {
        recentRenews: renews.toArray(),
        pendingConcurrent: hooks.hasPending ? hooks.hasPending() : false,
        ...(hooks.getRouterState ? { router: hooks.getRouterState() } : {}),
      };
    },
  };
}
