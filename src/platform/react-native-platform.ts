/**
 * Lo que el SDK necesita de React Native para detectar solo el ciclo de vida y el tiempo de
 * background (DD-55, contrato de detección automática). El core no importa `react-native` (se
 * usa también en web): lo registra la entrada de React Native del paquete
 * (`src/index.native.ts`, que Metro elige por la condición `react-native`) y el Provider.
 */
import type { AppStateLike } from '../react-native/setup';
import type { BackgroundTaskRunner } from '../analytics/background-task';

/** Forma del módulo nativo `DeepdotsBackgroundTask` (ios/DeepdotsBackgroundTask.m). */
export interface NativeBackgroundTaskModule {
  begin(token: string, name: string): void;
  end(token: string): void;
}

export interface ReactNativePlatform {
  /** `Platform.OS`. */
  os: string;
  /** `AppState` de react-native. */
  appState?: AppStateLike | null;
  /** `NativeModules.DeepdotsBackgroundTask`, si el autolinking lo enlazó (iOS). */
  backgroundTaskModule?: NativeBackgroundTaskModule | null;
  /** Promesas rechazadas sin `catch` (Hermes). Null sin Hermes: no se capturan, como antes. */
  promiseRejections?: PromiseRejectionHub | null;
}

let registered: ReactNativePlatform | null = null;

/** Lo llama la entrada de React Native al cargarse. */
export function registerReactNativePlatform(platform: ReactNativePlatform): void {
  registered = platform;
}

export function getReactNativePlatform(): ReactNativePlatform | null {
  return registered;
}

/** Solo tests. */
export function resetReactNativePlatform(): void {
  registered = null;
}

/** Adaptador del módulo nativo al contrato `BackgroundTaskRunner`. */
export function nativeModuleTask(mod: NativeBackgroundTaskModule): BackgroundTaskRunner {
  let seq = 0;
  return (name) => {
    const token = `dd-${Date.now().toString(36)}-${(seq++).toString(36)}`;
    mod.begin(token, name);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      mod.end(token);
    };
  };
}

/**
 * La background task que usa el SDK: la del host si la pasa; si no, la del módulo nativo en iOS;
 * si no hay ninguna, nada (comportamiento anterior: el cierre se guarda y se reenvía al arrancar).
 */
export function resolveBackgroundTask(
  explicit: BackgroundTaskRunner | undefined,
  platform: ReactNativePlatform | null,
): BackgroundTaskRunner | undefined {
  if (explicit) return explicit;
  const mod = platform?.backgroundTaskModule;
  if (platform?.os === 'ios' && mod && typeof mod.begin === 'function' && typeof mod.end === 'function') {
    return nativeModuleTask(mod);
  }
  return undefined;
}

/** Opciones de `HermesInternal.enablePromiseRejectionTracker` (las mismas que `promise/rejection-tracking`). */
export interface RejectionTrackingOptions {
  allRejections?: boolean;
  onUnhandled?: (id: number, error: unknown) => void;
  onHandled?: (id: number, error?: unknown) => void;
}

/** Lo que el SDK necesita de `global.HermesInternal`. */
export interface HermesRejectionTrackerLike {
  enablePromiseRejectionTracker?: (options?: RejectionTrackingOptions) => void;
}

export interface PromiseRejectionHub {
  /** Avisa de cada promesa rechazada sin `catch`. Devuelve la función que lo quita. */
  addUnhandledListener(listener: (error: unknown) => void): () => void;
  /**
   * Registra el tracker del host (mismas opciones que `HermesInternal.enablePromiseRejectionTracker`).
   * El SDK lo guarda y lo llama desde el suyo, así los dos reciben cada rejection aunque Hermes
   * solo admita un tracker. Sin opciones, quita el del host.
   */
  setHostTracker(options?: RejectionTrackingOptions): void;
}

/**
 * Para el host (React Native + Hermes): úsalo EN VEZ de `HermesInternal.enablePromiseRejectionTracker`
 * (o pásalo a Sentry/Crashlytics si te dejan elegir cómo se engancha) para que su tracker y el del
 * SDK convivan. Hermes solo admite un tracker y no deja leer el que hay, así que un tracker
 * instalado por otra vía se sustituye o sustituye al del SDK; esta función es la única forma de
 * componerlos. Devuelve false si no hay hub (web, JSC, sin Hermes): ahí no hace nada.
 */
export function enablePromiseRejectionTracking(options?: RejectionTrackingOptions): boolean {
  try {
    const hub = getSharedRejectionHub();
    if (!hub) return false;
    hub.setHostTracker(options);
    return true;
  } catch {
    return false;
  }
}

/**
 * `dist/index.native.js` y `dist/react-native.js` son bundles distintos, cada uno con su estado de
 * módulo. Hermes solo tiene UN tracker, así que el hub tiene que ser uno solo en todo el proceso:
 * se comparte por `globalThis` (clave `Symbol.for`, que también cruza copias del paquete).
 */
const SHARED_HUB_KEY = Symbol.for('@magicfeedback/popup-sdk:promise-rejection-hub');

export function getSharedRejectionHub(): PromiseRejectionHub | null | undefined {
  try {
    return (globalThis as unknown as Record<symbol, PromiseRejectionHub | null | undefined>)[SHARED_HUB_KEY];
  } catch {
    return undefined;
  }
}

export function setSharedRejectionHub(hub: PromiseRejectionHub | null): void {
  try {
    (globalThis as unknown as Record<symbol, PromiseRejectionHub | null>)[SHARED_HUB_KEY] = hub;
  } catch {
    /* sin globalThis escribible no hay hub compartido: cada bundle usa el suyo */
  }
}

