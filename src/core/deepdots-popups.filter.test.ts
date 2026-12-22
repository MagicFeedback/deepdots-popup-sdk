import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeepdotsPopups } from './deepdots-popups';
import { NoopPopupRenderer } from '../platform/renderer';
import { InMemoryStorage } from '../tracking/tracking-manager';
import { flushPopupsLoad } from './test-helpers';

/**
 * El backend aplica las reglas de redisplay EN EL GET: si el `userId` del filtro ya
 * tiene un SHOWED/PARTIAL/COMPLETED dentro del cooldown, no devuelve ese popup
 * (verificado contra api.deepdots.com). Para que eso funcione, el id por el que se
 * PREGUNTA tiene que ser el mismo por el que se REPORTA — que es el del tracking.
 */
function mockApi() {
  const urls: string[] = [];
  const fetchMock = vi.fn(async (url: unknown, opts?: { method?: string; body?: string }) => {
    const href = String(url);
    if (opts?.method === 'POST' && href.endsWith('/popups/query')) {
      // DD-1551: la petición de definiciones, con el userId en el body.
      urls.push(`QUERY ${opts.body ?? '{}'}`);
      return { ok: true, status: 200, text: async () => '[]', json: async () => [] } as unknown as Response;
    }
    if (opts?.method === 'POST') {
      if (href.includes('/sdk/popups')) urls.push(`POST ${href} ${opts.body ?? ''}`);
      return { ok: true, status: 200, json: async () => ({ sessionId: 's' }), text: async () => '{"sessionId":"s"}' } as unknown as Response;
    }
    if (href.includes('/popups')) urls.push(`GET ${href}`);
    return { ok: true, status: 200, text: async () => '[]', json: async () => [] } as unknown as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
  return urls;
}

/** El body de la petición de definiciones (`POST /sdk/{key}/popups/query`, DD-1551). */
function queryBody(urls: string[]): { userId?: string; anonymous?: boolean } {
  const q = urls.find((u) => u.startsWith('QUERY'));
  expect(q).toBeDefined();
  return JSON.parse((q as string).replace(/^QUERY /, ''));
}

describe('POST /sdk/{key}/popups/query · userId (DD-1551)', () => {
  beforeEach(() => { document.body.innerHTML = ''; sessionStorage.clear(); });
  afterEach(() => vi.unstubAllGlobals());

  it('sin userId del host, filtra por el user_id persistente del SDK', async () => {
    const urls = mockApi();
    const popups = new DeepdotsPopups();
    popups.setRenderer(new NoopPopupRenderer());
    popups.init({ apiKey: 'k', storage: new InMemoryStorage() });
    await flushPopupsLoad();

    // Antes se mandaba SIN filtro: el backend devolvia todo y no podia aplicar el cooldown.
    expect(queryBody(urls).userId).toBe(popups.getUserId());
    expect(popups.getUserId()).toBeTruthy();
  });

  it('el id por el que pregunta es el MISMO por el que reporta el estado', async () => {
    const urls = mockApi();
    const popups = new DeepdotsPopups();
    popups.setRenderer(new NoopPopupRenderer());
    popups.init({ apiKey: 'k', storage: new InMemoryStorage() });
    await flushPopupsLoad();

    // Un POST de estado con el mismo popup que luego pediremos filtrado.
    popups.markSurveyAnswered('survey-x');
    (popups as unknown as { emitEvent: (t: string, s: string, d?: unknown) => void })
      .emitEvent('popup_shown', 'survey-x', { popupId: 'popup-x' });
    await flushPopupsLoad();

    const askedAs = queryBody(urls).userId;
    const post = urls.find((u) => u.startsWith('POST'));
    expect(post).toBeDefined();
    const reportedAs = JSON.parse((post as string).replace(/^POST \S+ /, '')).userId;

    expect(askedAs).toBe(reportedAs);
  });

  it('con userId del host, el filtro usa ese', async () => {
    const urls = mockApi();
    const popups = new DeepdotsPopups();
    popups.setRenderer(new NoopPopupRenderer());
    popups.init({ apiKey: 'k', userId: 'host-user-42', storage: new InMemoryStorage() });
    await flushPopupsLoad();

    expect(queryBody(urls).userId).toBe('host-user-42');
  });

  it('DD-1060: el id anónimo del SDK va con anonymous=true', async () => {
    const urls = mockApi();
    const popups = new DeepdotsPopups();
    popups.setRenderer(new NoopPopupRenderer());
    popups.init({ apiKey: 'k', storage: new InMemoryStorage() });
    await flushPopupsLoad();

    expect(queryBody(urls).anonymous).toBe(true);
  });

  it('DD-1060: con userId del host no se marca como anónimo', async () => {
    const urls = mockApi();
    const popups = new DeepdotsPopups();
    popups.setRenderer(new NoopPopupRenderer());
    popups.init({ apiKey: 'k', userId: 'host-user-42', storage: new InMemoryStorage() });
    await flushPopupsLoad();

    expect(queryBody(urls)).not.toHaveProperty('anonymous');
  });
});

describe('DD-1551: API anterior sin POST /popups/query', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('con 404 vuelve al GET de siempre, con el userId en el filtro', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, opts?: { method?: string }) => {
      const href = String(url);
      if (opts?.method === 'POST' && href.endsWith('/popups/query')) {
        calls.push('QUERY');
        return { ok: false, status: 404, statusText: 'Not Found', text: async () => '' } as unknown as Response;
      }
      if (opts?.method === 'POST') return { ok: true, status: 200, json: async () => ({ sessionId: 's' }), text: async () => '{"sessionId":"s"}' } as unknown as Response;
      if (href.includes('/popups')) calls.push(`GET ${href}`);
      return { ok: true, status: 200, text: async () => '[]', json: async () => [] } as unknown as Response;
    }));
    const popups = new DeepdotsPopups();
    popups.setRenderer(new NoopPopupRenderer());
    popups.init({ apiKey: 'k', userId: 'host-user-42', storage: new InMemoryStorage() });
    await flushPopupsLoad();
    await flushPopupsLoad();

    expect(calls[0]).toBe('QUERY');
    const get = calls.find((c) => c.startsWith('GET'));
    expect(get).toBeDefined();
    const filter = JSON.parse(new URL((get as string).replace(/^GET /, '')).searchParams.get('filter') as string);
    expect(filter.where.userId).toBe('host-user-42');
  });
});
