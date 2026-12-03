import type { DeepdotsInitParams } from '../types';

/**
 * DD-592: one key per app. An Analytics integration has one app key that the API accepts in
 * place of the 3 old keys (popup option `publicKey`, product `publicKey`, integration id).
 *
 * `key` fills whatever the host did not pass:
 * - `apiKey` (popups and contact),
 * - `analytics` as `{ publicKey: key, integration: key }`. The API accepts the app key as the
 *   integration too, and the SDK keeps using `integration` as its local storage scope.
 *
 * Old keys always win, so a host that passes them keeps working exactly as before.
 */
export function resolveAppKey(config: DeepdotsInitParams): DeepdotsInitParams {
    const key = typeof config.key === 'string' ? config.key.trim() : '';
    if (!key) return config;
    return {
        ...config,
        apiKey: config.apiKey || key,
        analytics: config.analytics ?? { publicKey: key, integration: key },
    };
}
