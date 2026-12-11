import type { TriggerConfig } from '../types';
import type { DeepdotsPopups } from '../core/deepdots-popups';

/** `TriggerConfig.value` también acepta string (id/nombre para click/event); para time/scroll se necesita un número. */
function toNumericValue(value: number | string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Undoes what one trigger set up (listeners, timer, History wrappers). Safe to call twice. */
export type TriggerDisposer = () => void;

const noop: TriggerDisposer = () => {};

type HistoryMethod = 'pushState' | 'replaceState';

/** One History wrapper an exit trigger installed: what it replaced, and whether it is done. */
interface OwnedHistoryWrapper {
  previous: History[HistoryMethod];
  /** history had an own property (not just the prototype's method) before the wrapper. */
  hadOwn: boolean;
  isDisposed: () => boolean;
}

/**
 * Every History wrapper an exit trigger installed, from any SDK instance. Disposers use it
 * to unwind: while the installed function is one of ours and already disposed, put back
 * what it replaced. A wrapper someone else installed stops the unwinding, so it is never
 * dropped; ours stays under it as a pass-through until that wrapper goes away.
 */
const ownedHistoryWrappers = new WeakMap<object, OwnedHistoryWrapper>();

function unwindDisposedHistoryWrappers(historyRef: History, method: HistoryMethod): void {
  for (;;) {
    const installed = historyRef[method];
    const owned = ownedHistoryWrappers.get(installed);
    if (!owned || !owned.isDisposed()) return;
    ownedHistoryWrappers.delete(installed);
    if (owned.hadOwn) historyRef[method] = owned.previous;
    else delete (historyRef as Partial<Record<HistoryMethod, unknown>>)[method];
  }
}

export function setupTrigger(popups: DeepdotsPopups, trigger: TriggerConfig): TriggerDisposer {
  switch (trigger.type) {
    case 'time':
      return setupTimeTrigger(popups, trigger);
    case 'scroll':
      return setupScrollTrigger(popups, trigger);
    case 'exit':
      return setupExitTrigger(popups, trigger);
    case 'event':
      return setupEventTrigger(popups, trigger);
    case 'click':
      return setupClickTrigger(popups, trigger);
    default:
      return noop;
  }
}

function setupTimeTrigger(popups: DeepdotsPopups, trigger: TriggerConfig): TriggerDisposer {
  const delay = toNumericValue(trigger.value, 5000);
  const timer = setTimeout(() => {
    popups.triggerSurvey(trigger.surveyId, trigger.popupId, { delaySeconds: trigger.delaySeconds });
  }, delay);
  popups.debug(`Time trigger set for ${delay}ms`);
  return () => clearTimeout(timer);
}

function setupScrollTrigger(popups: DeepdotsPopups, trigger: TriggerConfig): TriggerDisposer {
  const threshold = toNumericValue(trigger.value, 50);
  // React Native: `window` es el global y no escucha eventos; el scroll llega por
  // `DeepdotsScrollView` / `onScroll`.
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return noop;
  const handler = () => {
    // `autoTrack.scroll: false` o el host ya informa con `onScroll` (lo manual manda).
    if (popups.autoSignalActive?.('scroll') === false) return;
    const scrollPercentage = (window.scrollY / (document.documentElement.scrollHeight - window.innerHeight)) * 100;
    if (scrollPercentage >= threshold) {
      popups.triggerSurvey(trigger.surveyId, trigger.popupId, { delaySeconds: trigger.delaySeconds });
      window.removeEventListener('scroll', handler);
    }
  };
  window.addEventListener('scroll', handler);
  popups.debug(`Scroll trigger set for ${threshold}%`);
  return () => window.removeEventListener('scroll', handler);
}

function setupExitTrigger(popups: DeepdotsPopups, trigger: TriggerConfig): TriggerDisposer {
  if (typeof window === 'undefined') return noop;
  // React Native: el exit lo dispara el cambio de pantalla (`setScreen` / navegación).
  if (popups.usesScreenLocation?.()) return noop;
  if (!window.history || typeof window.history.pushState !== 'function') return noop;

  // El Admin guarda el retraso del exit en `delaySeconds` (y `value` = 0); los popups de
  // antes de ese campo lo llevaban en `value`.
  const delaySeconds = typeof trigger.delaySeconds === 'number' && trigger.delaySeconds > 0
    ? trigger.delaySeconds
    : parseExitDelaySeconds(trigger.value);
  const historyRef = window.history;
  // A disposed wrapper of ours can be back on top: a library that wrapped History after
  // us put it back when it went away. Take it off before wrapping again, so start/stop
  // cycles never pile wrappers up.
  unwindDisposedHistoryWrappers(historyRef, 'pushState');
  unwindDisposedHistoryWrappers(historyRef, 'replaceState');
  // Kept as they were, to put back on dispose (an own property or the prototype's).
  const previousPushState = historyRef.pushState;
  const previousReplaceState = historyRef.replaceState;
  const hadOwnPushState = Object.prototype.hasOwnProperty.call(historyRef, 'pushState');
  const hadOwnReplaceState = Object.prototype.hasOwnProperty.call(historyRef, 'replaceState');
  const originalPushState = previousPushState.bind(historyRef);
  const originalReplaceState = previousReplaceState.bind(historyRef);
  let disposed = false;

  let lastUrl = normalizeUrl(window.location.href);
  let lastQueuedKey = '';
  let lastQueuedAt = 0;

  const queueLeave = (fromRaw: string, toRaw: string) => {
    const from = normalizeUrl(fromRaw);
    const to = normalizeUrl(toRaw);
    if (!from || !to || from === to) return;

    const key = `${from}=>${to}`;
    const now = Date.now();
    if (key === lastQueuedKey && now - lastQueuedAt < 150) return;
    lastQueuedKey = key;
    lastQueuedAt = now;
    popups.queueExitPopup(trigger.surveyId, delaySeconds, from, trigger.popupId);
  };

  const handleNavigation = (to: string) => {
    const from = lastUrl;
    queueLeave(from, to);
    lastUrl = normalizeUrl(to);
  };

  const handleDocumentClick = (event: MouseEvent) => {
    if (event.defaultPrevented) return;
    if (event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

    const anchor = (event.target as Element | null)?.closest?.('a');
    if (!(anchor instanceof HTMLAnchorElement)) return;

    const href = anchor.getAttribute('href');
    if (!href || href.startsWith('javascript:') || href.startsWith('mailto:') || href.startsWith('tel:')) {
      return;
    }
    const target = anchor.getAttribute('target');
    if (target && target !== '_self') return;

    let destination: URL;
    try {
      destination = new URL(href, window.location.href);
    } catch {
      return;
    }

    if (destination.origin !== window.location.origin) return;
    queueLeave(window.location.href, destination.href);
  };

  const handleHashChange = (event: HashChangeEvent) => {
    const to = event.newURL || window.location.href;
    const from = event.oldURL || lastUrl;
    queueLeave(from, to);
    lastUrl = normalizeUrl(to);
  };

  const handlePopState = () => {
    handleNavigation(window.location.href);
  };

  const wrappedPushState = function (data: unknown, unused: string, url?: string | URL | null) {
    // Disposed but still called: another library wrapped History after us and kept a
    // reference to this function. Pass straight through.
    if (disposed) return originalPushState(data, unused, url);
    const from = window.location.href;
    const result = originalPushState(data, unused, url);
    queueLeave(from, window.location.href);
    lastUrl = normalizeUrl(window.location.href);
    return result;
  };

  const wrappedReplaceState = function (data: unknown, unused: string, url?: string | URL | null) {
    if (disposed) return originalReplaceState(data, unused, url);
    const from = window.location.href;
    const result = originalReplaceState(data, unused, url);
    queueLeave(from, window.location.href);
    lastUrl = normalizeUrl(window.location.href);
    return result;
  };

  const isDisposed = () => disposed;
  ownedHistoryWrappers.set(wrappedPushState, { previous: previousPushState, hadOwn: hadOwnPushState, isDisposed });
  ownedHistoryWrappers.set(wrappedReplaceState, { previous: previousReplaceState, hadOwn: hadOwnReplaceState, isDisposed });
  historyRef.pushState = wrappedPushState;
  historyRef.replaceState = wrappedReplaceState;

  document.addEventListener('click', handleDocumentClick, true);
  window.addEventListener('hashchange', handleHashChange);
  window.addEventListener('popstate', handlePopState);
  popups.debug('Exit trigger set (deferred to next route)', {
    surveyId: trigger.surveyId,
    delaySeconds,
  });

  return () => {
    if (disposed) return;
    disposed = true;
    document.removeEventListener('click', handleDocumentClick, true);
    window.removeEventListener('hashchange', handleHashChange);
    window.removeEventListener('popstate', handlePopState);
    // Unwind from the top every disposed wrapper of ours: this one, and those of exit
    // triggers disposed earlier that this one was wrapping (two exit triggers disposed
    // in registration order). A wrapper another library installed after us stops it:
    // ours stays in that chain as a pass-through (see `disposed` above).
    unwindDisposedHistoryWrappers(historyRef, 'pushState');
    unwindDisposedHistoryWrappers(historyRef, 'replaceState');
  };
}

function setupEventTrigger(popups: DeepdotsPopups, trigger: TriggerConfig): TriggerDisposer {
  // Event triggers are manually fired by host application using popups.triggerEvent(name).
  popups.debug('Event trigger registered', {
    popupId: trigger.popupId,
    surveyId: trigger.surveyId,
    eventName: String(trigger.value || ''),
  });
  return noop;
}

function parseExitDelaySeconds(value?: number | string): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, value);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.max(0, parsed);
  }
  return 0;
}