/** Lo que `promise/rejection-tracking` reporta con `allRejections: false`. */
const DEFAULT_REJECTION_WHITELIST = [ReferenceError, TypeError, RangeError];

/** Texto de la rejection como lo arma el tracker de desarrollo de React Native. */
function describeRejection(rejection: unknown): string {
  if (rejection === undefined) return '';
  try {
    if (Object.prototype.toString.call(rejection) === '[object Error]') {
      return Error.prototype.toString.call(rejection);
    }
    return typeof rejection === 'string' ? rejection : JSON.stringify(rejection);
  } catch {
    return String(rejection);
  }
}

/**
 * Promesas rechazadas sin `catch` en React Native (contrato de detección automática, paso 2).
 *
 * Hermes solo admite UN tracker (`enablePromiseRejectionTracker` sustituye al anterior) y no deja
 * leer el que hay. Hay dos modos:
 *
 * - Envuelto: si `HermesInternal.enablePromiseRejectionTracker` se puede sustituir, la entrada de
 *   React Native lo envuelve al importarse el paquete (antes del `Sentry.init()` de la app), y lo
 *   que instale después cualquiera se compone con lo nuestro en vez de sustituirlo.
 * - Directo: Hermes reciente (React Native 0.89) congela `HermesInternal` y su binding global
 *   (no escribible ni configurable): no hay forma de envolver ni de interponer un proxy. Se llama
 *   a la función nativa tal cual cuando se engancha el primer listener (`init()` con
 *   `autoTrack.errors`). El tracker de desarrollo que instaló React Native al arrancar se
 *   sustituye (no se puede leer ni encadenar), así que en `dev` se repone con el mismo aviso rojo
 *   `Uncaught (in promise, id: N)` y el aviso de "handled". Un tracker que el host instale por su
 *   cuenta (Sentry, Crashlytics), antes o después, no se compone: antes lo sustituimos, después
 *   nos sustituye. Para componerlos el host usa `enablePromiseRejectionTracking(options)` (el
 *   hub guarda las opciones y las llama desde el nuestro); con `autoTrack.errors: false` el SDK
 *   no toca nada.
 *
 * Devuelve null sin Hermes o sin el tracker (JSC): el SDK sigue sin capturarlas, como antes.
 */
export function createHermesRejectionHub(
  hermes: HermesRejectionTrackerLike | null | undefined,
  options: { dev: boolean },
): PromiseRejectionHub | null {
  // Se llama al importar el paquete: nada de aquí puede lanzar (un throw en la carga del bundle
  // es fatal en Release). Ante cualquier sorpresa, sin hub: el SDK no captura rejections.
  let original: (options?: RejectionTrackingOptions) => void;
  try {
    if (!hermes || typeof hermes.enablePromiseRejectionTracker !== 'function') return null;
    original = hermes.enablePromiseRejectionTracker.bind(hermes);
  } catch {
    return null;
  }
  const listeners = new Set<(error: unknown) => void>();
  let hostOptions: RejectionTrackingOptions | null = null;
  let active = false;

  const forwardsToHost = (error: unknown): boolean =>
    !!hostOptions?.onUnhandled
    && (hostOptions.allRejections === true
      || DEFAULT_REJECTION_WHITELIST.some((type) => error instanceof type));

  const apply = (): boolean => {
    try {
      install();
      return true;
    } catch {
      return false;
    }
  };

  const install = () => {
    original({
      allRejections: true,
      onUnhandled: (id, error) => {
        listeners.forEach((listener) => {
          try {
            listener(error);
          } catch {
            /* un fallo nuestro no le quita el error al host */
          }
        });
        if (hostOptions?.onUnhandled) {
          if (forwardsToHost(error)) hostOptions.onUnhandled(id, error);
        } else if (options.dev) {
          // Sustituto del tracker de desarrollo de React Native, que ya no está.
          const message = describeRejection(error);
          console.error(`Uncaught (in promise, id: ${id})${message ? `: "${message}"` : ''}`);
        }
      },
      onHandled: (id, error) => {
        if (hostOptions?.onHandled) hostOptions.onHandled(id, error);
        else if (options.dev) {
          console.warn(
            `Promise rejection handled (id: ${id})\n`
            + `This means you can ignore any previous messages of the form "Uncaught (in promise, id: ${id})"`,
          );
        }
      },
    });
  };

  const wrapper = (next?: RejectionTrackingOptions) => {
    hostOptions = next ?? null;
    if (active) install();
    else original(next);
  };

  // Sin poder envolver la función (Hermes la deja congelada) no hay composición posible: se
  // llama a la nativa directamente al engancharse el primer listener (modo directo).
  replaceTracker(hermes, wrapper);

  return {
    setHostTracker(next) {
      wrapper(next);
    },
    addUnhandledListener(listener) {
      listeners.add(listener);
      if (!active) {
        active = apply();
      }
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const TRACKER_KEY = 'enablePromiseRejectionTracker';

/**
 * Sustituye `hermes.enablePromiseRejectionTracker` sin lanzar nunca: asignación si es escribible,
 * `defineProperty` si es de solo lectura pero configurable, y si no (objeto congelado) nada.
 * Devuelve si la sustitución quedó puesta.
 */
function replaceTracker(
  hermes: HermesRejectionTrackerLike,
  wrapper: (options?: RejectionTrackingOptions) => void,
): boolean {
  try {
    const own = Object.getOwnPropertyDescriptor(hermes, TRACKER_KEY);
    if (own && own.writable === false && !own.set) {
      if (!own.configurable) return false;
      Object.defineProperty(hermes, TRACKER_KEY, { ...own, value: wrapper });
    } else {
      hermes.enablePromiseRejectionTracker = wrapper;
    }
    return hermes.enablePromiseRejectionTracker === wrapper;
  } catch {
    return false;
  }
}
