/**
 * Auto-wiring de React Native: concentra TODA la configuración en el SDK para que el
 * host solo tenga que envolver su app en un `<DeepdotsProvider config={...}>`.
 *
 * No importa React ni librerías nativas: el host (o el Provider) le pasa los módulos
 * nativos que tenga instalados (MMKV, device-info, AppState). Todo es opcional y degrada
 * con elegancia (sin MMKV → in-memory; sin device-info → sin device info).
 */
import type { DeepdotsPopups } from '../core/deepdots-popups';
import type { DeepdotsInitParams } from '../types';
import type { KeyValueStorage } from '../tracking/tracking-manager';
import type { DeviceInfo } from '../analytics/device-info';
import type { PopupRenderer } from '../platform/renderer';
import type { ReactNativeErrorUtils } from '../analytics/crash-reporter';
import type { BackgroundTaskRunner } from '../analytics/background-task';

/**
 * Forma mínima de `react-native-mmkv` (instancia MMKV). v2/v3 borran con `delete()`; v4 (la que
 * instala Expo 58, `createMMKV()`) lo renombró a `remove()` y ya no tiene `delete()`.
 */
export interface MmkvLike {
  getString(key: string): string | undefined | null;
  set(key: string, value: string): void;
  delete?(key: string): unknown;
  remove?(key: string): unknown;
}

/** Forma mínima de `react-native-device-info`. */
export interface DeviceInfoLike {
  isTablet?: () => boolean;
  getSystemVersion?: () => string;
  getDeviceId?: () => string;
  getVersion?: () => string;
}

/** Forma mínima de `AppState` de react-native. */
export interface AppStateLike {
  addEventListener(type: 'change', listener: (state: string) => void): { remove: () => void } | void;
}

export interface ReactNativeSetupDeps {
  mmkv?: MmkvLike | null;
  deviceInfo?: DeviceInfoLike | null;
  appState?: AppStateLike | null;
  platform?: 'web' | 'android' | 'ios';
  renderer?: PopupRenderer;
  /** `global.ErrorUtils` de RN (para capturar errores JS no manejados). Default: `globalThis.ErrorUtils`. */
  errorUtils?: ReactNativeErrorUtils | null;
  /**
   * Background task nativa para los envíos (iOS, DD-55). Si `config.backgroundTask` viene, gana
   * ese. Para `react-native-background-timer`: `backgroundTimerTask(BackgroundTimer)`.
   */
  backgroundTask?: BackgroundTaskRunner | null;
}

/**
 * Lo que el host puede pasar como `mmkv` al `DeepdotsProvider` (DD-656): una instancia ya creada
 * o el propio módulo (`import * as MMKVModule from 'react-native-mmkv'`). Con el módulo, el SDK
 * crea su instancia `deepdots-sdk`: `createMMKV()` en v4 (Expo 58) y `new MMKV()` en v2/v3.
 */
export type MmkvInput =
  | MmkvLike
  | {
      createMMKV?: (config?: { id: string }) => MmkvLike;
      MMKV?: new (config?: { id: string }) => MmkvLike;
    };

export const DEEPDOTS_MMKV_ID = 'deepdots-sdk';

/**
 * Convierte lo que pasa el host en una instancia MMKV usable, o `null` (storage en memoria).
 * Nunca lanza: si el módulo nativo no está enlazado, crear la instancia falla y se degrada.
 */
export function resolveMmkv(input: unknown, id: string = DEEPDOTS_MMKV_ID): MmkvLike | null {
  if (!input || typeof input !== 'object') return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const x = input as any;
  if (typeof x.getString === 'function' && typeof x.set === 'function') return x as MmkvLike;
  const mod = x.default && typeof x.default === 'object' && !x.createMMKV && !x.MMKV ? x.default : x;
  try {
    if (typeof mod.createMMKV === 'function') return mod.createMMKV({ id });
    if (typeof mod.MMKV === 'function') return new mod.MMKV({ id });
  } catch {
    return null;
  }
  return null;
}

