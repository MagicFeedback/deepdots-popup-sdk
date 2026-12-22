import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeepdotsPopups } from './deepdots-popups';
import { NoopPopupRenderer } from '../platform/renderer';
import { InMemoryStorage } from '../tracking/tracking-manager';
import { flushPopupsLoad } from './test-helpers';
import type { PopupDefinition } from '../types';

/**
 * DD-714 (Lemu): el backend guarda las sesiones de popup por contact y las crea en el
 * `GET /sdk/{key}/popups`. Tras `setUserId()` (login) no se volvía a pedir, así que el SHOWED /
 * PARTIAL / COMPLETED del usuario identificado daba 406 "Popup session not found". Ahora
 * `setUserId()` vuelve a pedir los popups con el id nuevo. Espejo del `UserChangeRefetchTest`
 * del SDK nativo (KMP).
 */
function eventPopup(id: string, event: string): PopupDefinition {
  return { id, title: id, message: '', triggers: [{ type: 'event', value: event }], surveyId: `survey-${id}`, productId: 'product-1' };
}

function ok(body: unknown): Response {
  return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body } as unknown as Response;
}

/** Cada petición de definiciones (POST /popups/query) queda en vuelo hasta que el test lo resuelve; los POST responden ya. */
function mockGatedApi() {
  const gets: { url: string; resolve: (defs: PopupDefinition[]) => void }[] = [];
  const posts: Record<string, unknown>[] = [];
  const fetchMock = vi.fn(async (url: unknown, opts?: { method?: string; body?: string }) => {
    if (opts?.method === 'POST' && String(url).endsWith('/popups/query')) {
      // DD-1551: definiciones por POST, el userId va en el body.
      return new Promise<Response>((resolve) => {
        gets.push({ url: `${String(url)} ${opts.body ?? ''}`, resolve: (defs) => resolve(ok(defs)) });
      });
    }
    if (opts?.method === 'POST') {
      try { posts.push(JSON.parse(opts.body ?? '{}')); } catch { /* analytics u otros */ }
      return ok({ sessionId: 'srv-test' });
    }
    return new Promise<Response>((resolve) => {
      gets.push({ url: decodeURIComponent(String(url)), resolve: (defs) => resolve(ok(defs)) });
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { gets, posts };
}

describe('DeepdotsPopups · setUserId vuelve a pedir los popups (DD-714)', () => {
  let popups: DeepdotsPopups;
  let shown: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    document.body.innerHTML = '';
    sessionStorage.clear();
    popups = new DeepdotsPopups();
    popups.setRenderer(new NoopPopupRenderer());
    shown = vi.fn();
    popups.on('popup_shown', shown);
  });
  afterEach(() => vi.unstubAllGlobals());

  function init() {
    popups.init({ apiKey: 'k', debug: false, logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() }, storage: new InMemoryStorage() });
  }

  it('el login pide los popups otra vez con el userId nuevo', async () => {
    const api = mockGatedApi();
    init();
    api.gets[0].resolve([eventPopup('a', 'stores')]);
    await flushPopupsLoad();

    popups.setUserId('salesforce-42');
    await flushPopupsLoad();

    expect(api.gets).toHaveLength(2);
    expect(api.gets[1].url).toContain('"userId":"salesforce-42"');
  });

  it('un disparo durante la recarga se guarda y se muestra con las definiciones nuevas, con SHOWED del usuario nuevo', async () => {
    const api = mockGatedApi();
    init();
    api.gets[0].resolve([eventPopup('a', 'stores')]);
    await flushPopupsLoad();

    popups.setUserId('salesforce-42');
    popups.triggerEvent('stores');
    expect(shown).not.toHaveBeenCalled();

    await flushPopupsLoad();
    api.gets[1].resolve([eventPopup('a', 'stores')]);
    await flushPopupsLoad();

    expect(shown).toHaveBeenCalledTimes(1);
    await flushPopupsLoad();
    const showed = api.posts.find((p) => p.status === 'SHOWED');
    expect(showed?.userId).toBe('salesforce-42');
  });

  it('una respuesta anónima tardía no pisa la del usuario identificado', async () => {
    const api = mockGatedApi();
    init();
    await flushPopupsLoad();

    popups.setUserId('salesforce-42');
    await flushPopupsLoad();
    api.gets[1].resolve([eventPopup('user', 'stores')]);
    await flushPopupsLoad();
    api.gets[0].resolve([eventPopup('anon', 'stores')]);
    await flushPopupsLoad();

    popups.triggerEvent('stores');
    expect(shown.mock.calls.map(([e]) => e.data?.popupId)).toEqual(['user']);
  });

  it('el mismo userId no vuelve a pedir', async () => {
    const api = mockGatedApi();
    init();
    api.gets[0].resolve([]);
    await flushPopupsLoad();

    popups.setUserId('salesforce-42');
    await flushPopupsLoad();
    popups.setUserId('salesforce-42');
    await flushPopupsLoad();

    expect(api.gets).toHaveLength(2);
  });
});
