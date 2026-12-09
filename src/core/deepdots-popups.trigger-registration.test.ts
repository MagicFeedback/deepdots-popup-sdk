import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeepdotsPopups } from './deepdots-popups';
import { NoopPopupRenderer } from '../platform/renderer';
import { InMemoryStorage } from '../tracking/tracking-manager';
import { flushPopupsLoad, mockPopupsApi } from './test-helpers';
import { setupTrigger } from '../triggers';
import type { PopupDefinition, PopupTrigger } from '../types';

/**
 * Auto-launch mounts the listeners of each trigger once per instance (`triggersStarted`,
 * DD-714). Hosts call `init()` + `autoLaunch()` more than once (React StrictMode, a
 * re-render, a login), and before that guard every call stacked another scroll listener,
 * click listener, time-on-page timer and History wrapper, so one scroll ran the trigger
 * once per call.
 */

function popup(id: string, triggers: PopupTrigger[]): PopupDefinition {
  return { id, title: id, message: '', triggers, surveyId: `survey-${id}`, productId: 'product-1' };
}

const ONE_HOUR = 3_600; // seconds: a time-on-page delay no other SDK timer uses, and never due in a test
const DEFS = [
  popup('p-time', [{ type: 'time_on_page', value: ONE_HOUR }]),
  popup('p-scroll', [{ type: 'scroll', value: 50 }]),
  popup('p-exit', [{ type: 'exit', value: 0 }]),
  popup('p-click', [{ type: 'click', value: 'help-button' }]),
];

/** What the triggers have mounted so far, counted from the calls that mount them. */
function watchRegistrations(button: HTMLElement) {
  const onWindow = vi.spyOn(window, 'addEventListener');
  const onDocument = vi.spyOn(document, 'addEventListener');
  const onButton = vi.spyOn(button, 'addEventListener');
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const count = (spy: { mock: { calls: unknown[][] } }, type: string) =>
    spy.mock.calls.filter(([t]) => t === type).length;
  return () => ({
    scroll: count(onWindow, 'scroll'),
    exitLinkClicks: onDocument.mock.calls.filter(([t, , capture]) => t === 'click' && capture === true).length,
    targetClicks: count(onButton, 'click'),
    timeOnPage: timers.mock.calls.filter(([, ms]) => ms === ONE_HOUR * 1000).length,
    pushState: window.history.pushState,
    replaceState: window.history.replaceState,
  });
}

function scrollToBottom(): void {
  Object.defineProperty(window, 'scrollY', { value: 1000, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 100, configurable: true });
  Object.defineProperty(document.documentElement, 'scrollHeight', { value: 1100, configurable: true });
  window.dispatchEvent(new Event('scroll'));
}

