import { describe, expect, it } from 'vitest';
import { resolveAppKey } from './app-key';

describe('resolveAppKey (DD-592)', () => {
    it('key alone fills apiKey and analytics', () => {
        expect(resolveAppKey({ key: 'app-1' })).toMatchObject({
            apiKey: 'app-1',
            analytics: { publicKey: 'app-1', integration: 'app-1' },
        });
    });

    it('old keys win over key', () => {
        const out = resolveAppKey({
            key: 'app-1',
            apiKey: 'pk-old',
            analytics: { publicKey: 'prod-old', integration: 'int-old' },
        });
        expect(out.apiKey).toBe('pk-old');
        expect(out.analytics).toEqual({ publicKey: 'prod-old', integration: 'int-old' });
    });

    it('key fills only what is missing', () => {
        const out = resolveAppKey({ key: 'app-1', apiKey: 'pk-old' });
        expect(out.apiKey).toBe('pk-old');
        expect(out.analytics).toEqual({ publicKey: 'app-1', integration: 'app-1' });
    });

    it('without key (or blank) the config is untouched', () => {
        const cfg = { apiKey: 'pk-old' };
        expect(resolveAppKey(cfg)).toBe(cfg);
        expect(resolveAppKey({ key: '  ', apiKey: 'pk-old' })).toEqual({ key: '  ', apiKey: 'pk-old' });
    });

    it('trims the key', () => {
        expect(resolveAppKey({ key: ' app-1 ' }).apiKey).toBe('app-1');
    });
});
