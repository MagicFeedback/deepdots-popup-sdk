import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DeepdotsPopups } from '../core/deepdots-popups';
import { NoopPopupRenderer } from '../platform/renderer';
import { setupReactNative, mmkvStorage, collectRnDevice, resolveMmkv, resolveDeviceInfo } from './setup';

// Fakes de los módulos nativos
function fakeMmkv() {
  const m = new Map<string, string>();
  return {
    getString: (k: string) => m.get(k),
    set: (k: string, v: string) => void m.set(k, v),
    delete: (k: string) => void m.delete(k),
    _map: m,
  };
}

const fakeDeviceInfo = {
  isTablet: () => false,
  getSystemVersion: () => '17.4',
  getDeviceId: () => 'iPhone15,2',
  getVersion: () => '3.1.0',
};

describe('mmkvStorage', () => {
  it('adapta MMKV a la interfaz KeyValueStorage', () => {
    const s = mmkvStorage(fakeMmkv());
    s.setItem('k', 'v');
    expect(s.getItem('k')).toBe('v');
    s.removeItem('k');
    expect(s.getItem('k')).toBeNull();
  });
});

describe('mmkvStorage con react-native-mmkv v4 (remove, sin delete)', () => {
  function fakeMmkvV4() {
    const m = new Map<string, string>();
    return {
      getString: (k: string) => m.get(k),
      set: (k: string, v: string) => void m.set(k, v),
      remove: (k: string) => m.delete(k),
    };
  }

  it('borra con remove() y no lanza', () => {
    const s = mmkvStorage(fakeMmkvV4());
    s.setItem('k', 'v');
    expect(() => s.removeItem('k')).not.toThrow();
    expect(s.getItem('k')).toBeNull();
  });

  it('un crash ya reenviado no se reenvía en el arranque siguiente', () => {
    const mmkv = fakeMmkvV4();
    mmkv.set('deepdots.crash.queue', JSON.stringify([{
      crashedAt: 1, crashType: 'Error', message: 'boom', stack: '', fatal: true, handled: false,
      severity: 'fatal', sessionId: null,
    }]));
    const first = new DeepdotsPopups();
    first.setRenderer(new NoopPopupRenderer());
    setupReactNative(first, { debug: false }, { mmkv, errorUtils: null });
    expect(mmkv.getString('deepdots.crash.queue')).toBeUndefined();
  });
});

describe('collectRnDevice', () => {
  it('mapea react-native-device-info al DeviceInfo del SDK', () => {
    expect(collectRnDevice(fakeDeviceInfo)).toEqual({
      device_type: 'mobile',
      os_version: '17.4',
      device_model: 'iPhone15,2',
      app_version: '3.1.0',
    });
  });
});

