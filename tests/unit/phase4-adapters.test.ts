import { describe, expect, it } from 'vitest';
import { LiveObserver } from '../../packages/core/dist/index.js';
import { createLithentAdapter } from '../../packages/adapter-lithent/dist/index.js';
import { createStateRefAdapter } from '../../packages/adapter-state-ref/dist/index.js';

describe('Phase 4: Tier-2 Deep Adapters (@bugtape/adapter-lithent & @bugtape/adapter-state-ref)', () => {
  it('supports scheduler-idle waitForStable and causal renew traces in @bugtape/adapter-lithent', async () => {
    let settled = false;
    const adapter = createLithentAdapter({
      whenIdle: async () => {
        await new Promise(r => setTimeout(r, 20));
        settled = true;
      },
      nextTick: async () => {
        await Promise.resolve();
      },
      hasPending: () => !settled,
      getRouterState: () => ({ state: 'idle', location: '/checkout' }),
    });

    adapter.recordRenew('CheckoutForm', 'couponApplied');
    adapter.recordRenew('OrderSummary', 'storeUpdate');

    const res = await adapter.waitForStable!(500);
    expect(res.settled).toBe(true);
    expect(settled).toBe(true);

    const trace = adapter.captureTurnTrace!() as {
      recentRenews: Array<{ component: string; reason?: string }>;
      pendingConcurrent: boolean;
      router: { state: string; location: string };
    };
    expect(trace.recentRenews.length).toBe(2);
    expect(trace.recentRenews[0]!.component).toBe('CheckoutForm');
    expect(trace.pendingConcurrent).toBe(false);
    expect(trace.router.location).toBe('/checkout');
  });

  it('times out cleanly if scheduler never settles', async () => {
    const stuck = createLithentAdapter({
      whenIdle: () => new Promise(() => {}),
    });
    const res = await stuck.waitForStable!(40);
    expect(res.settled).toBe(false);
    expect(res.reason).toContain('40ms');
  });

  it('captures path-level writes, draft diffs, and redacts value previews in @bugtape/adapter-state-ref', () => {
    const adapter = createStateRefAdapter({ includeValuePreview: true });
    adapter.recordWrite('user.address.city', 'Seoul', 'Busan');
    adapter.recordWrite('user.email', '', 'secret@company.io');

    const detach = adapter.attachDraft('checkoutForm', {
      isDirty: () => true,
      changes: () => [{ path: ['user', 'address', 'city'] }],
    });

    const trace = adapter.captureTurnTrace!() as {
      recentWrites: Array<{ path: string; summary?: string }>;
      activeDrafts: Array<{ name: string; isDirty: boolean; changedPaths: string[] }>;
    };
    expect(trace.recentWrites[0]!.path).toBe('user.address.city');
    expect(trace.recentWrites[0]!.summary).toBe('Busan');
    expect(trace.recentWrites[1]!.summary).toBe('[REDACTED]');
    expect(trace.activeDrafts).toEqual([
      { name: 'checkoutForm', isDirty: true, changedPaths: ['user.address.city'] },
    ]);

    detach();
    const afterDetach = adapter.captureTurnTrace!() as { activeDrafts: unknown[] };
    expect(afterDetach.activeDrafts).toEqual([]);
  });

  it('registers and unregisters adapters cleanly on LiveObserver without impacting universal behavior', async () => {
    const obs = new LiveObserver();
    const lithent = createLithentAdapter({ nextTick: async () => {} });
    const stateRef = createStateRefAdapter();

    const off1 = obs.registerAdapter(lithent);
    const off2 = obs.registerAdapter(stateRef);

    const stable = await obs.waitForStable(200);
    expect(stable.settled).toBe(true);
    expect(stable.adapters).toEqual(['lithent']);

    off1();
    off2();
    const afterOff = await obs.waitForStable(200);
    expect(afterOff.adapters).toEqual([]);
  });
});
