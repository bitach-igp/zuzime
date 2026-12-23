// T-1770: the app coming back to the front, over React Native's `AppState`.
import { describe, expect, it } from 'vitest';
import { onAppActive } from './app-active.ts';

function fakeAppState(currentState: string | null = 'active') {
  const listeners = new Set<(state: string) => void>();
  return {
    currentState,
    addEventListener: (_type: 'change', l: (state: string) => void) => (listeners.add(l), { remove: () => void listeners.delete(l) }),
    emit: (state: string) => listeners.forEach((l) => l(state)),
    listeners,
  };
}

describe('onAppActive (T-1770)', () => {
  it('fires once on background to active', () => {
    const app = fakeAppState();
    let calls = 0;
    onAppActive(() => calls++, app);
    app.emit('background');
    expect(calls).toBe(0);
    app.emit('active');
    expect(calls).toBe(1);
  });

  it('does not fire on active to active', () => {
    const app = fakeAppState();
    let calls = 0;
    onAppActive(() => calls++, app);
    app.emit('active');
    expect(calls).toBe(0);
    app.emit('inactive');
    app.emit('active');
    app.emit('active');
    expect(calls).toBe(1);
  });

  it('stops after unsubscribe', () => {
    const app = fakeAppState('background');
    let calls = 0;
    const stop = onAppActive(() => calls++, app);
    stop();
    app.emit('active');
    expect([calls, app.listeners.size]).toEqual([0, 0]);
  });
});