/**
 * Acepta `import DeviceInfo from 'react-native-device-info'` (el objeto) o el módulo entero
 * (`import * as`, con `default`). Devuelve `null` si no parece device-info.
 */
export function resolveDeviceInfo(input: unknown): DeviceInfoLike | null {
  if (!input || typeof input !== 'object') return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const x = input as any;
  const looksLike = (o: unknown) =>
    !!o && typeof o === 'object' &&
    ['isTablet', 'getSystemVersion', 'getDeviceId', 'getVersion'].some(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (k) => typeof (o as any)[k] === 'function',
    );
  if (looksLike(x)) return x as DeviceInfoLike;
  if (looksLike(x.default)) return x.default as DeviceInfoLike;
  return null;
}

/** Adaptador KeyValueStorage (síncrono) sobre una instancia de MMKV. */
export function mmkvStorage(mmkv: MmkvLike): KeyValueStorage {
  return {
    getItem: (k) => mmkv.getString(k) ?? null,
    setItem: (k, v) => mmkv.set(k, v),
    removeItem: (k) => {
      if (typeof mmkv.remove === 'function') mmkv.remove(k);
      else if (typeof mmkv.delete === 'function') mmkv.delete(k);
    },
  };
}

/** Recoge device info desde react-native-device-info (Technology #11–13). */
export function collectRnDevice(d: DeviceInfoLike): DeviceInfo {
  return {
    device_type: d.isTablet?.() ? 'tablet' : 'mobile',
    os_version: d.getSystemVersion?.(),
    device_model: d.getDeviceId?.(),
    app_version: d.getVersion?.(),
  };
}

/**
 * Configura el SDK para React Native en una sola llamada: storage persistente (MMKV),
 * device info, platform, init y lifecycle (AppState → onForeground/onBackground).
 * Devuelve una función de limpieza (quita el listener de AppState).
 */
export function setupReactNative(
  sdk: DeepdotsPopups,
  config: DeepdotsInitParams,
  deps: ReactNativeSetupDeps = {},
): () => void {
  if (deps.renderer) sdk.setRenderer(deps.renderer);

  const storage = deps.mmkv ? mmkvStorage(deps.mmkv) : config.storage;
  const device = deps.deviceInfo ? collectRnDevice(deps.deviceInfo) : config.device;
  const platform = deps.platform ?? config.platform;

  const backgroundTask = config.backgroundTask ?? deps.backgroundTask ?? undefined;

  // Con `appState` el listener lo pone esta función (abajo): se apaga el automático del core
  // para no tener dos (no duplicaría datos, pero sobra).
  const autoTrack = deps.appState?.addEventListener
    ? { ...config.autoTrack, lifecycle: false }
    : config.autoTrack;

  sdk.init({ ...config, storage, device, platform, backgroundTask, autoTrack });

  // Captura de errores JS no manejados en RN (no hay `window`): usa el ErrorUtils inyectado
  // o el global del runtime RN. Degrada si no existe.
  // `autoTrack.errors: false` solo deja el ErrorUtils que pase el host a mano.
  const errorUtils =
    deps.errorUtils
    ?? (config.autoTrack?.errors === false
      ? undefined
      : (globalThis as { ErrorUtils?: ReactNativeErrorUtils }).ErrorUtils);
  if (errorUtils && typeof errorUtils.setGlobalHandler === 'function') {
    sdk.installReactNativeCrashHandler(errorUtils);
  }

  let subscription: { remove: () => void } | void;
  if (deps.appState?.addEventListener) {
    subscription = deps.appState.addEventListener('change', (state) => {
      if (state === 'active') sdk.onForeground();
      // Solo 'background' es fin de sesión. En iOS 'inactive' es transitorio (llamada
      // entrante, app switcher) y cerrar sesión ahí partiría la sesión en dos: se envía
      // lo acumulado (con el engagement y la pantalla en curso), por si el SO suspende o mata
      // la app, pero sin cerrar el registro.
      else if (state === 'background') sdk.onBackground();
      else sdk.onInactive();
    });
  }

  return () => {
    if (subscription && typeof subscription.remove === 'function') subscription.remove();
  };
}
