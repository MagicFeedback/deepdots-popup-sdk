import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeepdotsPopups, COLLECT_ANALYTICS_HEADER } from './deepdots-popups';
import { NoopPopupRenderer } from '../platform/renderer';
import { InMemoryStorage } from '../tracking/tracking-manager';
import { flushPopupsLoad } from './test-helpers';

/**
 * DD-828: the app's "Collect analytics" switch comes in the X-Deepdots-Collect-Analytics
 * header of GET /sdk/{key}/popups. Off: no POST /sdk/feedback at all, while popups, popup
 * events and contacts keep working. On again: analytics are sent again.
 */
describe('DeepdotsPopups — Collect analytics switch (DD-828)', () => {
    type Call = { url: string; method: string };

    function mockApi(header: () => string | null) {
        const calls: Call[] = [];
        vi.stubGlobal('fetch', vi.fn(async (url: unknown, opts?: { method?: string }) => {
            const method = opts?.method ?? 'GET';
            calls.push({ url: String(url), method });
            const value = header();
            return {
                ok: true,
                status: 200,
                headers: { get: (n: string) => (n.toLowerCase() === COLLECT_ANALYTICS_HEADER.toLowerCase() ? value : null) },
                json: async () => ({}),
                text: async () => '[]',
            } as unknown as Response;
        }));
        return calls;
    }

    const feedbackPosts = (calls: Call[]) => calls.filter((c) => c.url.endsWith('/sdk/feedback'));

    function start(storage = new InMemoryStorage()) {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const sdk = new DeepdotsPopups();
        sdk.setRenderer(new NoopPopupRenderer());
        sdk.init({
            key: 'app-key-1',
            nodeEnv: 'development',
            storage,
            trackLocalhost: true,
            geolocation: false,
            userId: 'u-1',
            contactAttributes: { email: 'a@b.co' },
        });
        return sdk;
    }

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('header false: nothing is sent to /sdk/feedback; popups and contact still load', async () => {
        const calls = mockApi(() => 'false');
        const sdk = start();
        await flushPopupsLoad();
        sdk.track('cta');
        sdk.setMetric('m', 1);
        sdk.setScreen('/home');
        sdk.setScreen('/cart');
        sdk.flushAnalytics();
        sdk.endSession();
        await flushPopupsLoad();

        expect(feedbackPosts(calls)).toHaveLength(0);
        expect(sdk.previewAnalytics().events).toHaveLength(0);
        expect(calls.some((c) => c.method === 'GET' && c.url.includes('/sdk/app-key-1/popups'))).toBe(true);
        expect(calls.some((c) => c.url.endsWith('/sdk/popups/contact'))).toBe(true);
    });

    it('events recorded before the GET answers are dropped when it says off', async () => {
        const calls = mockApi(() => 'false');
        const sdk = start();
        // session_start is buffered during init, before the GET resolves.
        await flushPopupsLoad();
        sdk.flushAnalytics();
        await flushPopupsLoad();
        expect(feedbackPosts(calls)).toHaveLength(0);
    });

    it('header true or missing (older API): analytics are sent as before', async () => {
        for (const value of ['true', null]) {
            const calls = mockApi(() => value);
            const sdk = start();
            await flushPopupsLoad();
            sdk.track('cta');
            sdk.flushAnalytics();
            await flushPopupsLoad();
            expect(feedbackPosts(calls).length).toBeGreaterThan(0);
            vi.unstubAllGlobals();
        }
    });

    it('remembers off for the next start: nothing leaves before the GET confirms', async () => {
        const storage = new InMemoryStorage();
        mockApi(() => 'false');
        start(storage);
        await flushPopupsLoad();
        vi.unstubAllGlobals();

        // Next start: the GET never answers, yet nothing is sent.
        const calls: Call[] = [];
        vi.stubGlobal('fetch', vi.fn((url: unknown, opts?: { method?: string }) => {
            calls.push({ url: String(url), method: opts?.method ?? 'GET' });
            return new Promise(() => {});
        }));
        const sdk = start(storage);
        sdk.track('cta');
        sdk.flushAnalytics();
        await flushPopupsLoad();
        expect(feedbackPosts(calls)).toHaveLength(0);
    });

    it('turned on again: the held events are sent once the GET says true', async () => {
        const storage = new InMemoryStorage();
        mockApi(() => 'false');
        start(storage);
        await flushPopupsLoad();
        vi.unstubAllGlobals();

        const calls = mockApi(() => 'true');
        const sdk = start(storage);
        sdk.track('cta');
        await flushPopupsLoad();
        await flushPopupsLoad();
        const posts = feedbackPosts(calls);
        expect(posts.length).toBeGreaterThan(0);
        expect(sdk.previewAnalytics().events).toHaveLength(0);
    });

    it('off then on in the same page (setUserId refetch): session_start is sent again', async () => {
        let value: string | null = 'false';
        const calls = mockApi(() => value);
        const sdk = start();
        await flushPopupsLoad();
        expect(feedbackPosts(calls)).toHaveLength(0);

        value = 'true';
        sdk.setUserId('u-2'); // new user: refetches popups
        await flushPopupsLoad();
        await flushPopupsLoad();
        sdk.track('cta');
        sdk.flushAnalytics();
        await flushPopupsLoad();
        expect(feedbackPosts(calls).length).toBeGreaterThan(0);
    });
});