describe('DeepdotsPopups · trigger registration', () => {
  let popups: DeepdotsPopups;
  let button: HTMLButtonElement;
  const config = () => ({ apiKey: 'k', storage: new InMemoryStorage() });

  beforeEach(() => {
    document.body.innerHTML = '';
    sessionStorage.clear();
    localStorage.clear();
    button = document.createElement('button');
    button.id = 'help-button';
    document.body.appendChild(button);
    popups = new DeepdotsPopups();
    popups.setRenderer(new NoopPopupRenderer());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('init() and autoLaunch() called again and again mount each trigger once', async () => {
    mockPopupsApi(DEFS);
    const registrations = watchRegistrations(button);
    const shown = vi.fn();
    popups.on('popup_shown', shown);

    popups.init(config());
    popups.autoLaunch(); // before the popups arrive: deferred
    popups.autoLaunch();
    await flushPopupsLoad();
    const first = registrations();
    expect(first).toMatchObject({ scroll: 1, exitLinkClicks: 1, targetClicks: 1, timeOnPage: 1 });

    for (let i = 0; i < 10; i += 1) {
      popups.init(config());
      popups.configureTriggers([{ type: 'scroll', value: 50, surveyId: 'survey-p-scroll', popupId: 'p-scroll' }]);
      popups.autoLaunch();
    }
    await flushPopupsLoad();

    // Same counts, and the History functions are still the ones the first call installed.
    expect(registrations()).toEqual(first);

    // One listener, so one scroll trigger: it shows once and then lets go.
    scrollToBottom();
    scrollToBottom();
    const shownIds = shown.mock.calls.map(([e]) => e.data?.popupId);
    expect(shownIds.filter((id) => id === 'p-scroll')).toHaveLength(1);
  });

  it('a login after auto-launch fetches the popups again without mounting the triggers again', async () => {
    const api = mockPopupsApi(DEFS);
    const registrations = watchRegistrations(button);
    popups.init(config());
    popups.autoLaunch();
    await flushPopupsLoad();
    const first = registrations();

    popups.setUserId('user-42');
    await flushPopupsLoad();
    popups.autoLaunch();

    const popupGets = api.mock.calls.filter(
      ([url, opts]) => opts?.method !== 'POST' && String(url).includes('/popups'),
    );
    expect(popupGets).toHaveLength(2);
    expect(registrations()).toEqual(first);
  });

  it('stopTriggers() removes every listener and timer and puts History back', async () => {
    mockPopupsApi(DEFS);
    const removedFromWindow = vi.spyOn(window, 'removeEventListener');
    const removedFromDocument = vi.spyOn(document, 'removeEventListener');
    const removedFromButton = vi.spyOn(button, 'removeEventListener');
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    const shown = vi.fn();
    popups.on('popup_shown', shown);

    popups.init(config());
    await flushPopupsLoad();
    // History as it was before the triggers (navigation tracking wraps it too).
    const beforePush = window.history.pushState;
    const beforeReplace = window.history.replaceState;
    popups.autoLaunch();
    expect(window.history.pushState).not.toBe(beforePush);

    popups.stopTriggers();
    popups.stopTriggers(); // twice is harmless

    const removed = (spy: { mock: { calls: unknown[][] } }, type: string) =>
      spy.mock.calls.filter(([t]) => t === type).length;
    expect(removed(removedFromWindow, 'scroll')).toBe(1);
    expect(removed(removedFromWindow, 'popstate')).toBe(1);
    expect(removed(removedFromWindow, 'hashchange')).toBe(1);
    expect(removedFromDocument.mock.calls.filter(([t, , c]) => t === 'click' && c === true)).toHaveLength(1);
    expect(removed(removedFromButton, 'click')).toBe(1);
    expect(cleared).toHaveBeenCalled();
    expect(window.history.pushState).toBe(beforePush);
    expect(window.history.replaceState).toBe(beforeReplace);

    scrollToBottom();
    button.click();
    expect(shown).not.toHaveBeenCalled();

    // A later autoLaunch() sets them up again, once.
    const registrations = watchRegistrations(button);
    popups.autoLaunch();
    expect(registrations()).toMatchObject({ scroll: 1, exitLinkClicks: 1, targetClicks: 1, timeOnPage: 1 });
    popups.stopTriggers();
  });

  it('stopTriggers() leaves a History wrapper installed after the SDK in place', async () => {
    mockPopupsApi([popup('p-exit', [{ type: 'exit', value: 0 }])]);
    popups.init(config());
    popups.autoLaunch();
    await flushPopupsLoad();
    const queued = vi.spyOn(popups, 'queueExitPopup');

    // Another router library wraps History on top of the SDK.
    const sdkPush = window.history.pushState;
    const routerSaw: string[] = [];
    const routerPush = function (this: History, data: unknown, unused: string, url?: string | URL | null) {
      routerSaw.push(String(url));
      return sdkPush.call(this, data, unused, url);
    };
    window.history.pushState = routerPush;

    popups.stopTriggers();
    expect(window.history.pushState).toBe(routerPush); // not clobbered

    window.history.pushState({}, '', '/next-page');
    expect(routerSaw).toEqual(['/next-page']); // the router still works
    expect(window.location.pathname).toBe('/next-page'); // and so does the navigation
    expect(queued).not.toHaveBeenCalled(); // the SDK's wrapper only passes through
    delete (window.history as { pushState?: unknown }).pushState;
  });

  it('two exit triggers: stopTriggers() puts History back, start/stop cycle after cycle', async () => {
    mockPopupsApi([popup('p-exit-a', [{ type: 'exit', value: 0 }]), popup('p-exit-b', [{ type: 'exit', value: 0 }])]);
    popups.init(config());
    await flushPopupsLoad();
    const beforePush = window.history.pushState;
    const beforeReplace = window.history.replaceState;
    const queued = vi.spyOn(popups, 'queueExitPopup');

    for (let cycle = 0; cycle < 5; cycle += 1) {
      popups.autoLaunch();
      expect(window.history.pushState).not.toBe(beforePush);
      // Both exit triggers still work after earlier cycles: one navigation, one queue each.
      queued.mockClear();
      window.history.pushState({}, '', `/cycle-${cycle}`);
      expect(queued.mock.calls.map(([surveyId]) => surveyId).sort()).toEqual(['survey-p-exit-a', 'survey-p-exit-b']);

      popups.stopTriggers();
      // Not a pass-through chain of disposed wrappers: exactly the functions from before.
      expect(window.history.pushState).toBe(beforePush);
      expect(window.history.replaceState).toBe(beforeReplace);
    }
  });
});

describe('setupTrigger · exit trigger disposer', () => {
  beforeEach(() => {
    // Earlier tests leave History wrapped (own properties): start from the prototype's.
    delete (window.history as { pushState?: unknown }).pushState;
    delete (window.history as { replaceState?: unknown }).replaceState;
  });

  it('puts the prototype functions back, with no own property left behind', () => {
    const fakePopups = { queueExitPopup: vi.fn(), debug: vi.fn() } as never;
    const native = window.history.pushState;
    const dispose = setupTrigger(fakePopups, { type: 'exit', value: 0, surveyId: 's', popupId: 'p' });
    expect(window.history.pushState).not.toBe(native);
    dispose();
    dispose();
    expect(window.history.pushState).toBe(native);
    expect(Object.prototype.hasOwnProperty.call(window.history, 'pushState')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(window.history, 'replaceState')).toBe(false);
  });

  const exitTrigger = (n: number) => ({ type: 'exit' as const, value: 0, surveyId: `s${n}`, popupId: `p${n}` });

  it.each([
    ['registration order', [0, 1, 2]],
    ['reverse order', [2, 1, 0]],
    ['mixed order', [1, 0, 2]],
  ])('three exit triggers disposed in %s put the prototype functions back', (_label, order) => {
    const fakePopups = { queueExitPopup: vi.fn(), debug: vi.fn() } as never;
    const nativePush = window.history.pushState;
    const nativeReplace = window.history.replaceState;
    const disposers = [1, 2, 3].map((n) => setupTrigger(fakePopups, exitTrigger(n)));
    order.forEach((k) => disposers[k]());
    expect(window.history.pushState).toBe(nativePush);
    expect(window.history.replaceState).toBe(nativeReplace);
    expect(Object.prototype.hasOwnProperty.call(window.history, 'pushState')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(window.history, 'replaceState')).toBe(false);
  });

  it('a wrapper another library installed between two exit triggers is kept, ours under it pass through', () => {
    const queueExitPopup = vi.fn();
    const fakePopups = { queueExitPopup, debug: vi.fn() } as never;
    const native = window.history.pushState;
    const first = setupTrigger(fakePopups, exitTrigger(1));
    const sdkPush = window.history.pushState;
    const routerSaw: string[] = [];
    const routerPush = function (this: History, data: unknown, unused: string, url?: string | URL | null) {
      routerSaw.push(String(url));
      return sdkPush.call(this, data, unused, url);
    };
    window.history.pushState = routerPush;
    const second = setupTrigger(fakePopups, exitTrigger(2));

    first();
    second();
    expect(window.history.pushState).toBe(routerPush); // ours on top came off, the router stays
    window.history.pushState({}, '', '/after-stop');
    expect(routerSaw).toEqual(['/after-stop']);
    expect(window.location.pathname).toBe('/after-stop');
    expect(queueExitPopup).not.toHaveBeenCalled(); // the disposed wrapper under it passes through

    // The router goes away and puts back what it wrapped: our disposed wrapper. The next
    // exit trigger takes it off before wrapping, so its own disposal ends at the native one.
    window.history.pushState = sdkPush;
    setupTrigger(fakePopups, exitTrigger(3))();
    expect(window.history.pushState).toBe(native);
    expect(Object.prototype.hasOwnProperty.call(window.history, 'pushState')).toBe(false);
  });
});
