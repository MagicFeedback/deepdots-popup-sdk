import { describe, it, expect, beforeEach } from 'vitest';
import {
  TrackingManager,
  InMemoryStorage,
  STORAGE_KEYS,
  buildSurveyIdentity,
} from './tracking-manager';
import { SDK_IDENTIFIER } from '../version';
import pkg from '../../package.json';

/**
 * Tabla de casos de paridad — Contrato común Fase 1 §8 (revisado).
 * El session_id lo provee el BACKEND (respuesta de POST /sdk/popups) y lo cosen por
 * user_id; el SDK solo lo cachea. El SDK NO genera ni expira sesiones.
 * Estos mismos casos deben replicarse en el SDK KMP (commonTest).
 */
describe('TrackingManager', () => {
  let storage: InMemoryStorage;
  let counter: number;
  const uuid = () => `uuid-${++counter}`;
  let clock: number;
  const now = () => clock;

  beforeEach(() => {
    storage = new InMemoryStorage();
    counter = 0;
    clock = 1_000_000;
  });

  const make = (overrides: Partial<ConstructorParameters<typeof TrackingManager>[0]> = {}) =>
    new TrackingManager({ storage, now, uuid, ...overrides });

  describe('user_id', () => {
    it('isAnonymous only with the SDK-generated id (DD-1060)', () => {
      expect(make().isAnonymous()).toBe(true);
      expect(make({ clientUserId: 'client-123' }).isAnonymous()).toBe(false);
      expect(make({ enabled: false }).isAnonymous()).toBe(false);
    });

    it('uses the client-provided id without generating or persisting one', () => {
      const tm = make({ clientUserId: 'client-123' });

      expect(tm.getUserId()).toBe('client-123');
      expect(storage.getItem(STORAGE_KEYS.userId)).toBeNull();
      expect(tm.isNewUser()).toBe(false);
    });

    it('generates a user_id once and reuses it on later starts (persistence)', () => {
      const first = make();
      expect(first.getUserId()).toBe('uuid-1');
      expect(storage.getItem(STORAGE_KEYS.userId)).toBe('uuid-1');
      expect(first.isNewUser()).toBe(true);

      const second = make(); // nuevo arranque, mismo storage
      expect(second.getUserId()).toBe('uuid-1'); // reutiliza, NO genera uuid-2
      expect(second.isNewUser()).toBe(false); // returning
    });

    it('stores first_seen when generating an id', () => {
      const tm = make();
      tm.getUserId();
      expect(storage.getItem(STORAGE_KEYS.firstSeen)).toBe(String(clock));
    });
  });

  describe('session_id (backend-owned)', () => {
    it('is null until the backend provides one', () => {
      expect(make().getSessionId()).toBeNull();
    });

    it('caches the session_id provided by the backend response', () => {
      const tm = make();
      tm.setSessionId('backend-session-1');
      expect(tm.getSessionId()).toBe('backend-session-1');
    });

    it('does not persist the session_id (backend stitches by user_id)', () => {
      const tm = make();
      tm.setSessionId('backend-session-1');
      // nada relacionado con sesión se guarda en storage
      expect(storage.getItem('deepdots.session.id')).toBeNull();
    });
  });

  describe('storage namespace', () => {
    it('uses the exact deepdots.* keys for identity only', () => {
      expect(STORAGE_KEYS.userId).toBe('deepdots.user_id');
      expect(STORAGE_KEYS.firstSeen).toBe('deepdots.user.first_seen');
    });
  });

  describe('setTrackingEnabled', () => {
    it('does not generate id nor accept a session when disabled', () => {
      const tm = make();
      tm.setTrackingEnabled(false);

      expect(tm.getUserId()).toBeNull();
      tm.setSessionId('ignored');
      expect(tm.getSessionId()).toBeNull();
      expect(storage.getItem(STORAGE_KEYS.userId)).toBeNull();
    });

    it('re-enabling starts a new identity (DD-1273: disabling deletes the stored one)', () => {
      const tm = make();
      const id = tm.getUserId();

      tm.setTrackingEnabled(false);
      expect(tm.getUserId()).toBeNull();

      tm.setTrackingEnabled(true);
      expect(tm.getUserId()).not.toBe(id);
      expect(tm.getUserId()).toBeTruthy();
    });

    it('is enabled by default', () => {
      expect(make().isTrackingEnabled()).toBe(true);
    });
  });
});

