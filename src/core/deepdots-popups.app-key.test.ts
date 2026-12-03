import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeepdotsPopups } from './deepdots-popups';
import { NoopPopupRenderer } from '../platform/renderer';
import { InMemoryStorage } from '../tracking/tracking-manager';
import { flushPopupsLoad } from './test-helpers';

/** DD-592: one app key for analytics, popups and contacts. */
describe('DeepdotsPopups — single app key', () => {
    function mockFetch() {
        const calls: { url: string; method: string; body: Record<string, unknown> | undefined }[] = [];
        vi.stubGlobal('fetch', vi.fn(async (url: unknown, opts?: { method?: string; body?: string }) => {
            calls.push({ url: String(url), method: opts?.method ?? 'GET', body: opts?.body ? JSON.parse(opts.body) : undefined });
            return { ok: true, status: 200, json: async () => ({}), text: async () => '[]' } as unknown as Response;
        }));
        return calls;
    }

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    function start(params: Parameters<DeepdotsPopups['init']>[0]) {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const sdk = new DeepdotsPopups();
        sdk.setRenderer(new NoopPopupRenderer());
        sdk.init({ nodeEnv: 'development', storage: new InMemoryStorage(), ...params });
        return sdk;
    }

    it('with only key: gets popups, creates the contact and sends analytics with that key', async () => {
        const calls = mockFetch();
        const sdk = start({ key: 'app-key-1', userId: 'u-1', contactAttributes: { email: 'a@b.co' } });
        await flushPopupsLoad();
        sdk.track('cta');
        sdk.flushAnalytics();
        await flushPopupsLoad();

        expect(calls.some((c) => c.method === 'GET' && c.url.includes('/sdk/app-key-1/popups'))).toBe(true);
        const contact = calls.find((c) => c.url.endsWith('/sdk/popups/contact'));
        expect(contact?.body).toMatchObject({ publicKey: 'app-key-1', userId: 'u-1' });
        const feedback = calls.find((c) => c.url.endsWith('/sdk/feedback'));
        expect(feedback?.body).toMatchObject({ publicKey: 'app-key-1', integration: 'app-key-1' });
    });

    it('with the 3 old keys: same requests as before', async () => {
        const calls = mockFetch();
        const sdk = start({ apiKey: 'pk-old', userId: 'u-1', contactAttributes: { email: 'a@b.co' }, analytics: { publicKey: 'prod-old', integration: 'int-old' } });
        await flushPopupsLoad();
        sdk.track('cta');
        sdk.flushAnalytics();
        await flushPopupsLoad();

        expect(calls.some((c) => c.method === 'GET' && c.url.includes('/sdk/pk-old/popups'))).toBe(true);
        expect(calls.find((c) => c.url.endsWith('/sdk/popups/contact'))?.body).toMatchObject({ publicKey: 'pk-old' });
        expect(calls.find((c) => c.url.endsWith('/sdk/feedback'))?.body).toMatchObject({ publicKey: 'prod-old', integration: 'int-old' });
    });
});
