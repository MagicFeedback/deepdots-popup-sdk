import { describe, expect, it, vi } from 'vitest';
import {
  createHermesRejectionHub,
  enablePromiseRejectionTracking,
  registerReactNativePlatform,
  setSharedRejectionHub,
  resetReactNativePlatform,
  type RejectionTrackingOptions,
} from './react-native-platform';

function fakeHermes() {
  let options: RejectionTrackingOptions | undefined;
  return {
    enablePromiseRejectionTracker: vi.fn((o?: RejectionTrackingOptions) => { options = o; }),
    current: () => options,
    reject(id: number, error: unknown) { options?.onUnhandled?.(id, error); },
    handled(id: number) { options?.onHandled?.(id, undefined); },
  };
}

describe('createHermesRejectionHub', () => {
  it('sin listeners es transparente: lo que instale el host va tal cual a Hermes', () => {
    const hermes = fakeHermes();
    const original = hermes.enablePromiseRejectionTracker;
    createHermesRejectionHub(hermes, { dev: false });
    const host = { allRejections: false, onUnhandled: vi.fn() };
    hermes.enablePromiseRejectionTracker(host);
    expect(original).toHaveBeenCalledWith(host);
  });

  it('con listener: todas las rejections, y encadena al tracker que el host instale después', () => {
    const hermes = fakeHermes();
    const hub = createHermesRejectionHub(hermes, { dev: false })!;
    const ours = vi.fn();
    hub.addUnhandledListener(ours);
    expect(hermes.current()?.allRejections).toBe(true);

    const onUnhandled = vi.fn();
    const onHandled = vi.fn();
    hermes.enablePromiseRejectionTracker({ allRejections: true, onUnhandled, onHandled });
    hermes.reject(1, new Error('a'));
    hermes.handled(1);
    expect(ours).toHaveBeenCalledTimes(1);
    expect(onUnhandled).toHaveBeenCalledWith(1, expect.any(Error));
    expect(onHandled).toHaveBeenCalledTimes(1);
  });

  it('respeta allRejections:false del host (solo ReferenceError/TypeError/RangeError le llegan)', () => {
    const hermes = fakeHermes();
    const hub = createHermesRejectionHub(hermes, { dev: false })!;
    const ours = vi.fn();
    hub.addUnhandledListener(ours);
    const host = vi.fn();
    hermes.enablePromiseRejectionTracker({ allRejections: false, onUnhandled: host });
    hermes.reject(1, new Error('plain'));
    hermes.reject(2, new TypeError('type'));
    expect(ours).toHaveBeenCalledTimes(2);
    expect(host).toHaveBeenCalledTimes(1);
  });

  it('en desarrollo, sin tracker del host, repone el aviso rojo y el de "handled" de React Native', () => {
    const hermes = fakeHermes();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hub = createHermesRejectionHub(hermes, { dev: true })!;
    hub.addUnhandledListener(() => {});
    hermes.reject(3, new Error('dev'));
    hermes.handled(3);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toBe('Uncaught (in promise, id: 3): "Error: dev"');
    expect(String(warn.mock.calls[0][0])).toContain('Promise rejection handled (id: 3)');
    error.mockRestore();
    warn.mockRestore();
  });

  it('un listener que lanza no corta la cadena; quitar el listener deja de avisarle', () => {
    const hermes = fakeHermes();
    const hub = createHermesRejectionHub(hermes, { dev: false })!;
    const remove = hub.addUnhandledListener(() => { throw new Error('bad listener'); });
    const host = vi.fn();
    hermes.enablePromiseRejectionTracker({ allRejections: true, onUnhandled: host });
    expect(() => hermes.reject(1, new Error('x'))).not.toThrow();
    expect(host).toHaveBeenCalledTimes(1);
    remove();
    const other = vi.fn();
    hub.addUnhandledListener(other);
    hermes.reject(2, new Error('y'));
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('si Hermes falla al activar el tracker, no lanza y lo reintenta con el siguiente listener', () => {
    let fail = true;
    const hermes = {
      enablePromiseRejectionTracker: vi.fn(() => {
        if (fail) throw new Error('hermes');
      }),
    };
    const hub = createHermesRejectionHub(hermes, { dev: false })!;
    expect(() => hub.addUnhandledListener(() => {})).not.toThrow();
    fail = false;
    hub.addUnhandledListener(() => {});
    expect(hermes.enablePromiseRejectionTracker).toBeDefined();
  });

  describe('Hermes congelado (React Native 0.89): no se puede envolver el tracker', () => {
    // Como `HermesInternal` en RN 0.89: el objeto y la propiedad son de solo lectura.
    function frozenHermes() {
      let options: RejectionTrackingOptions | undefined;
      const native = vi.fn((o?: RejectionTrackingOptions) => { options = o; });
      const hermes = Object.freeze({ enablePromiseRejectionTracker: native });
      return {
        hermes,
        native,
        reject: (id: number, error: unknown) => options?.onUnhandled?.(id, error),
        handled: (id: number) => options?.onHandled?.(id, undefined),
      };
    }

    it('crea el hub y enciende el tracker nativo al engancharse el primer listener', () => {
      const h = frozenHermes();
      const hub = createHermesRejectionHub(h.hermes, { dev: false })!;
      expect(hub).not.toBeNull();
      expect(h.native).not.toHaveBeenCalled();
      const ours = vi.fn();
      hub.addUnhandledListener(ours);
      expect(h.native).toHaveBeenCalledTimes(1);
      expect(h.native.mock.calls[0][0]).toMatchObject({ allRejections: true });
      h.reject(1, new Error('boom'));
      expect(ours).toHaveBeenCalledTimes(1);
    });

    it('una rejection que el host maneja con catch no llega a Hermes como unhandled', () => {
      const h = frozenHermes();
      const hub = createHermesRejectionHub(h.hermes, { dev: false })!;
      const ours = vi.fn();
      hub.addUnhandledListener(ours);
      // Hermes solo llama a onUnhandled para promesas sin handler: aquí no se llama.
      h.handled(2);
      expect(ours).not.toHaveBeenCalled();
    });

    it('en desarrollo repone el aviso rojo de React Native; en release no avisa', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const dev = frozenHermes();
      createHermesRejectionHub(dev.hermes, { dev: true })!.addUnhandledListener(() => {});
      dev.reject(0, new Error('x'));
      expect(error).toHaveBeenCalledWith('Uncaught (in promise, id: 0): "Error: x"');
      error.mockClear();
      const rel = frozenHermes();
      createHermesRejectionHub(rel.hermes, { dev: false })!.addUnhandledListener(() => {});
      rel.reject(0, new Error('x'));
      expect(error).not.toHaveBeenCalled();
      error.mockRestore();
    });

    describe('tracker del host registrado con setHostTracker / enablePromiseRejectionTracking', () => {
      const wire = (h: ReturnType<typeof frozenHermes>) => {
        const hub = createHermesRejectionHub(h.hermes, { dev: false })!;
        registerReactNativePlatform({ os: 'ios', promiseRejections: hub });
        setSharedRejectionHub(hub);
        return hub;
      };
      const afterEachReset = () => { resetReactNativePlatform(); setSharedRejectionHub(null); };

      it('registrado ANTES del SDK: el host y el SDK reciben la rejection, una vez cada uno', () => {
        const h = frozenHermes();
        const hub = wire(h);
        const host = { allRejections: true, onUnhandled: vi.fn(), onHandled: vi.fn() };
        expect(enablePromiseRejectionTracking(host)).toBe(true);
        const ours = vi.fn();
        hub.addUnhandledListener(ours);
        const err = new Error('boom');
        h.reject(7, err);
        expect(ours).toHaveBeenCalledTimes(1);
        expect(host.onUnhandled).toHaveBeenCalledTimes(1);
        expect(host.onUnhandled).toHaveBeenCalledWith(7, err);
        h.handled(7);
        expect(host.onHandled).toHaveBeenCalledTimes(1);
        afterEachReset();
      });

      it('registrado DESPUÉS del SDK: el tracker del SDK sigue activo y el host también recibe', () => {
        const h = frozenHermes();
        const hub = wire(h);
        const ours = vi.fn();
        hub.addUnhandledListener(ours);
        const host = { allRejections: true, onUnhandled: vi.fn() };
        enablePromiseRejectionTracking(host);
        h.reject(1, new Error('late'));
        expect(ours).toHaveBeenCalledTimes(1);
        expect(host.onUnhandled).toHaveBeenCalledTimes(1);
        afterEachReset();
      });

      it('una rejection manejada (solo onHandled) no se reporta como unhandled a nadie', () => {
        const h = frozenHermes();
        const hub = wire(h);
        const ours = vi.fn();
        hub.addUnhandledListener(ours);
        const host = { allRejections: true, onUnhandled: vi.fn(), onHandled: vi.fn() };
        enablePromiseRejectionTracking(host);
        h.handled(3);
        expect(ours).not.toHaveBeenCalled();
        expect(host.onUnhandled).not.toHaveBeenCalled();
        afterEachReset();
      });

      it('sin listeners del SDK pasa las opciones del host tal cual a Hermes', () => {
        const h = frozenHermes();
        wire(h);
        const host = { allRejections: false, onUnhandled: vi.fn() };
        enablePromiseRejectionTracking(host);
        expect(h.native).toHaveBeenCalledWith(host);
        afterEachReset();
      });

      it('respeta allRejections:false del host y quitar el tracker del host lo deja de avisar', () => {
        const h = frozenHermes();
        const hub = wire(h);
        const ours = vi.fn();
        hub.addUnhandledListener(ours);
        const host = { onUnhandled: vi.fn() };
        enablePromiseRejectionTracking(host);
        h.reject(1, 'plain string');
        h.reject(2, new TypeError('t'));
        expect(ours).toHaveBeenCalledTimes(2);
        expect(host.onUnhandled).toHaveBeenCalledTimes(1);
        enablePromiseRejectionTracking(undefined);
        h.reject(3, new TypeError('t'));
        expect(host.onUnhandled).toHaveBeenCalledTimes(1);
        expect(ours).toHaveBeenCalledTimes(3);
        afterEachReset();
      });

      it('devuelve false y no lanza sin hub (web, JSC)', () => {
        resetReactNativePlatform();
        setSharedRejectionHub(null);
        expect(enablePromiseRejectionTracking({ onUnhandled: () => {} })).toBe(false);
      });
    });

    it('si Hermes falla al activar, no lanza y reintenta con el siguiente listener', () => {
      let fail = true;
      const native = vi.fn(() => { if (fail) throw new Error('hermes'); });
      const hub = createHermesRejectionHub(Object.freeze({ enablePromiseRejectionTracker: native }), { dev: false })!;
      expect(() => hub.addUnhandledListener(() => {})).not.toThrow();
      fail = false;
      hub.addUnhandledListener(() => {});
      expect(native).toHaveBeenCalledTimes(2);
    });
  });

  it('sin la función de Hermes o sin Hermes, devuelve null sin lanzar', () => {
    expect(createHermesRejectionHub(undefined, { dev: false })).toBeNull();
    expect(createHermesRejectionHub({}, { dev: false })).toBeNull();
  });
});