describe('buildSurveyIdentity', () => {
  it('puts the user id in profile and session_id + user_id in metadata', () => {
    const { profile, metadata } = buildSurveyIdentity('user-1', 'session-1');

    expect(profile).toEqual([{ key: 'external-user-id', value: ['user-1'] }]);
    expect(metadata).toEqual([
      { key: 'session_id', value: ['session-1'] },
      { key: 'user_id', value: ['user-1'] },
      { key: 'deepdots_channel', value: ['popup'] },
      { key: 'deepdots_sdk', value: [SDK_IDENTIFIER] },
    ]);
  });

  it('omits session_id when the backend has not provided one yet', () => {
    const { profile, metadata } = buildSurveyIdentity('user-1', null);
    expect(profile).toEqual([{ key: 'external-user-id', value: ['user-1'] }]);
    expect(metadata).toEqual([
      { key: 'user_id', value: ['user-1'] },
      { key: 'deepdots_channel', value: ['popup'] },
      { key: 'deepdots_sdk', value: [SDK_IDENTIFIER] },
    ]);
  });

  it('includes mini_service in metadata when a mini-service is active (#33 CSAT)', () => {
    const { metadata } = buildSurveyIdentity('user-1', 'session-1', 'checkout');
    expect(metadata).toEqual([
      { key: 'session_id', value: ['session-1'] },
      { key: 'user_id', value: ['user-1'] },
      { key: 'mini_service', value: ['checkout'] },
      { key: 'deepdots_channel', value: ['popup'] },
      { key: 'deepdots_sdk', value: [SDK_IDENTIFIER] },
    ]);
  });

  it('only carries the channel and SDK when tracking yields no ids (disabled)', () => {
    const { profile, metadata } = buildSurveyIdentity(null, null);
    expect(profile).toEqual([]);
    expect(metadata).toEqual([
      { key: 'deepdots_channel', value: ['popup'] },
      { key: 'deepdots_sdk', value: [SDK_IDENTIFIER] },
    ]);
  });

  it('identifies the SDK as web@<package.json version>', () => {
    const { metadata } = buildSurveyIdentity('user-1', null);
    expect(metadata).toContainEqual({ key: 'deepdots_sdk', value: [`web@${pkg.version}`] });
  });

  it('includes deepdots_analytics_feedback_session_id in metadata when analytics session is known', () => {
    const { metadata } = buildSurveyIdentity('user-1', 'session-1', null, 'fbk-sess-42');
    expect(metadata).toContainEqual({ key: 'deepdots_analytics_feedback_session_id', value: ['fbk-sess-42'] });
  });
});

describe('TrackingManager: tracking off deletes the stored identity (DD-1273)', () => {
  let counter: number;
  const uuid = () => `uuid-${++counter}`;
  beforeEach(() => {
    counter = 0;
  });

  it('setTrackingEnabled(false) removes user_id and first_seen and clears the session', () => {
    const storage = new InMemoryStorage();
    const t = new TrackingManager({ storage, uuid });
    expect(t.getUserId()).toBe('uuid-1');
    t.setSessionId('srv-1');
    expect(storage.getItem(STORAGE_KEYS.userId)).toBe('uuid-1');
    expect(storage.getItem(STORAGE_KEYS.firstSeen)).not.toBeNull();

    t.setTrackingEnabled(false);

    expect(storage.getItem(STORAGE_KEYS.userId)).toBeNull();
    expect(storage.getItem(STORAGE_KEYS.firstSeen)).toBeNull();
    expect(t.getUserId()).toBeNull();
    expect(t.getSessionId()).toBeNull();
    expect(t.isNewUser()).toBe(false);
  });

  it('init with enabled:false wipes a pre-filled identity', () => {
    const storage = new InMemoryStorage();
    storage.setItem(STORAGE_KEYS.userId, 'old-id');
    storage.setItem(STORAGE_KEYS.firstSeen, '123');
    const t = new TrackingManager({ storage, enabled: false });
    expect(storage.getItem(STORAGE_KEYS.userId)).toBeNull();
    expect(storage.getItem(STORAGE_KEYS.firstSeen)).toBeNull();
    expect(t.getUserId()).toBeNull();
  });

  it('keeps contact attributes untouched', () => {
    const storage = new InMemoryStorage();
    storage.setItem(STORAGE_KEYS.contactAttributes, '{"a":1}');
    const t = new TrackingManager({ storage, uuid });
    t.getUserId();
    t.setTrackingEnabled(false);
    expect(storage.getItem(STORAGE_KEYS.contactAttributes)).toBe('{"a":1}');
  });

  it('survey identity carries no id after disabling', () => {
    const t = new TrackingManager({ storage: new InMemoryStorage(), uuid });
    t.getUserId();
    t.setSessionId('srv-1');
    t.setTrackingEnabled(false);
    const { profile, metadata } = buildSurveyIdentity(t.getUserId(), t.getSessionId());
    expect(profile.find((p) => p.key === 'external-user-id')).toBeUndefined();
    expect(metadata.find((m) => m.key === 'user_id')).toBeUndefined();
    expect(metadata.find((m) => m.key === 'session_id')).toBeUndefined();
  });

  it('re-enabling generates a new id and persists it', () => {
    const storage = new InMemoryStorage();
    const t = new TrackingManager({ storage, uuid });
    const first = t.getUserId();
    t.setTrackingEnabled(false);
    t.setTrackingEnabled(true);
    const second = t.getUserId();
    expect(second).not.toBe(first);
    expect(storage.getItem(STORAGE_KEYS.userId)).toBe(second);
    expect(t.isNewUser()).toBe(true);
  });

  it('does not throw when storage.removeItem throws', () => {
    const storage = new InMemoryStorage();
    storage.removeItem = () => {
      throw new Error('blocked');
    };
    const t = new TrackingManager({ storage, uuid });
    t.getUserId();
    expect(() => t.setTrackingEnabled(false)).not.toThrow();
    expect(t.getUserId()).toBeNull();
  });
});