function normalizeUrl(value: string): string {
  if (!value) return '';
  const withoutIndex = value.replace(/\/index\.html(?=($|[?#]))/i, '');
  return withoutIndex.length > 1 && withoutIndex.endsWith('/') ? withoutIndex.slice(0, -1) : withoutIndex;
}

function setupClickTrigger(popups: DeepdotsPopups, trigger: TriggerConfig): TriggerDisposer {
  const targetId = typeof trigger.value === 'string' ? trigger.value : '';
  if (!targetId) {
    popups.debug('Click trigger missing element id', trigger);
    return noop;
  }

  let detach: TriggerDisposer = noop;
  const attach = () => {
    const el = document.getElementById(targetId);
    if (!el) {
      popups.debug('Click trigger target not found', targetId);
      return false;
    }
    const handler = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      // `autoTrack.clicks: false` o el host ya informa con `triggerClick` (lo manual manda).
      if (popups.autoSignalActive?.('clicks') === false) return;
      popups.triggerSurvey(trigger.surveyId, trigger.popupId, { delaySeconds: trigger.delaySeconds });
      el.removeEventListener('click', handler);
    };
    el.addEventListener('click', handler);
    detach = () => el.removeEventListener('click', handler);
    popups.debug(`Click trigger set for #${targetId}`);
    return true;
  };

  if (typeof document === 'undefined') return noop;
  if (attach()) return () => detach();
  const onReady = () => attach();
  window.addEventListener('DOMContentLoaded', onReady, { once: true });
  return () => {
    window.removeEventListener('DOMContentLoaded', onReady);
    detach();
  };
}