describe('setupReactNative', () => {
  let sdk: DeepdotsPopups;
  beforeEach(() => {
    localStorage.clear();
    sdk = new DeepdotsPopups();
  });

  it('inyecta storage (MMKV), device y platform; persiste el user_id en MMKV', () => {
    const mmkv = fakeMmkv();
    setupReactNative(sdk, { apiKey: 'k' }, {
      mmkv,
      deviceInfo: fakeDeviceInfo,
      platform: 'ios',
      renderer: new NoopPopupRenderer(),
    });

    const uid = sdk.getUserId();
    expect(uid).toBeTruthy();
    expect(mmkv.getString('deepdots.user_id')).toBe(uid); // persistido en MMKV
    const ctx = sdk.previewAnalytics().context;
    expect(ctx.platform).toBe('ios');
    expect(ctx.device).toMatchObject({ os_version: '17.4', device_model: 'iPhone15,2', app_version: '3.1.0' });
  });

  it('conecta AppState a onForeground/onBackground y devuelve cleanup', () => {
    let handler: ((s: string) => void) | null = null;
    const remove = vi.fn();
    const appState = {
      addEventListener: (_t: 'change', cb: (s: string) => void) => {
        handler = cb;
        return { remove };
      },
    };
    const onFg = vi.spyOn(sdk, 'onForeground');
    const onBg = vi.spyOn(sdk, 'onBackground');

    const dispose = setupReactNative(sdk, { apiKey: 'k' }, {
      appState,
      renderer: new NoopPopupRenderer(),
    });

    handler!('active');
    handler!('background');
    expect(onFg).toHaveBeenCalledTimes(1);
    expect(onBg).toHaveBeenCalledTimes(1);

    // 'inactive' (iOS: llamada entrante, app switcher) NO cierra sesión: solo envía lo acumulado.
    const flush = vi.spyOn(sdk, 'flushAnalytics');
    handler!('inactive');
    expect(onBg).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(1);

    dispose();
    expect(remove).toHaveBeenCalled();
  });

  it('degrada sin módulos nativos (sin crashear)', () => {
    expect(() => setupReactNative(sdk, { apiKey: 'k' }, { renderer: new NoopPopupRenderer() })).not.toThrow();
    expect(sdk.getUserId()).toBeTruthy(); // funciona con storage por defecto
  });

  it('engancha global.ErrorUtils para capturar errores JS no manejados de RN', () => {
    let handler: ((error: unknown, isFatal?: boolean) => void) | undefined;
    const errorUtils = {
      getGlobalHandler: () => handler,
      setGlobalHandler: (h: (error: unknown, isFatal?: boolean) => void) => { handler = h; },
    };
    const spy = vi.spyOn(sdk, 'installReactNativeCrashHandler');

    setupReactNative(sdk, { apiKey: 'k' }, { errorUtils, renderer: new NoopPopupRenderer() });

    expect(spy).toHaveBeenCalledWith(errorUtils);
    expect(typeof handler).toBe('function');
  });
});

describe('resolveMmkv (DD-656: el host pasa MMKV al Provider)', () => {
  function store() {
    const m = new Map<string, string>();
    return { getString: (k: string) => m.get(k), set: (k: string, v: string) => void m.set(k, v), remove: (k: string) => m.delete(k) };
  }

  it('una instancia ya creada se usa tal cual', () => {
    const inst = store();
    expect(resolveMmkv(inst)).toBe(inst);
  });

  it('módulo v4: usa createMMKV({ id: deepdots-sdk })', () => {
    const inst = store();
    const createMMKV = vi.fn(() => inst);
    expect(resolveMmkv({ createMMKV })).toBe(inst);
    expect(createMMKV).toHaveBeenCalledWith({ id: 'deepdots-sdk' });
  });

  it('módulo v2/v3: usa new MMKV({ id })', () => {
    const ids: string[] = [];
    class MMKV { constructor(c: { id: string }) { ids.push(c.id); } getString() { return undefined; } set() {} }
    const r = resolveMmkv({ MMKV });
    expect(r).toBeInstanceOf(MMKV);
    expect(ids).toEqual(['deepdots-sdk']);
  });

  it('módulo envuelto en default (interop CJS)', () => {
    const inst = store();
    expect(resolveMmkv({ default: { createMMKV: () => inst } })).toBe(inst);
  });

  it('si crear la instancia lanza (módulo nativo sin enlazar) degrada a null', () => {
    expect(resolveMmkv({ createMMKV: () => { throw new Error('not linked'); } })).toBeNull();
  });

  it('nada o algo raro → null', () => {
    expect(resolveMmkv(undefined)).toBeNull();
    expect(resolveMmkv(null)).toBeNull();
    expect(resolveMmkv({})).toBeNull();
    expect(resolveMmkv('x')).toBeNull();
  });
});

describe('resolveDeviceInfo', () => {
  it('el objeto default de react-native-device-info', () => {
    expect(resolveDeviceInfo(fakeDeviceInfo)).toBe(fakeDeviceInfo);
  });
  it('el módulo con default', () => {
    expect(resolveDeviceInfo({ default: fakeDeviceInfo })).toBe(fakeDeviceInfo);
  });
  it('nada → null', () => {
    expect(resolveDeviceInfo(undefined)).toBeNull();
    expect(resolveDeviceInfo({ foo: 1 })).toBeNull();
  });
});
