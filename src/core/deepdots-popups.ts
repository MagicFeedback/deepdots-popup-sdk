import { currentHostname, isDevOrTestHost, isLocalDevHost } from './local-dev-host';
import { resolveAppKey } from '../config/app-key';
import { normalizeAppearance, type Appearance } from '../ui/appearance';
import {
    DeepdotsConfig,
    TriggerConfig,
    DeepdotsEvent,
    DeepdotsEventType,
    EventListener,
    DeepdotsInitParams,
    DeepdotsLogger,
    FeedbackSession,
    PopupDefinition,
    PopupTriggerCondition,
    PopupActions,
    PopupTrigger,
    PopupTriggerConditionStatus,
    POPUP_TRIGGER_CONDITION_STATUSES, POPUPSESSIONSTATUS,
    PopupStyle,
    SessionEndReason,
    SessionStartReason,
    type AutoTrackOptions,
    type DeepdotsRoute,
} from '../types';
// renderPopup se carga de forma PEREZOSA (dynamic import) para no arrastrar
// `@magicfeedback/native` (browser) ni el CSS al importar el SDK en entornos sin DOM (React Native).
import { setupTrigger, type TriggerDisposer } from '../triggers';
import { resolveEnvironment } from '../config/env';
import { PopupRenderer, createDefaultRenderer } from '../platform/renderer';
import { TrackingManager, createDefaultStorage, type KeyValueStorage } from '../tracking/tracking-manager';
import { AnalyticsManager, createDryRunSink, type AnalyticsEnvelope } from '../analytics/analytics-manager';
import { createFeedbackSink } from '../analytics/feedback-payload';
import {
    clearSuspendedSession,
    getSessionStorage,
    takeSuspendedSession,
    writeSuspendedSession,
} from '../analytics/suspended-session';
import { NavigationObserver, screenPath } from '../tracking/navigation-observer';
import { collectDeviceInfo, isAutomatedBrowser } from '../analytics/device-info';
import { readCachedGeo, writeCachedGeo, fetchGeo } from '../analytics/geo-info';
import { resolveLanguage } from '../analytics/language';
import { EngagementTracker } from '../analytics/engagement-tracker';
import { ContactManager, type ContactAttributes } from '../contact/contact-manager';
import { CrashReporter, crashRecordToParams, type ReportErrorOptions, type ReactNativeErrorUtils } from '../analytics/crash-reporter';
import { clearPopupState, readPopupState, writePopupState } from './popup-state-store';
import { setLogger } from '../util/logger';
import { getReactNativePlatform, resolveBackgroundTask, type ReactNativePlatform } from '../platform/react-native-platform';
import { buildMessageParams, MessageGuard, type MessageStage, type TrackMessageOptions } from '../analytics/messaging';

const EXIT_QUEUE_STORAGE_KEY = '__deepdots_exit_popup_queue__';
/**
 * DD-828: el interruptor "Collect analytics" de la app llega en esta cabecera del
 * `GET /sdk/{apiKey}/popups` (`true` | `false`; sin cabecera = API anterior = on).
 */
export const COLLECT_ANALYTICS_HEADER = 'X-Deepdots-Collect-Analytics';
/** DD-828: último valor `false` visto, para no enviar nada en el arranque siguiente. */
const COLLECT_ANALYTICS_STORAGE_KEY = 'deepdots_collect_analytics_off';
const DAY_IN_MS = 24 * 60 * 60 * 1000;
const ANALYTICS_MAX_BATCH_SIZE = 20;
const ANALYTICS_FLUSH_INTERVAL_MS = 30_000;
/**
 * Latido: con la pestaña visible (o la app en foreground), el flush periódico manda el
 * engagement acumulado al menos cada ANALYTICS_HEARTBEAT_MS. Sin él, alguien leyendo una
 * sola página no enviaba nada — el page_view sale al SALIR de la pantalla y el engagement
 * al ocultar/cerrar — y el backend daba la sesión por abandonada con solo su session_start.
 */
const ANALYTICS_HEARTBEAT_MS = 5 * 60_000;
/** Una pestaña que vuelve a verse tras este tiempo oculta empieza sesión nueva (timeout de sesión, como GA). */
const ANALYTICS_SESSION_TIMEOUT_MS = 30 * 60_000;
/**
 * Inactividad tras la que el backend cierra una sesión por su cuenta (Run_Jobs
 * `incomplete-surveys`, `IDLE_MINUTES`, 60 min; el barrido corre cada 20). Mantener en sincronía.
 */
const ANALYTICS_SERVER_IDLE_MS = 60 * 60_000;
/**
 * Pasado este tiempo oculta, la sesión se da por cerrada en el backend: reenviarle el cierre
 * la volvería a montar entera en un segundo feedback, así que se descarta sin enviar nada.
 * Margen de 10 min bajo la ventana del backend: el último lote enviado puede ser algo
 * anterior al momento en que se ocultó la pestaña.
 */
const ANALYTICS_SESSION_DISCARD_MS = ANALYTICS_SERVER_IDLE_MS - 10 * 60_000;
/**
 * Una página que vuelve a cargar en la misma pestaña (recarga, navegación con carga completa,
 * bfcache) dentro de este tiempo tras su `pagehide` SIGUE en la sesión suspendida, en vez de
 * abrir otra. Muy por debajo del margen con el que el backend cierra una sesión suspendida
 * (Run_Jobs `incomplete-surveys`, `SUSPEND_GRACE_MINUTES`, 3 min): reanudar una sesión que
 * el backend ya montó la partiría en dos feedbacks. Mantener en sincronía.
 */
const ANALYTICS_RESUME_WINDOW_MS = 60_000;
/**
 * React Native: una app que vuelve de background dentro de este tiempo SIGUE en la misma
 * sesión, en vez de abrir otra. Salir a firmar en otra app y volver, o mirar una notificación,
 * es la misma visita: en una app en producción (nov-2026) un tercio de las sesiones eran una
 * vuelta en menos de 2 min. Por debajo del margen con el que el backend cierra una sesión
 * suspendida (Run_Jobs `incomplete-surveys`, `SUSPEND_GRACE_MINUTES`, 8 min desde el
 * 11-nov-2026): reanudar una sesión que el backend ya cerró la partiría en dos feedbacks.
 * Mantener en sincronía.
 */
const ANALYTICS_BACKGROUND_RESUME_WINDOW_MS = 5 * 60_000;
/** Namespace reservado para los eventos que emite el propio SDK (page_view, message, mini_service…). */
const RESERVED_EVENT_PREFIX = 'deepdots_';
/** Prefijo que se antepone a los eventos custom del host para poder identificarlos frente a los reservados. */
const CUSTOM_EVENT_PREFIX = 'deepdots_event_';
/** Techo del buffer de disparos recibidos mientras se cargan las definiciones (descarta los más viejos). */
export const MAX_PENDING_TRIGGERS = 20;
/**
 * DD-561: how long the popups GET waits for the contact POST sent by `init({ contactAttributes })`.
 * The server applies the exclusions by email, domain and attribute (DD-333) from the contact, so
 * on a user's first page the GET has to go after the POST. Never longer than this: a slow or
 * failed POST must not block the popups.
 */
export const CONTACT_SYNC_TIMEOUT_MS = 1500;

/** Disparo del host recibido antes de que lleguen las definiciones de popups. */
type PendingTrigger =
    | { kind: 'event'; name: string }
    | { kind: 'survey'; surveyId: string; popupId?: string; delaySeconds?: number }
    | { kind: 'scroll'; percentage: number }
    | { kind: 'click'; targetId: string };

/** Señales en las que una llamada manual del host apaga la detección automática (regla 2). */
type ManualSignal = 'screens' | 'scroll' | 'clicks';

/** Lo que el SDK necesita de un `NavigationContainerRef` de React Navigation (v5+). */
export interface NavigationRefLike {
    getCurrentRoute(): { name: string; params?: object } | undefined | null;
    addListener?(type: string, callback: () => void): (() => void) | void;
    isReady?(): boolean;
}


/**
 * Popup cuyo trigger ya saltó y espera su "Delay (seconds)" del Admin. Vive solo en memoria
 * (a diferencia de la cola de exit, no sobrevive a una recarga). Lo cancela cambiar de
 * pantalla/ruta o que la app pase a background; al vencer se vuelve a evaluar.
 */
interface DelayedPopup {
    popupId: string;
    timer: ReturnType<typeof setTimeout>;
    /** Cuándo saltó el trigger: si el popup se mostró después por otra vía, se descarta. */
    firedAt: number;
    /** Ruta (web) y pantalla (`setScreen`, React Native) en las que saltó. */
    href: string;
    screen: string | null;
}

/** "Delay (seconds)" del Admin → ms. Negativo, NaN o ausente = 0 (al momento). */
export function triggerDelayMs(delaySeconds: unknown): number {
    const n = typeof delaySeconds === 'number' ? delaySeconds : Number(delaySeconds);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : 0;
}

interface DeferredExitPopup {
    id: string;
    surveyId: string;
    dueAt: number;
    sourceUrl: string;
}

interface LegacyPopupTriggerCondition {
    answered?: boolean;
    cooldownDays?: number;
}

interface PopupProgressState {
    status: PopupTriggerConditionStatus;
    timestamp: number;
}

type NormalizedPopupDefinition = PopupDefinition & {
    legacyConditions?: LegacyPopupTriggerCondition[];
};

/**
 * Main class for managing survey popups
 */
export class DeepdotsPopups {
    private config: DeepdotsConfig | null = null;
    private listeners: Map<DeepdotsEventType, Set<EventListener>> = new Map();
    private triggers: TriggerConfig[] = [];
    private initialized = false;
    private renderer: PopupRenderer = createDefaultRenderer();
    /** Logger para el output de debug. Default `console`; el host puede inyectar el suyo en init(). */
    private logger: DeepdotsLogger = console;
    private popupDefinitions: NormalizedPopupDefinition[] = [];
    private popupsLoaded = false;
    /**
     * `true` mientras el `GET /sdk/{apiKey}/popups` de `init()` está en vuelo. En esa ventana los
     * disparos del host (`triggerEvent`, `triggerSurvey`) no tienen contra qué evaluarse, así que
     * se guardan en `pendingTriggers` y se reproducen al cargar. Click, scroll, time y exit no
     * hacen falta: son listeners que `autoLaunch` instala ya con las definiciones cargadas.
     */
    private awaitingPopups = false;
    private pendingTriggers: PendingTrigger[] = [];
    private pendingAutoLaunch = false;
    /** El auto-launch ya montó sus listeners (no se pueden desmontar). */
    private triggersStarted = false;
    /** What undoes each trigger startTriggers() set up (see stopTriggers). */
    private triggerDisposers: TriggerDisposer[] = [];
    /** Generación de la carga de popups en vuelo: una respuesta de otra se descarta (DD-714). */
    private popupsGeneration = 0;

    // Estado que alimenta las reglas de redisplay. Copia de trabajo en memoria; la fuente
    // duradera es el storage (`popup-state-store`), rehidratada en `init()` — sin eso, una
    // recarga reiniciaba el cooldown y el popup volvía a salir. `answeredSurveys` se deriva
    // de las entradas COMPLETED de `surveyProgress` (los dos los escribe `markSurveyAnswered`).
    private answeredSurveys: Set<string> = new Set();
    private surveyProgress: Map<string, PopupProgressState> = new Map();
    private lastShown: Map<string, number> = new Map(); // popupId -> timestamp mostrado
    private surveyToPopupId: Map<string, string> = new Map(); // surveyId -> popupId
    private deferredExitTimers: Array<ReturnType<typeof setTimeout>> = [];
    /** Cola de exit diferidos cuando no hay `sessionStorage` (React Native). */
    private memoryExitQueue: DeferredExitPopup[] = [];
    /** `init({ autoTrack })`: qué detecta el SDK solo. Todo activo por defecto. */
    private autoTrack: AutoTrackOptions = {};
    /** `init({ screenName })`: renombra las rutas que detecta el helper de navegación. */
    private screenNameFn: DeepdotsInitParams['screenName'] = undefined;
    /** `platform` resuelto en init(). */
    private platformName: DeepdotsInitParams['platform'] = undefined;
    /** Señales que el host ya informa a mano: su detección automática queda apagada. */
    private manualSignals = new Set<ManualSignal>();
    /**
     * Ruta de la pantalla actual (`setScreen` o el helper de navegación), en la misma forma que
     * el `path` del `page_view`. En React Native es la ruta con la que se evalúan
     * `segments.path`, `excludedPaths` y el trigger `exit` (no hay `window.location`).
     */
    private screenPath: string | null = null;
    /** Pantalla recibida antes de `init()` (el helper de navegación puede engancharse antes). */
    private pendingScreen: { name: string } | { route: DeepdotsRoute } | null = null;
    /** Popups de scroll ya disparados en la pantalla actual (uno por pantalla). */
    private scrollFired = new Set<string>();
    /** Popups esperando su `delaySeconds` (uno por popup). */
    private delayedPopups = new Map<string, DelayedPopup>();
    /** Última pantalla de `setScreen` (React Native). */
    private currentScreen: string | null = null;

    private baseUrl: string = '';
    private env: 'production' | 'development' = 'production';
    /** Si el SDK pinta el "modal" del popup (RN). Default true; false = el host lo envuelve. */
    private renderChrome = true;
    /** Barra de progreso. undefined = la decide la plataforma (style.showProgressBar). */
    private showProgressBar: boolean | undefined = undefined;
    /** CSS del host inyectado al final de los estilos del popup. */
    private surveyCss: string | undefined = undefined;
    private cspNonce: string | undefined = undefined;
    /** Claro/oscuro de la app (DD-241). undefined = mandan los colores del Style. */
    private appearance: Appearance | undefined = undefined;

    /** Identidad + sesión (Fase 1 tracking). Null hasta init(). */
    private tracking: TrackingManager | null = null;
    /** Capa de analytics (canal separado del feedback). Null hasta init(). */
    private analytics: AnalyticsManager | null = null;
    /** feedbackSessionId cacheado del canal de analytics (devuelto por POST /sdk/feedback). */
    private analyticsFeedbackSessionId: string | undefined = undefined;
    /** `init({ onFeedbackSession })`: avisa al host al abrir y cerrar cada registro. */
    private onFeedbackSession: DeepdotsInitParams['onFeedbackSession'] = undefined;
    /** Timer del flush periódico de analytics (cada ANALYTICS_FLUSH_INTERVAL_MS). */
    private analyticsFlushTimer: ReturnType<typeof setInterval> | undefined = undefined;
    /** Crash & error reporting (#14–17). Null hasta init(). */
    private crashReporter: CrashReporter | null = null;
    /** ErrorUtils de RN recibido del host (o del Provider); se engancha en cuanto haya consentimiento. */
    private rnErrorUtils: ReactNativeErrorUtils | null = null;
    /** Protecciones del funnel de Messaging (#18–22). Vigencia de sesión: se reinicia en init(). */
    private messageGuard = new MessageGuard();
    /** Observador de navegación (Fase 2): emite page_view por el canal de analytics. */
    private navObserver: NavigationObserver | null = null;
    /** Tiempo activo (engagement time, #8). */
    private engagement: EngagementTracker | null = null;
    /** Atributos internos del usuario identificado → POST /sdk/popups/contact. Null si no hay userId. */
    private contact: ContactManager | null = null;
    /** DD-561: contact POST of `init()`, awaited (with a cap) by the popups GET. Null if none. */
    private contactSync: Promise<unknown> | null = null;
    /** Storage resuelto en init() (inyectado por el host o localStorage). Reusado al cambiar de usuario. */
    private storage: KeyValueStorage | null = null;
    /** Marca si ya se inició la navegación manual (setScreen) — para RN sin History API. */
    private navStarted = false;
    /**
     * `true` entre `session_start` y `session_end`. Hace idempotente tanto la apertura como
     * el cierre (p. ej. `visibilitychange` + `pagehide` seguidos) y permite abrir una sesión
     * nueva al volver a foreground o al conceder el consentimiento más tarde.
     */
    private sessionOpen = false;
    /** Último `user_engagement` emitido (ms epoch): marca el latido. */
    private lastEngagementAt = 0;
    /** Cuándo se ocultó la pestaña por última vez (ms epoch); null si está visible. */
    private hiddenAt: number | null = null;
    /** `init({ autoTrack: { errors } })`: captura automática de errores. Activa por defecto. */
    private autoTrackErrors = true;
    /** Suscripción automática a AppState (React Native, `autoTrack.lifecycle`). */
    private appStateSubscription: { remove: () => void } | void = undefined;
    /**
     * Sesión suspendida por un `pagehide` (ms epoch y `deepdots_user_id`); null si no hay.
     * `openSession` la reanuda si sigue a tiempo (ver ANALYTICS_RESUME_WINDOW_MS).
     */
    private suspended: { at: number; userId: string | null; windowMs: number } | null = null;
    /** Integración de analytics del init: la sesión suspendida solo la hereda la misma. */
    private analyticsIntegration: string | undefined = undefined;
    /**
     * Idioma resuelto en init() (explícito > navigator.language > Intl). Única fuente de
     * verdad para el context de analytics Y para la segmentación por idioma de los popups.
     */
    private language: string | undefined = undefined;
    /** DD-574: init() en un crawler o navegador automatizado: el SDK no llama a la API. */
    private automatedBrowser = false;
    /** `geolocation` del init: si es false no se usa ni la caché ni el lookup. */
    private geoEnabled = true;
    /** Solo se consulta a terceros si el país/ciudad se va a enviar (analytics configurado). */
    private geoWanted = false;
    /**
     * DD-828: interruptor "Collect analytics" de la app.
     *  - `on`: se envía como siempre (también sin apiKey o con una API sin la cabecera).
     *  - `unknown`: el GET de popups aún no respondió; se registra y se envía con normalidad
     *    (el primer flush periódico llega después del GET).
     *  - `cached-off`: la última vez estaba apagado; se registra pero no se envía nada hasta
     *    que el GET confirme. Si dice `true`, sale lo acumulado; si `false`, se tira.
     *  - `off`: confirmado apagado: no se registra ni se envía nada (popups, respuestas y
     *    contacts siguen igual). Los eventos del host son no-op.
     */
    private collectAnalytics: 'unknown' | 'on' | 'cached-off' | 'off' = 'unknown';
    /** Evita más de un lookup por instancia (el consentimiento puede ir y venir). */
    private geoLookupStarted = false;

    /** Initialize the SDK with configuration */
    init(config: DeepdotsInitParams): void {
        this.logger = config.logger ?? console;
        setLogger(this.logger); // los módulos sin `this` (renderPopup, renderers) enrutan por aquí
        if (this.initialized) {
            // Un init() con OTRO userId es un CAMBIO DE USUARIO (login/logout del host): cierra
            // la sesión anterior y cambia la identidad en caliente. Reinicializar de verdad
            // duplicaría listeners, timers y la carga de popups.
            const nextUserId = config.userId || undefined;
            if (nextUserId !== this.config?.userId) {
                this.setUserId(nextUserId);
                return;
            }
            this.log('SDK already initialized');
            return;
        }

        // DD-592: `key` (la clave de la app) rellena apiKey y analytics si el host no los pasa.
        config = resolveAppKey(config);

        // React Native (la entrada `index.native` registró la plataforma): sin `platform`
        // explícito, el de `Platform.OS`. Antes un host RN que no lo pasaba salía como 'web'.
        const rn = getReactNativePlatform();
        if (!config.platform && (rn?.os === 'ios' || rn?.os === 'android')) {
            config = { ...config, platform: rn.os };
        }

        // DD-574: en un crawler o un navegador automatizado (`navigator.webdriver`) el SDK no
        // llama a la API: ni GET de popups, ni POST de contact, ni analytics. Así un bot no se
        // convierte en contact ni gasta el cupo diario de un popup. El resto del SDK funciona
        // igual (sin popups), para no romper la web del host. `allowAutomatedBrowsers` para e2e.
        // En hosts de desarrollo o test (isDevOrTestHost) no se bloquea: ahí un navegador
        // automatizado es un e2e (el nuestro, o el de Holte en *.holte.test), como en la API.
        this.automatedBrowser =
            !config.allowAutomatedBrowsers &&
            (config.platform ?? 'web') === 'web' &&
            !isDevOrTestHost(currentHostname()) &&
            isAutomatedBrowser();
        if (this.automatedBrowser) {
            this.log('automated browser (bot or webdriver): no API calls');
            config = {
                ...config,
                apiKey: undefined,
                analytics: undefined,
                contactAttributes: undefined,
                geolocation: false,
            };
        }
        this.autoTrack = config.autoTrack ?? {};
        this.screenNameFn = config.screenName;
        this.platformName = config.platform;

        const env = resolveEnvironment(config.nodeEnv);

        this.baseUrl = env.apiBaseUrl;
        this.env = config.nodeEnv || 'production';
        this.renderChrome = config.renderChrome ?? true;
        this.showProgressBar = config.showProgressBar;
        this.surveyCss = config.surveyCss;
        this.cspNonce = config.cspNonce;
        this.appearance = normalizeAppearance(config.appearance);
        this.onFeedbackSession = config.onFeedbackSession;
        this.autoTrackErrors = config.autoTrack?.errors !== false;

        this.config = {
            apiKey: config.apiKey || undefined,
            debug: config.debug || false,
            userId: config.userId || undefined,
        } as DeepdotsConfig;

        // user_id lo gestiona el SDK (persistente); el session_id lo provee el backend
        // (respuesta de POST /sdk/popups) y se cachea — el SDK no genera ni expira sesiones.
        const storage = config.storage ?? createDefaultStorage();
        this.storage = storage;
        this.collectAnalytics = !config.apiKey
            ? 'on'
            : readCollectAnalyticsOff(storage, config.apiKey)
              ? 'cached-off'
              : 'unknown';
        this.loadPopupState(storage);
        this.tracking = new TrackingManager({
            storage,
            clientUserId: this.config.userId,
            enabled: config.trackingEnabled ?? true,
        });

        // Contact: info interna del usuario que solo conoce el host (segmentación/targeting).
        // Solo trackeamos usuarios IDENTIFICADOS → se crea únicamente si hay userId del init.
        if (this.config.userId) {
            const userId = this.config.userId;
            const publicKey = this.config.apiKey ?? '';
            this.contact = new ContactManager({
                storage,
                publicKey,
                userId,
                post: (body) => this.postContact(body),
            });
            // Atributos de contact pasados en init (solo se envían si cambiaron). El GET de popups
            // espera a este envío (DD-561, máx. CONTACT_SYNC_TIMEOUT_MS) para que las exclusiones
            // por email, dominio o atributo apliquen ya en la primera página.
            if (config.contactAttributes) {
                this.contactSync = this.setContactAttributes(config.contactAttributes);
            }
        }
        this.log('tracking · user_id:', this.tracking.getUserId(), '· new_user:', this.tracking.isNewUser(), '· enabled:', this.tracking.isTrackingEnabled());

        // Recarga en la misma pestaña: la sesión que suspendió el `pagehide` sigue abierta en el
        // backend. Se recoge aquí para que el sink siga en ese registro desde el primer lote.
        // En localhost el canal de analytics queda en dry-run salvo `trackLocalhost` (DD-540).
        const localDev = (config.platform ?? 'web') === 'web' && !config.trackLocalhost && isLocalDevHost(currentHostname());
        const analyticsKeys = localDev ? undefined : config.analytics;
        if (localDev && config.analytics) {
            this.log('analytics · localhost: no se envía (trackLocalhost: true para enviar)');
        }
        this.analyticsIntegration = analyticsKeys?.integration;
        // DD-1273: con el tracking apagado no se reanuda nada y se borra el registro de una carga anterior.
        if (!this.tracking.isTrackingEnabled()) {
            const ss = getSessionStorage();
            if (ss) clearSuspendedSession(ss);
        }
        const resumable = this.readResumableSession();
        if (resumable) {
            this.analyticsFeedbackSessionId = resumable.sessionId;
            this.suspended = { at: resumable.at, userId: resumable.userId, windowMs: ANALYTICS_RESUME_WINDOW_MS };
        }

        // Analytics: se envía como Feedback a la integración (`POST /sdk/feedback`) si se
        // pasan claves en init.analytics; si no, queda en dry-run: no envía nada y el payload
        // solo se pinta con `debug`, para no ensuciar la consola de la web del host en producción.
        const analyticsSink = analyticsKeys
            ? createFeedbackSink({
                  baseUrl: this.baseUrl,
                  keys: analyticsKeys,
                  log: (...a) => this.log(...a),
                  initialSessionId: resumable?.sessionId,
                  // En móvil (RN) la app puede morir con el lote de cierre sin entregar: se
                  // persiste y se reenvía en el arranque siguiente. En web el cierre sale con
                  // `keepalive` y varias pestañas compartirían el mismo storage.
                  storage: (config.platform ?? 'web') !== 'web' ? storage : undefined,
                  // iOS suspende la app con el POST de cierre en vuelo: el host puede darle
                  // tiempo de background (DD-55). El reenvío del arranque siguiente sigue igual.
                  // La del host o, en iOS, la del módulo nativo del paquete (autolinking).
                  backgroundTask: resolveBackgroundTask(config.backgroundTask, rn),
                  onSessionId: (id) => {
                      this.analyticsFeedbackSessionId = id;
                      this.notifyFeedbackSession(id, 'open');
                  },
                  onSessionClosed: (id) => this.notifyFeedbackSession(id, 'closed'),
                  onSessionReset: () => { this.analyticsFeedbackSessionId = undefined; },
              })
            : createDryRunSink((...a) => { if (this.config?.debug) this.logger.log(...a); });
        const device = config.device ?? collectDeviceInfo(config.appVersion);
        this.language = resolveLanguage({
            explicit: config.language,
            navigator: typeof navigator !== 'undefined' ? navigator : undefined,
            intl: typeof Intl !== 'undefined' ? Intl : undefined,
        });
        this.messageGuard.reset();
        this.analytics = new AnalyticsManager({
            sink: analyticsSink,
            publicKey: config.analytics?.publicKey ?? this.config.apiKey,
            language: this.language,
            platform: config.platform ?? 'web',
            device,
            maxBatchSize: ANALYTICS_MAX_BATCH_SIZE,
            onFlushNeeded: () => this.flushAnalytics(),
        });
        // Crash & error reporting (#14–17): captura errores no manejados (a disco, replay
        // en el siguiente arranque) y expone reportError() para el host (emite ya).
        this.crashReporter = new CrashReporter({
            storage,
            emit: (params) => this.track('deepdots_app_crash', params),
            device: () => ({ appVersion: device.app_version, osVersion: device.os_version, deviceModel: device.device_model }),
            sessionId: () => this.tracking?.getSessionId() ?? null,
            now: () => Date.now(),
            enabled: () => this.tracking?.isTrackingEnabled() ?? false,
        });
        this.installCrashHandlers();
        // Geolocalización por IP: ver `resolveGeo()` para cuándo se consulta a terceros.
        this.geoEnabled = config.geolocation ?? true;
        this.geoWanted = this.geoEnabled && !!analyticsKeys;
        this.resolveGeo();
        // Fase 2: navegación → eventos page_view por el canal de analytics.
        // The page_view is written when the screen is left, but belongs to the mini-service
        // active when it was entered: the host may enter or leave one just before `setScreen`
        // (Expo Router runs the screen's effects first), DD-674.
        this.navObserver = new NavigationObserver({
            miniService: () => this.analytics?.getMiniService() ?? null,
        });
        this.navObserver.onVisit((v) => {
            if (!this.tracking?.isTrackingEnabled()) return;
            if (this.collectAnalytics === 'off') return;
            const params = { screen: v.screen, path: v.path, duration_seconds: v.durationSeconds };
            this.analytics?.track('deepdots_page_view', params, { miniService: v.miniService ?? null });
            this.log('analytics · track:', 'deepdots_page_view', params);
        });
        this.navObserver.install();
        // Engagement time (#8): cuenta tiempo activo en primer plano.
        // No arranca aquí: lo hace `openSession`, y solo con la pestaña visible.
        this.engagement = new EngagementTracker();
        this.setupAnalyticsFlush();
        // Marca de inicio de sesión (base para Crash-Free Users #14), o reanudación de la que
        // suspendió la carga anterior de esta pestaña.
        this.openSession('cold_start');
        if (resumable && this.analyticsFeedbackSessionId === resumable.sessionId) {
            this.notifyFeedbackSession(resumable.sessionId, 'open');
        }
        // Drena SIEMPRE la cola (descarta los pendientes si tracking está off, spec §7);
        // solo reenvía como evento cuando el tracking está activo.
        const pendingCrashes = this.crashReporter.drainPendingCrashes();
        if (this.tracking?.isTrackingEnabled()) {
            for (const rec of pendingCrashes) {
                this.track('deepdots_app_crash', crashRecordToParams(rec));
            }
        }

        this.initialized = true;
        this.applyPendingScreen();
        this.installAutoLifecycle(rn, config);
        this.log('SDK initialized', this.config);
        // El contenedor del popup (`#deepdots-popup-container`) lo crea el renderer, no el core.
        if (this.renderer.init) this.renderer.init();

        // Los popups SIEMPRE se reciben de la API (no se definen en init). Sin apiKey no hay
        // GET que esperar, así que tampoco se guardan disparos.
        this.loadPopups();
    }

    /**
     * Baja las definiciones (`GET /sdk/{apiKey}/popups` con el userId de AHORA) y las carga. Lo
     * llaman `init()` y `setUserId()` (DD-714): el GET es el que crea en el backend las sesiones
     * del contact, y sin ellas el SHOWED / PARTIAL / COMPLETED del usuario recién identificado
     * daba 406 "Popup session not found" y no se guardaba ninguna impresión. Mientras está en
     * vuelo los disparos se guardan; la respuesta de una carga anterior se descarta.
     */
    private loadPopups(): void {
        // Sin apiKey no hay GET que esperar, así que tampoco se guardan disparos.
        this.awaitingPopups = Boolean(this.config?.apiKey && this.baseUrl);
        const generation = ++this.popupsGeneration;
        this.fetchPopupsFromServer().then((defs) => {
            if (generation !== this.popupsGeneration) {
                this.debug('Stale popups response ignored');
                return;
            }
            if (!defs) {
                this.dropPendingTriggers();
                // Recarga fallida tras setUserId: se quedan las definiciones que ya había.
                if (this.popupsLoaded) return;
            }
            this.popupDefinitions = this.validatePopupDefinitions(defs ?? []);
            this.popupsLoaded = true;
            this.log('Popups loaded from API', this.popupDefinitions);
            // Con al menos un popup que pueda abrirse, el renderer se trae ya lo que costará la
            // apertura (en navegador, el chunk de renderPopup). Un host sin popups no descarga
            // nada.
            if (this.popupDefinitions.length) this.renderer.preload?.();
            // Los listeners de time/scroll/exit/click no se pueden quitar: tras un setUserId con
            // el auto-launch ya en marcha no se vuelven a montar (se duplicarían). Los que
            // apuntan a un popup que ya no está en la lista no muestran nada.
            if (!this.triggersStarted) this.configureTriggersFromDefinitions();
            this.processDeferredExitQueue();
            if (this.pendingAutoLaunch) {
                this.pendingAutoLaunch = false;
                this.startTriggers();
            }
            this.replayPendingTriggers();
        });
    }

    /** User id actual (generado por el SDK o provisto por el cliente). Null si tracking off. */
    getUserId(): string | null {
        return this.tracking?.getUserId() ?? null;
    }

    /** Session id de navegación actual. Null si tracking off. */
    getSessionId(): string | null {
        return this.tracking?.getSessionId() ?? null;
    }

    /**
     * Id del registro de analytics abierto: el `sessionId` que devolvió `POST /sdk/feedback`,
     * que la API guarda como `sdkSessionId` en el Feedback en que se convierte la sesión. No es
     * `getSessionId()`. Null hasta que el backend acepta el primer lote y de nuevo al cerrar la
     * sesión: para saber también qué registro se cerró, usa `init({ onFeedbackSession })`.
     */
    getFeedbackSessionId(): string | null {
        return this.analyticsFeedbackSessionId ?? null;
    }

    /** Avisa al host del registro abierto o cerrado; un fallo del host no corta el envío. */
    private notifyFeedbackSession(sessionId: string, status: FeedbackSession['status']): void {
        try {
            this.onFeedbackSession?.({ sessionId, status });
        } catch (error) {
            this.log('analytics · onFeedbackSession threw:', error);
        }
    }

    /** Activa/desactiva el tracking (identidad + sesión + analytics). Kill-switch del contrato §7bis. */
    setTrackingEnabled(enabled: boolean): void {
        // Al revocar el consentimiento se cierra la sesión ANTES de apagar el canal: si no, lo
        // acumulado se quedaría sin enviar y el registro abierto sin cerrar.
        if (!enabled) this.closeSession('tracking_disabled');
        this.tracking?.setTrackingEnabled(enabled);
        if (!enabled) {
            // DD-1273: el registro de sesión suspendida lleva el userId; no debe sobrevivir al apagado.
            this.suspended = null;
            const storage = getSessionStorage();
            if (storage) clearSuspendedSession(storage);
        }
        // Consentimiento concedido (ahora o más tarde que el init): abre sesión.
        if (enabled) this.openSession('tracking_enabled');
        // Si el consentimiento llega después del init, los handlers de crash aún no están puestos.
        if (enabled) this.installCrashHandlers();
        // El lookup de geo se aplaza hasta que haya consentimiento.
        if (enabled) this.resolveGeo();
        this.log('tracking · setTrackingEnabled:', enabled, '· session_id:', this.tracking?.getSessionId() ?? null);
    }

    // ───────── Analytics (canal separado del feedback, vinculado por user_id) ─────────

    /** Registra un evento de analítica (modelo GA: nombre + params). No-op si tracking off. */
    track(name: string, params?: Record<string, unknown>): void {
        if (!this.tracking?.isTrackingEnabled()) return;
        if (this.collectAnalytics === 'off') return;
        // Los eventos del SDK ya van en el namespace `deepdots_`; los custom del host se
        // prefijan con `deepdots_event_` para poder distinguirlos en analítica.
        const eventName = name.startsWith(RESERVED_EVENT_PREFIX) ? name : `${CUSTOM_EVENT_PREFIX}${name}`;
        this.analytics?.track(eventName, params);
        this.log('analytics · track:', eventName, params ?? {});
    }

    /** User attributes para breakdowns (registration_status, pass_type, sector, pass_status…). */
    setUserAttributes(attributes: Record<string, string | number | boolean>): void {
        if (!this.tracking?.isTrackingEnabled()) return;
        if (this.collectAnalytics === 'off') return;
        this.analytics?.setUserAttributes(attributes);
    }

    /**
     * Registra/actualiza una métrica (valor medible) → `feedback.metrics` del body.
     * Persistente y sobrescribe por key. No-op si tracking off.
     */
    setMetric(key: string, value: string | number | boolean): void {
        if (!this.tracking?.isTrackingEnabled()) return;
        if (this.collectAnalytics === 'off') return;
        this.analytics?.setMetric(key, value);
        this.log('analytics · setMetric:', key, value);
    }

    /** Reporta un error del host (manejado o no) → evento `deepdots_app_crash`. No-op si tracking off. */
    reportError(error: unknown, options?: ReportErrorOptions): void {
        if (!this.tracking?.isTrackingEnabled()) return;
        this.crashReporter?.reportError(error, options);
    }

    /**
     * Engancha `global.ErrorUtils` de RN para capturar errores JS no manejados. Con tracking off
     * se recuerda y se engancha cuando se conceda el consentimiento (`setTrackingEnabled(true)`).
     */
    installReactNativeCrashHandler(errorUtils: ReactNativeErrorUtils): void {
        this.rnErrorUtils = errorUtils;
        this.installCrashHandlers();
    }

    /**
     * Pone los handlers de errores no capturados: `window` en web y `ErrorUtils` en RN (el que
     * pasó el host o, si no pasó ninguno, `globalThis.ErrorUtils`, para que un `init()` sin
     * `setupReactNative` también capture). Solo con consentimiento; idempotente, así que se
     * llama en `init()` y cada vez que se activa el tracking.
     */
    private installCrashHandlers(): void {
        if (!this.crashReporter || !this.tracking?.isTrackingEnabled()) return;
        // `autoTrack.errors: false` apaga lo automático; el ErrorUtils que pase el host a mano
        // (`installReactNativeCrashHandler`) se engancha igual.
        const auto = this.autoTrackErrors;
        if (auto) this.crashReporter.install();
        const errorUtils = this.rnErrorUtils
            ?? (auto ? (globalThis as { ErrorUtils?: ReactNativeErrorUtils }).ErrorUtils : undefined);
        if (errorUtils && typeof errorUtils.setGlobalHandler === 'function') {
            this.crashReporter.installReactNative(errorUtils);
        }
        // Promesas rechazadas sin `catch` (Hermes): encadena a Sentry/Crashlytics.
        const rejections = auto ? getReactNativePlatform()?.promiseRejections : null;
        if (rejections) this.crashReporter.installPromiseRejections(rejections);
    }

    /**
     * Info interna del usuario que solo conoce el host (idioma, edad, plan…), persistida en el
     * Contact del backend para segmentación/targeting de popups. Identificada por el `userId` del
     * init. Solo envía si los atributos cambiaron (diff en storage). No-op si tracking off o sin userId.
     * @returns `true` si se envió al backend, `false` si no hubo cambios o está deshabilitado.
     */
    async setContactAttributes(attributes: ContactAttributes): Promise<boolean> {
        if (!this.tracking?.isTrackingEnabled()) return false;
        if (!this.contact) return false;
        return this.contact.setAttributes(attributes);
    }

    /** Marca el inicio de un mini-service; etiqueta los eventos siguientes. No-op si tracking off. */
    enterMiniService(name: string, entryPointType?: string): void {
        if (!this.tracking?.isTrackingEnabled()) return;
        this.analytics?.enterMiniService(name, entryPointType);
        this.log('analytics · enterMiniService:', name, entryPointType ?? '');
    }

    /** Cierra el mini-service `name` (emite `mini_service_exit` con duración, #27). No-op si tracking off o si ese no está activo. */
    exitMiniService(name: string): void {
        if (!this.tracking?.isTrackingEnabled()) return;
        this.analytics?.exitMiniService(name);
        this.log('analytics · exitMiniService:', name);
    }

    /** Findability (#31/#35): registra una búsqueda. `has_results` se deriva de `resultsCount`. */
    trackSearch(query: string, resultsCount: number, params?: Record<string, unknown>): void {
        this.track('deepdots_search', { query, results_count: resultsCount, has_results: resultsCount > 0, ...(params ?? {}) });
    }

    /** Findability friction (#34/#35): señal de fricción con su `friction_topic`. */
    trackFindabilityFriction(frictionTopic: string, params?: Record<string, unknown>): void {
        this.track('deepdots_findability_friction', { friction_topic: frictionTopic, ...(params ?? {}) });
    }

    /** Funnel: un paso del embudo, correlacionado por `taskId`. El backend reconstruye conversión/drop-off/tiempo. */
    trackFunnelStep(funnel: string, step: string, taskId: string, params?: Record<string, unknown>): void {
        this.track('deepdots_funnel_step', { funnel, step, task_id: taskId, ...(params ?? {}) });
    }

    /**
     * Product Effectiveness: una interacción significativa del usuario (`interaction_type` es la
     * dimensión de agrupación, p. ej. `get_help`, `homepage`, `contact_support`).
     *
     * Existe como evento RESERVADO para que la convención no la invente cada host: un `track()`
     * custom acaba como `deepdots_event_…` y no lo cuenta la analítica de effectiveness.
     * Un `interactionType` vacío se descarta con warning (no aporta dato agrupable).
     */
    trackMeaningfulInteraction(interactionType: string, params?: Record<string, unknown>): void {
        const type = typeof interactionType === 'string' ? interactionType.trim() : '';
        if (!type) {
            // Siempre visible (como en `trackMessage`): es un error de integración del host.
            console.warn('[DeepdotsPopups] trackMeaningfulInteraction discarded: empty interaction_type');
            return;
        }
        this.track('deepdots_meaningful_interaction', { interaction_type: type, ...(params ?? {}) });
    }

    /**
     * Messaging (#18–22): registra una etapa del funnel de una notificación (push/in-app).
     * No-op si tracking off. El evento se descarta (con warning) si el `channel` no es válido,
     * si ese `(message_id, stage)` ya se emitió en la sesión, o si el `message_id` ya se reportó
     * en otro canal — ver `MessageGuard`.
     */
    trackMessage(stage: MessageStage, options: TrackMessageOptions): void {
        const verdict = this.messageGuard.evaluate(stage, options);
        if (!verdict.emit) {
            console.warn(`[DeepdotsPopups] trackMessage discarded (${verdict.reason}): ${verdict.detail}`);
            return;
        }
        this.track('deepdots_message', buildMessageParams(stage, options));
    }

    /**
     * Navegación MANUAL (entornos sin History API, p. ej. React Native). El host la llama en cada
     * cambio de pantalla: emite `page_view` al salir de la anterior y, en React Native, la
     * pantalla es la ruta con la que se evalúan `segments.path`, `excludedPaths` y el trigger
     * `exit` (como `setPath` en KMP). Llamarla apaga la detección de `trackNavigation` en esta
     * instancia (lo manual manda), así que una integración anterior no cuenta visitas dobles.
     */
    setScreen(name: string): void {
        this.markManual('screens', 'setScreen');
        this.applyScreen(name);
    }

    /**
     * Pantallas automáticas con React Navigation: pásale el ref del `NavigationContainer`
     * (`createNavigationContainerRef()`) y el SDK sigue cada cambio de ruta sin que el host llame
     * a `setScreen`. `init({ screenName })` renombra rutas. Se puede llamar antes de `init()`.
     * Devuelve la función que deja de seguirlo. Sin un ref válido no hace nada.
     */
    trackNavigation(ref: NavigationRefLike | null | undefined): () => void {
        if (!ref || typeof ref.getCurrentRoute !== 'function') {
            this.debug('screens · trackNavigation: not a navigation ref, ignored');
            return () => {};
        }
        const report = () => {
            let route: { name: string; params?: object } | undefined | null;
            try {
                route = ref.getCurrentRoute();
            } catch {
                return;
            }
            if (route && typeof route.name === 'string') {
                this.autoScreen({ name: route.name, params: route.params as Record<string, unknown> | undefined });
            }
        };
        const unsubscribers: Array<() => void> = [];
        if (typeof ref.addListener === 'function') {
            for (const type of ['state', 'ready']) {
                try {
                    const unsubscribe = ref.addListener(type, report);
                    if (typeof unsubscribe === 'function') unsubscribers.push(unsubscribe);
                } catch {
                    /* versión de React Navigation sin ese evento */
                }
            }
        }
        try {
            if (ref.isReady?.() !== false) report();
        } catch {
            /* ref aún sin montar: llegará por 'ready' */
        }
        return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
    }

    /**
     * Profundidad de scroll (0–100) de la pantalla actual para los triggers `scroll`, como
     * `onScroll` de KMP. Llamarla apaga la detección automática (`DeepdotsScrollView`, el
     * listener de `window` en web) en esta instancia. Cada popup se dispara una vez por pantalla.
     */
    onScroll(percentage: number): void {
        this.markManual('scroll', 'onScroll');
        this.evaluateScroll(percentage);
    }

    /** @internal Scroll detectado por el SDK (`DeepdotsScrollView`). Lo manual y `autoTrack.scroll` mandan. */
    reportAutoScroll(percentage: number): void {
        if (!this.autoSignalActive('scroll')) return;
        this.evaluateScroll(percentage);
    }

    /**
     * Dispara los popups con trigger `click` cuyo id es `targetId` (React Native: llámalo en el
     * `onPress` del botón). Llamarla apaga el listener automático del DOM en web.
     */
    triggerClick(targetId: string): void {
        this.markManual('clicks', 'triggerClick');
        this.evaluateClick(targetId);
    }

    /** @internal ¿Sigue activa la detección automática de esta señal? (`autoTrack` y regla 2). */
    autoSignalActive(signal: ManualSignal): boolean {
        return this.autoTrack[signal] !== false && !this.manualSignals.has(signal);
    }

    /**
     * @internal La ruta para la segmentación y el exit sale de las pantallas (`setScreen` /
     * navegación) y no de `window.location`: React Native, o cualquier entorno sin `location`.
     */
    usesScreenLocation(): boolean {
        if (getReactNativePlatform()) return true;
        if (this.platformName && this.platformName !== 'web') return true;
        return typeof window === 'undefined' || !window.location;
    }

    private markManual(signal: ManualSignal, method: string): void {
        if (this.manualSignals.has(signal)) return;
        this.manualSignals.add(signal);
        this.debug(`${signal} · ${method}() called by the host: automatic detection off for this signal`);
    }

    private autoScreen(route: DeepdotsRoute): void {
        if (this.manualSignals.has('screens')) return;
        if (!this.navObserver) {
            this.pendingScreen = { route };
            return;
        }
        if (this.autoTrack.screens === false) return;
        let name = route.name;
        try {
            const renamed = this.screenNameFn?.(route);
            if (typeof renamed === 'string' && renamed.trim()) name = renamed;
        } catch (error) {
            this.debug('screens · screenName threw; using the route name', error);
        }
        this.applyScreen(name);
    }

    private applyPendingScreen(): void {
        const pending = this.pendingScreen;
        this.pendingScreen = null;
        if (!pending) return;
        if ('name' in pending) this.applyScreen(pending.name);
        else this.autoScreen(pending.route);
    }

    private applyScreen(name: string): void {
        if (typeof name !== 'string' || !name.trim()) return;
        const screen = name.trim();
        // Un popup esperando su retraso pertenece a la pantalla en la que saltó el trigger.
        this.cancelDelayedPopups('screen change', (entry) => entry.screen !== screen);
        this.currentScreen = screen;
        if (!this.navObserver) {
            this.pendingScreen = { name };
            return;
        }
        if (!this.navStarted) {
            this.navObserver.begin(name);
            this.navStarted = true;
        } else {
            this.navObserver.visit(name);
        }
        const path = screenPath(name);
        const previous = this.screenPath;
        if (path === previous) return;
        this.screenPath = path;
        this.scrollFired.clear();
        if (previous && this.usesScreenLocation()) this.queueScreenExits(previous);
    }

    /** Trigger `exit` en React Native: salir de una pantalla encola sus popups de exit. */
    private queueScreenExits(previousPath: string): void {
        if (!this.popupsLoaded) return;
        this.popupDefinitions.forEach((def) => {
            const exit = def.triggers.find((trigger) => trigger.type === 'exit');
            if (!exit) return;
            // Igual que el exit web: el Admin guarda el retraso en `delaySeconds`; los popups de
            // antes de ese campo lo llevaban en `value`.
            const fromValue = Number(exit.value);
            const seconds = triggerDelayMs(exit.delaySeconds) > 0
                ? triggerDelayMs(exit.delaySeconds) / 1000
                : Number.isFinite(fromValue) ? Math.max(0, fromValue) : 0;
            this.queueExitPopup(def.surveyId, seconds, previousPath, def.id);
        });
    }

    private evaluateScroll(raw: number): void {
        if (!this.initialized) return;
        const value = Number(raw);
        if (!Number.isFinite(value)) return;
        const percentage = Math.min(100, Math.max(0, value));
        if (this.bufferIfAwaitingPopups({ kind: 'scroll', percentage })) return;
        const matched = this.popupDefinitions.find((def) =>
            !this.scrollFired.has(def.id)
            && def.triggers.some((trigger) => {
                if (trigger.type !== 'scroll') return false;
                const threshold = Number(trigger.value);
                return percentage >= (Number.isFinite(threshold) ? threshold : 50);
            })
            && this.shouldShow(def));
        if (!matched) return;
        this.scrollFired.add(matched.id);
        const trigger = matched.triggers.find((t) => t.type === 'scroll');
        this.showAfterDelay(matched, trigger?.delaySeconds);
    }

    private evaluateClick(targetId: string): void {
        if (!this.initialized) return;
        const normalized = String(targetId ?? '').trim();
        if (!normalized) {
            this.debug('Ignoring empty click trigger id');
            return;
        }
        if (this.bufferIfAwaitingPopups({ kind: 'click', targetId: normalized })) return;
        const matched = this.popupDefinitions.find((def) =>
            def.triggers.some((trigger) => trigger.type === 'click' && String(trigger.value ?? '').trim() === normalized)
            && this.shouldShow(def));
        if (!matched) {
            this.debug('No eligible click popup', normalized);
            return;
        }
        const trigger = matched.triggers.find((t) => t.type === 'click' && String(t.value ?? '').trim() === normalized);
        this.showAfterDelay(matched, trigger?.delaySeconds);
    }

    /**
     * App a foreground (RN: AppState 'active'): reanuda el engagement time. Si la app estuvo en
     * background menos de ANALYTICS_BACKGROUND_RESUME_WINDOW_MS sigue en la misma sesión
     * (`deepdots_session_resume`); si no, abre una nueva (`session_start` `foreground`).
     */
    onForeground(): void {
        this.engagement?.resume();
        this.openSession('foreground');
    }

    /**
     * App a background (RN: AppState 'background'): SUSPENDE la sesión. Cierra la pantalla
     * actual (page_view), los mini-services (mini_service_exit) y envía lo acumulado con un
     * `deepdots_session_suspend` (`reason: background`) y SIN `completed`:
     *  - si la app vuelve dentro de ANALYTICS_BACKGROUND_RESUME_WINDOW_MS, `onForeground` sigue
     *    en el mismo registro;
     *  - si no vuelve (o la matan: el swipe NO da callback), el backend la cierra pasados unos
     *    minutos con un `session_end` `background` a la hora de la suspensión.
     * Si aún no se conoce el registro (el primer POST sigue en vuelo), FIN DE SESIÓN como antes.
     */
    onBackground(): void {
        this.cancelDelayedPopups('app to background');
        if (!this.suspendSession('background')) this.closeSession('background');
        this.engagement?.pause();
    }

    /**
     * App a `inactive` (RN, iOS: centro de control, llamada, app switcher, y SIEMPRE justo antes
     * de `background`). NO cierra la sesión (es transitorio), pero envía lo acumulado con un
     * `user_engagement` que lleva la pantalla en curso, como web al ocultar la pestaña: si el
     * lote de cierre de `background` no llega a salir (iOS suspende la app), el backend ya
     * tiene el tiempo activo y la última pantalla. El contador sigue en marcha.
     */
    onInactive(): void {
        if (this.sessionOpen) this.flushEngagement();
        this.flushAnalytics();
    }

    /**
     * Ciclo de vida automático en React Native (contrato de detección automática): el SDK escucha
     * AppState él mismo, así que el host no tiene que llamar a `onForeground`/`onInactive`/
     * `onBackground`. Si el host los llama además (integraciones anteriores), no se duplica nada:
     * abrir o cerrar una sesión ya abierta o cerrada no hace nada, y el engagement se consume.
     * `autoTrack.lifecycle: false` lo apaga.
     */
    private installAutoLifecycle(rn: ReactNativePlatform | null, config: DeepdotsInitParams): void {
        if (config.autoTrack?.lifecycle === false) return;
        const appState = rn?.appState;
        if (!appState || typeof appState.addEventListener !== 'function' || this.appStateSubscription) return;
        try {
            this.appStateSubscription = appState.addEventListener('change', (state) => {
                if (state === 'active') this.onForeground();
                // Solo 'background' es fin de sesión; 'inactive' (iOS) es transitorio.
                else if (state === 'background') this.onBackground();
                else this.onInactive();
            });
            this.log('lifecycle · AppState wired automatically');
        } catch {
            /* sin AppState usable: el host sigue pudiendo llamar a los métodos */
        }
    }

    /**
     * Cierre EXPLÍCITO de la sesión por parte del host (logout, fin de flujo…): emite
     * `session_end` y envía el último lote con `completed:true`.
     */
    endSession(): void {
        this.closeSession('manual');
    }

    /**
     * Cambio de usuario (login / logout / cambio de cuenta). Cierra la sesión del usuario
     * anterior (`session_end` con `reason: 'user_change'` + `completed:true`), cambia la
     * identidad y abre una sesión nueva. Sin `userId` vuelve al id anónimo del SDK.
     *
     * Anónimo → identificado (la app arranca sin `userId` y lo pone al hacer login) es la MISMA
     * persona, no otra: el `session_start` de la sesión nueva lleva `identified: true`,
     * `previous_user_id` (el id anónimo) y `previous_session_id` (el registro que se acaba de
     * cerrar), para que el backend una las dos sin adivinar; y el estado de popups (mostrados,
     * respondidos, protecciones de mensajes) se conserva. Sin esto, cada persona que se registra
     * contaba dos veces: una que "abandona" en el login y otra registrada nueva.
     *
     * Equivale a llamar a `init()` otra vez con otro `userId`.
     */
    /**
     * Claro u oscuro desde la app, en cualquier momento (apps con su propio interruptor de modo
     * oscuro). `'system'` sigue al sistema; `null`/`undefined` vuelve a los colores del Style.
     * Se aplica al siguiente popup que se abra. Paridad con nativo `setAppearance()` (DD-240).
     */
    setAppearance(appearance?: Appearance | null): void {
        this.appearance = normalizeAppearance(appearance);
    }

    /** El `appearance` actual de la app (`undefined` = mandan los colores del Style). */
    getAppearance(): Appearance | undefined {
        return this.appearance;
    }

    setUserId(userId?: string): void {
        const next = userId || undefined;
        if (!this.initialized || !this.config || next === this.config.userId) return;

        // Anónimo → identificado: la misma persona que hace login (ver arriba).
        const identifying = !this.config.userId && !!next;
        const previous = identifying
            ? {
                  identified: true,
                  previous_user_id: this.tracking?.getUserId() ?? undefined,
                  previous_session_id: this.analyticsFeedbackSessionId,
              }
            : undefined;

        this.closeSession('user_change');

        const enabled = this.tracking?.isTrackingEnabled() ?? true;
        const storage = this.storage ?? createDefaultStorage();
        this.config.userId = next;
        this.tracking = new TrackingManager({ storage, clientUserId: next, enabled });
        // El Contact solo existe para usuarios identificados.
        this.contact = next
            ? new ContactManager({
                  storage,
                  publicKey: this.config.apiKey ?? '',
                  userId: next,
                  post: (body) => this.postContact(body),
              })
            : null;
        // Atributos y métricas eran del id anterior: el host manda los del usuario identificado.
        this.analytics?.resetUserScope();
        if (!identifying) {
            // Otra persona: protecciones de messaging e historial de redisplay empiezan de cero.
            // Al identificarse es la misma persona, que no debe volver a ver lo que ya vio.
            this.messageGuard.reset();
            this.lastShown.clear();
            this.surveyProgress.clear();
            this.answeredSurveys.clear();
            clearPopupState(storage);
        }

        this.log(
            identifying ? 'tracking · user identified · user_id:' : 'tracking · user_change · user_id:',
            this.tracking.getUserId(),
        );
        this.openSession('user_change', previous);
        // DD-714: las sesiones de popup del backend son por contact; sin este GET con el id
        // nuevo, los eventos del popup del usuario recién identificado daban 406.
        this.loadPopups();
    }

    /**
     * Cierra la sesión actual: vuelca todo lo que quedaba abierto y envía el último lote
     * marcado con `completed:true`, para que el backend cierre el registro. El `sessionId`
     * cacheado se olvida → el lote siguiente abre un registro nuevo.
     *
     * Idempotente: dos cierres seguidos (p. ej. `visibilitychange` + `pagehide`) no duplican
     * el `session_end`.
     */
    private closeSession(reason: SessionEndReason): void {
        if (!this.sessionOpen) return;
        if (!this.tracking?.isTrackingEnabled()) return;
        this.sessionOpen = false;

        this.navObserver?.stop(); // cierra la pantalla actual → page_view
        this.navStarted = false;
        this.analytics?.exitAllMiniServices(); // → mini_service_exit con duración
        this.flushEngagement(); // → user_engagement con el tiempo activo
        // Parado hasta la sesión siguiente. Si siguiera en marcha, lo que llega después del
        // cierre (en Chromium el `visibilitychange` va DESPUÉS de `pagehide`) emitía un
        // `user_engagement` sin sessionId que abría en la API un registro que nunca se cierra.
        this.engagement?.pause();
        this.track('deepdots_session_end', { reason });
        // `final` solo cuando el documento se está muriendo (el transporte no espera respuestas).
        this.flushAnalytics({ final: reason === 'page_hide', sessionEnd: true });
        // El session_id del canal de analytics y el de popups pertenecían a la sesión cerrada.
        this.analyticsFeedbackSessionId = undefined;
        this.tracking?.setSessionId(null);
        this.log('tracking · session_end:', reason);
    }

    /**
     * Abre sesión (`session_start`) si no hay una abierta y el tracking está activo. Idempotente.
     * El `reason` dice por qué empieza (ver `SessionStartReason`):
     *  - `cold_start`: init() (carga de la página / arranque de la app RN).
     *  - `foreground`: onForeground() tras un cierre (RN).
     *  - `tracking_enabled`: setTrackingEnabled(true).
     *  - `user_change`: setUserId() o init() con otro userId.
     *  - `idle_timeout`: la pestaña vuelve a verse tras más de 30 min oculta.
     *  - `bfcache_restore`: vuelta desde la bfcache fuera de la ventana de reanudación.
     * Si hay una sesión suspendida a tiempo emite `deepdots_session_resume` en su lugar, sin reason.
     */
    private openSession(reason: SessionStartReason, extra?: Record<string, unknown>): void {
        if (this.sessionOpen) return;
        if (!this.tracking?.isTrackingEnabled()) return;
        const suspendedMs = this.takeSuspendedSession();
        this.sessionOpen = true;
        this.lastEngagementAt = Date.now();
        if (suspendedMs === null) {
            this.track('deepdots_session_start', { reason, ...extra });
        } else {
            // Misma sesión: sin `session_start`, que contaría una sesión de más.
            this.track('deepdots_session_resume', { suspended_ms: suspendedMs });
            this.log('tracking · session resumed after', suspendedMs, 'ms:', this.analyticsFeedbackSessionId);
        }
        // El cierre anterior dejó sin pantalla al observador: sin esto, la pantalla en la que
        // está el usuario al reabrir (cambio de usuario, vuelta de la bfcache) no contaba.
        this.navObserver?.restart();
        // Una pestaña abierta en segundo plano no ha sido vista: no cuenta hasta que se muestre.
        if (this.isDocumentVisible()) this.engagement?.resume();
    }

    /** Web: si la pestaña se ve. Sin `document` (RN) manda AppState vía onForeground/onBackground. */
    private isDocumentVisible(): boolean {
        return typeof document === 'undefined' || document.visibilityState !== 'hidden';
    }

    /** Payload que se ENVIARÍA al endpoint de analytics (no envía ni vacía el buffer). */
    previewAnalytics(): AnalyticsEnvelope {
        return (
            this.analytics?.buildPayload(this.analyticsIdentity()) ?? {
                userId: null,
                sessionId: null,
                context: { platform: 'web', attributes: {} },
                events: [],
            }
        );
    }

    /**
     * Envía el lote acumulado de analytics y vacía el buffer.
     * `final: true` (cierre de página/app): el lote no espera al primer POST en vuelo, porque
     * el documento se muere; un lote que falle por red o 5xx se re-encola para el siguiente flush.
     */
    flushAnalytics(options?: { final?: boolean; sessionEnd?: boolean; persist?: boolean }): void {
        if (!this.tracking?.isTrackingEnabled()) return;
        // DD-828: con el interruptor apagado (o apagado la última vez, hasta que el GET de
        // popups confirme) no sale nada hacia `POST /sdk/feedback`.
        if (this.collectAnalytics === 'off' || this.collectAnalytics === 'cached-off') return;
        this.analytics?.flush(this.analyticsIdentity(), options);
    }

    /**
     * Emite un evento `user_engagement` con el tiempo activo acumulado (#8) y la pantalla en
     * curso: `screen` y `path` (los mismos que llevará su `page_view`) y `screen_seconds` (lo
     * que lleva en ella, medido como el `duration_seconds` del `page_view`).
     *
     * El `page_view` sale al SALIR de la pantalla; si el cierre no llega nunca (pestaña dormida
     * y descartada al volver, pestaña o app matada en segundo plano), la última pantalla de la
     * sesión se perdía y una visita de una sola pantalla se quedaba sin ninguna. Con la pantalla
     * en el latido y en el engagement de ocultar la pestaña, el backend la reconstruye.
     *
     * En los cierres (`closeSession`, `suspendSession`) el observador ya emitió el `page_view`
     * y no tiene pantalla, así que ese engagement va sin `screen`: nunca se cuenta dos veces.
     * Tampoco se emite un `page_view` aquí, por lo mismo.
     */
    private flushEngagement(): void {
        if (!this.tracking?.isTrackingEnabled()) return;
        const ms = this.engagement?.consume() ?? 0;
        if (ms > 0) {
            const current = this.navObserver?.current();
            this.track('deepdots_user_engagement', {
                engagement_time_msec: ms,
                ...(current
                    ? { screen: current.screen, path: current.path, screen_seconds: current.seconds }
                    : {}),
            });
            this.lastEngagementAt = Date.now();
        }
    }

    /** Tick del flush periódico: latido de engagement si toca, y envío de lo acumulado. */
    private onAnalyticsFlushTick(): void {
        if (
            this.sessionOpen &&
            this.isDocumentVisible() &&
            Date.now() - this.lastEngagementAt >= ANALYTICS_HEARTBEAT_MS
        ) {
            this.flushEngagement();
        }
        this.flushAnalytics();
    }

    /**
     * La pestaña vuelve a verse. Tras más de ANALYTICS_SESSION_TIMEOUT_MS oculta, la sesión
     * anterior termina y empieza otra: seguir con el mismo sessionId mezclaba dos visitas y,
     * si el backend ya la había cerrado por inactividad, la partía en dos feedbacks.
     *  - Oculta menos de ANALYTICS_SESSION_DISCARD_MS: el backend aún la tiene abierta → se
     *    cierra con normalidad (page_view de la pantalla, session_end `idle_timeout`, completed).
     *  - Más: ya la cerró el backend → se descarta sin enviar nada.
     */
    private onDocumentVisible(): void {
        const hiddenFor = this.hiddenAt === null ? 0 : Date.now() - this.hiddenAt;
        this.hiddenAt = null;
        if (!this.sessionOpen) return; // sin sesión abierta no hay dónde contar ese tiempo
        if (hiddenFor < ANALYTICS_SESSION_TIMEOUT_MS) {
            this.engagement?.resume();
            return;
        }
        if (hiddenFor < ANALYTICS_SESSION_DISCARD_MS) {
            this.closeSession('idle_timeout');
        } else {
            this.discardSession();
        }
        this.openSession('idle_timeout');
    }

    /**
     * `pagehide` en web: SUSPENDE la sesión en vez de cerrarla, porque el navegador lo lanza
     * igual al recargar que al cerrar la pestaña. Vuelca lo pendiente (page_view de la
     * pantalla, mini-services, engagement) con un `deepdots_session_suspend` y SIN
     * `completed`, y deja el registro en `sessionStorage` (ver `suspended-session.ts`):
     *  - si la página vuelve a cargar en esta pestaña, `init()` sigue en el mismo registro;
     *  - si la pestaña se cerró, el backend lo cierra a los pocos minutos sin otro lote.
     *
     * En React Native (`background`) la suspensión vive en memoria: la app sigue viva en
     * background y, si el SO la mata, el arranque siguiente es otra sesión (`cold_start`).
     *
     * Devuelve false cuando no se puede suspender — aún no se conoce el registro (el primer
     * POST sigue en vuelo) o, en web, no hay `sessionStorage` — y entonces el caller cierra
     * como antes.
     */
    private suspendSession(reason: 'page_hide' | 'background'): boolean {
        if (!this.sessionOpen || !this.tracking?.isTrackingEnabled()) return false;
        const sessionId = this.analyticsFeedbackSessionId;
        const integration = this.analyticsIntegration;
        if (!sessionId || !integration) return false;
        const at = Date.now();
        const userId = this.tracking.getUserId();
        if (reason === 'page_hide') {
            const storage = getSessionStorage();
            if (!storage || !writeSuspendedSession(storage, { sessionId, integration, userId, at })) return false;
        }

        this.sessionOpen = false;
        this.suspended = {
            at,
            userId,
            windowMs: reason === 'page_hide' ? ANALYTICS_RESUME_WINDOW_MS : ANALYTICS_BACKGROUND_RESUME_WINDOW_MS,
        };
        this.navObserver?.stop(); // cierra la pantalla actual → page_view
        this.navStarted = false;
        this.analytics?.exitAllMiniServices();
        this.flushEngagement();
        this.engagement?.pause(); // como en closeSession: nada de engagement tras el pagehide
        this.track('deepdots_session_suspend', { reason });
        // Web: el documento se muere (`final`, keepalive). RN: la app sigue viva en background,
        // pero el SO puede matarla, así que el lote se guarda antes de enviarlo (`persist`).
        this.flushAnalytics(reason === 'page_hide' ? { final: true } : { persist: true });
        this.log('tracking · session suspended:', sessionId);
        return true;
    }

    /**
     * Recoge la sesión que dejó suspendida la carga anterior de esta pestaña (ver
     * `suspendSession`). Solo con analytics configurado y el tracking activo: sin ellos no hay
     * registro en el que seguir.
     */
    private readResumableSession() {
        const integration = this.analyticsIntegration;
        const storage = getSessionStorage();
        if (!integration || !storage || !this.tracking?.isTrackingEnabled()) return null;
        return takeSuspendedSession(
            storage,
            { integration, userId: this.tracking.getUserId() },
            Date.now(),
            ANALYTICS_RESUME_WINDOW_MS,
        );
    }

    /**
     * Consume la sesión suspendida al abrir: los ms que estuvo suspendida si se puede seguir en
     * ella (mismo usuario, dentro de su ventana: ANALYTICS_RESUME_WINDOW_MS tras un `pagehide`,
     * ANALYTICS_BACKGROUND_RESUME_WINDOW_MS tras un background); null si no había o ya no toca.
     * En ese caso se olvida su registro sin enviar nada: lo cierra el backend, y la sesión que
     * se abre ahora va a uno nuevo.
     */
    private takeSuspendedSession(): number | null {
        const suspended = this.suspended;
        if (!suspended) return null;
        this.suspended = null;
        const storage = getSessionStorage();
        if (storage) clearSuspendedSession(storage);
        const suspendedMs = Math.max(0, Date.now() - suspended.at);
        if (
            this.analyticsFeedbackSessionId &&
            suspendedMs <= suspended.windowMs &&
            suspended.userId === (this.tracking?.getUserId() ?? null)
        ) {
            return suspendedMs;
        }
        this.analytics?.discardSession(this.analyticsIdentity());
        this.analyticsFeedbackSessionId = undefined;
        this.tracking?.setSessionId(null);
        return null;
    }

    /**
     * `pagehide` de una pestaña que llevaba oculta más de ANALYTICS_SESSION_TIMEOUT_MS: la
     * misma regla que `onDocumentVisible`. Suspenderla mandaba un lote más al registro viejo
     * (page_view + session_suspend) aunque el backend ya lo hubiera cerrado por inactividad:
     * el backend lo volvía a montar y las acciones de FEEDBACK_DONE (el aviso de Slack de
     * #platform-visitors) salían otra vez, horas después. Pasó con una pestaña oculta 7 h.
     *  - Oculta menos de ANALYTICS_SESSION_DISCARD_MS: se cierra con `idle_timeout`.
     *  - Más: el backend ya la cerró → se descarta sin enviar nada.
     * Devuelve false si la pestaña no llevaba tanto oculta (el caller suspende como siempre).
     */
    private closeStaleHiddenSession(): boolean {
        if (!this.sessionOpen || this.hiddenAt === null) return false;
        const hiddenFor = Date.now() - this.hiddenAt;
        if (hiddenFor < ANALYTICS_SESSION_TIMEOUT_MS) return false;
        if (hiddenFor < ANALYTICS_SESSION_DISCARD_MS) {
            this.closeSession('idle_timeout');
        } else {
            this.discardSession();
        }
        return true;
    }

    /** Olvida la sesión abierta sin enviar nada (ver onDocumentVisible). */
    private discardSession(): void {
        this.sessionOpen = false;
        this.navObserver?.discard();
        this.analytics?.discardSession(this.analyticsIdentity());
        this.engagement?.consume(); // tiramos lo acumulado: era de la sesión descartada
        this.engagement?.pause();
        this.analyticsFeedbackSessionId = undefined;
        this.tracking?.setSessionId(null);
        this.log('tracking · session discarded after', ANALYTICS_SESSION_DISCARD_MS / 60_000, 'min hidden');
    }

    /**
     * Geolocalización por IP (país/ciudad para analytics). La caché persistente es local y se
     * aplica siempre que `geolocation` no esté desactivado. El lookup a terceros (ipapi.co →
     * ipwho.is → ipinfo.io, fallback con timeout) solo se hace si el dato se va a ENVIAR:
     * analytics configurado + tracking activo + caché ausente o caducada. Una vez por instancia.
     */
    private resolveGeo(): void {
        const storage = this.storage;
        if (!this.geoEnabled || !storage || !this.analytics) return;
        const cachedGeo = readCachedGeo(storage, Date.now());
        if (cachedGeo) {
            this.analytics.updateDevice(cachedGeo);
            return;
        }
        if (!this.geoWanted || this.geoLookupStarted) return;
        if (!this.tracking?.isTrackingEnabled()) return;
        // DD-828: sin analytics no se consulta a terceros.
        if (this.collectAnalytics === 'off' || this.collectAnalytics === 'cached-off') return;
        this.geoLookupStarted = true;
        fetchGeo()
            .then((geo) => {
                if (geo) {
                    this.analytics?.updateDevice(geo);
                    writeCachedGeo(storage, geo, Date.now());
                }
            })
            .catch(() => {});
    }

    private analyticsIdentity() {
        return {
            userId: this.tracking?.getUserId() ?? null,
            sessionId: this.tracking?.getSessionId() ?? null,
        };
    }

    /** Flush automático al ocultar/cerrar la página (no perder el lote pendiente). */
    private setupAnalyticsFlush(): void {
        // Flush periódico + latido en todos los entornos. En RN no había ninguno: una app en
        // foreground que no llegaba a `maxBatchSize` no enviaba nada hasta ir a background.
        this.startAnalyticsFlushTimer();
        if (typeof document === 'undefined' || typeof window === 'undefined') return;
        // al ocultar la página (recarga, navegación o cierre, indistinguibles aquí): se SUSPENDE
        // la sesión para que una recarga siga en ella (ver suspendSession). Si no se puede, FIN
        // DE SESIÓN como antes (page_view + mini_service_exit + engagement + session_end) y
        // último lote con completed:true.
        window.addEventListener('pagehide', () => {
            clearInterval(this.analyticsFlushTimer);
            if (this.closeStaleHiddenSession()) return;
            if (!this.suspendSession('page_hide')) this.closeSession('page_hide');
        });
        // Vuelta desde la bfcache (botón atrás): la página no se recarga, así que `init()` no
        // vuelve a correr. El `pagehide` suspendió (o cerró) la sesión y paró el flush; sin
        // reabrir ambos, la pestaña no mandaba nada más hasta una recarga. `openSession`
        // reanuda la suspendida si sigue a tiempo.
        window.addEventListener('pageshow', (event) => {
            if (!(event as PageTransitionEvent).persisted) return;
            this.startAnalyticsFlushTimer();
            this.openSession('bfcache_restore');
        });
        // al ocultar/mostrar la pestaña: pausar/reanudar engagement y enviar lo acumulado. El
        // engagement de ocultar lleva la pantalla en curso: si la pestaña no vuelve (la descarta
        // el navegador, se cierra dormida) es lo último que se sabe de dónde estaba el usuario.
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') {
                this.flushEngagement();
                this.engagement?.pause();
                this.flushAnalytics();
                this.hiddenAt = Date.now();
            } else if (document.visibilityState === 'visible') {
                this.onDocumentVisible();
            }
        });
    }

    private startAnalyticsFlushTimer(): void {
        clearInterval(this.analyticsFlushTimer);
        this.analyticsFlushTimer = setInterval(() => this.onAnalyticsFlushTick(), ANALYTICS_FLUSH_INTERVAL_MS);
    }

    /** Enable auto-launch functionality with configured triggers */
    autoLaunch(): void {
        if (!this.initialized) {
            throw new Error('SDK not initialized. Call init() first.');
        }
        if (!this.popupsLoaded) {
            this.pendingAutoLaunch = true;
            this.log('Auto-launch deferred until popups are loaded');
            return;
        }
        this.startTriggers();
    }

    /** Inicia los triggers configurados */
    private startTriggers(): void {
        if (this.triggersStarted) return;
        this.triggersStarted = true;
        this.log('Auto-launch enabled');
        this.triggerDisposers = this.triggers.map((trigger) => setupTrigger(this, trigger));
    }

    /**
     * Remove every auto-launch trigger this instance set up: scroll, click and
     * navigation listeners, pending time triggers and the History wrappers of exit
     * triggers. Call it before dropping the instance (an SPA unmount, a test), so a
     * new instance does not run on top of the old one's listeners. A later
     * autoLaunch() sets them up again.
     */
    stopTriggers(): void {
        const disposers = this.triggerDisposers;
        this.triggerDisposers = [];
        this.triggersStarted = false;
        this.pendingAutoLaunch = false;
        // Newest first: exit triggers wrap History one on top of the other, so the last
        // one set up is the outermost wrapper and comes off first.
        for (let k = disposers.length - 1; k >= 0; k -= 1) disposers[k]();
        if (disposers.length) this.log('Auto-launch triggers removed');
    }

    /** Configure triggers for auto-launching popups (manual) */
    configureTriggers(triggers: TriggerConfig[]): void {
        if (!this.initialized) {
            throw new Error('SDK not initialized. Call init() first.');
        }
        this.triggers = triggers;
        this.log('Triggers configured', triggers);
    }

    /** Deriva triggers desde las definiciones de popup */
    private configureTriggersFromDefinitions(): void {
        const derived: TriggerConfig[] = [];
        this.debug('Validated popup definitions', this.popupDefinitions);

        this.popupDefinitions.forEach((def) => {
            def.triggers.forEach((trigger) => {
                const type = this.mapPopupTriggerType(trigger.type);
                if (!type) {
                    this.debug('Unsupported trigger type', trigger.type);
                    return;
                }
                const value = type === 'time' && typeof trigger.value === 'number'
                    ? trigger.value * 1000
                    : trigger.value;
                derived.push({ type, value, surveyId: def.surveyId, popupId: def.id, delaySeconds: trigger.delaySeconds });
            });
        });

        if (derived.length) {
            this.configureTriggers(derived);
        }
    }

    /**
     * Lógica para evaluar condiciones antes de mostrar una encuesta. `options.delaySeconds`
     * (lo pasan los triggers time/scroll/click con el "Delay" del Admin) espera ese tiempo y
     * vuelve a evaluar antes de mostrar; sin él, al momento como siempre.
     */
    triggerSurvey(surveyId: string, popupId?: string, options?: { delaySeconds?: number }): void {
        const delaySeconds = options?.delaySeconds;
        if (this.bufferIfAwaitingPopups({ kind: 'survey', surveyId, popupId, delaySeconds })) return;
        const def = this.findPopupDefinition(surveyId, popupId);
        if (!def) {
            this.debug('No popup definition for trigger', { surveyId, popupId });
            return;
        }
        if (!this.shouldShow(def)) {
            this.debug('Conditions prevented showing popup', def.id);
            return;
        }
        this.showAfterDelay(def, delaySeconds);
    }

    /** Trigger popups configured with trigger.type = 'event' and matching trigger.value */
    public triggerEvent(eventName: string): void {
        if (!this.initialized) {
            throw new Error('SDK not initialized. Call init() first.');
        }
        const normalized = String(eventName || '').trim();
        if (!normalized) {
            this.debug('Ignoring empty event trigger name');
            return;
        }
        if (this.bufferIfAwaitingPopups({ kind: 'event', name: normalized })) return;
        this.evaluateEvent(normalized);
    }

    private evaluateEvent(normalized: string): void {
        const candidates = this.popupDefinitions.filter((def) => {
            return def.triggers.some((trigger) => {
                const triggerValue = String(trigger.value ?? '').trim();
                return trigger.type === 'event' && triggerValue === normalized;
            });
        });

        if (!candidates.length) {
            this.debug('No event popup definitions found', { eventName: normalized });
            return;
        }

        const matched = candidates.find((def) => this.shouldShow(def));
        if (!matched) {
            this.debug('Event popup blocked by conditions/segments', { eventName: normalized });
            return;
        }

        const trigger = matched.triggers.find(
            (t) => t.type === 'event' && String(t.value ?? '').trim() === normalized,
        );
        this.showAfterDelay(matched, trigger?.delaySeconds);
    }

    /**
     * Muestra `def` ya, o tras su "Delay (seconds)" del Admin. Mientras espera:
     *  - el mismo popup no se programa dos veces (el primer vencimiento manda);
     *  - cambiar de ruta/pantalla o pasar a background lo cancela;
     * y al vencer se vuelve a evaluar todo (segmentos, idioma, cooldowns) como un disparo nuevo.
     * Si entonces hay otro popup abierto, `showDefinition` lo salta sin efectos, igual que hoy.
     */
    private showAfterDelay(def: NormalizedPopupDefinition, delaySeconds: unknown): void {
        const delayMs = triggerDelayMs(delaySeconds);
        if (delayMs <= 0) {
            this.showDefinition(def);
            return;
        }
        if (this.delayedPopups.has(def.id)) {
            this.debug('Popup already waiting for its delay', def.id);
            return;
        }
        const entry: DelayedPopup = {
            popupId: def.id,
            timer: setTimeout(() => this.showDelayedPopup(def.id), delayMs),
            firedAt: Date.now(),
            href: this.currentHref(),
            screen: this.currentScreen,
        };
        this.delayedPopups.set(def.id, entry);
        this.debug(`Popup delayed ${delayMs}ms`, def.id);
    }

    private showDelayedPopup(popupId: string): void {
        const entry = this.delayedPopups.get(popupId);
        if (!entry) return;
        this.delayedPopups.delete(popupId);
        const def = this.popupDefinitions.find((popup) => popup.id === popupId);
        if (!def) return;
        if (this.currentHref() !== entry.href || this.currentScreen !== entry.screen) {
            this.debug('Delayed popup dropped: route changed', popupId);
            return;
        }
        if (!this.shouldShow(def)) {
            this.debug('Delayed popup dropped by conditions at due time', popupId);
            return;
        }
        // `shouldShow` acaba de fusionar el estado del storage: ve también otra pestaña.
        if ((this.lastShown.get(popupId) ?? 0) >= entry.firedAt) {
            this.debug('Delayed popup dropped: already shown while waiting', popupId);
            return;
        }
        this.showDefinition(def);
    }

    private cancelDelayedPopups(reason: string, predicate: (entry: DelayedPopup) => boolean = () => true): void {
        this.delayedPopups.forEach((entry, popupId) => {
            if (!predicate(entry)) return;
            clearTimeout(entry.timer);
            this.delayedPopups.delete(popupId);
            this.debug(`Delayed popup cancelled (${reason})`, popupId);
        });
    }

    /**
     * Guarda `trigger` si las definiciones aún no han llegado. Devuelve `true` si lo guardó (el
     * llamador no debe evaluarlo ahora) y `false` si no hay carga en vuelo (se evalúa ya, como
     * siempre: tras cargar, tras un fallo o sin apiKey).
     */
    private bufferIfAwaitingPopups(trigger: PendingTrigger): boolean {
        if (!this.awaitingPopups) return false;
        if (this.pendingTriggers.length >= MAX_PENDING_TRIGGERS) {
            const dropped = this.pendingTriggers.shift();
            this.debug('Pending trigger buffer full; dropped oldest', dropped);
        }
        this.pendingTriggers.push(trigger);
        this.debug('Popups not loaded yet; trigger buffered', trigger);
        return true;
    }

    /** La carga falló: sin definiciones no hay nada que reproducir, se descarta todo. */
    private dropPendingTriggers(): void {
        const dropped = this.pendingTriggers.length;
        this.awaitingPopups = false;
        this.pendingTriggers = [];
        if (dropped > 0) this.debug('Popups failed to load; dropped pending triggers', dropped);
    }

    /** Reproduce en orden por la evaluación normal (segmentos, cooldowns y condiciones de AHORA). */
    private replayPendingTriggers(): void {
        this.awaitingPopups = false;
        const replay = this.pendingTriggers;
        this.pendingTriggers = [];
        if (!replay.length) return;
        this.debug('Replaying triggers received before popups loaded', replay.length);
        replay.forEach((trigger) => {
            if (trigger.kind === 'event') this.evaluateEvent(trigger.name);
            else if (trigger.kind === 'scroll') this.evaluateScroll(trigger.percentage);
            else if (trigger.kind === 'click') this.evaluateClick(trigger.targetId);
            else this.triggerSurvey(trigger.surveyId, trigger.popupId, { delaySeconds: trigger.delaySeconds });
        });
    }

    private showDefinition(def: PopupDefinition): void {
        // Con un popup ya abierto el renderer no pintaría este (no se apilan). Antes se daba por
        // mostrado igual: `popup_shown` y POST SHOWED de un popup que nadie vio, y su cooldown
        // gastado. Pasaba con el mismo trigger repetido (evento del host, exit encolado varias
        // veces al navegar rápido) y con dos popups que tocan a la vez (MF-3245).
        if (this.renderer.isShowing?.()) {
            this.debug('Popup skipped: another popup is already open', def.id);
            return;
        }
        this.log('Showing popup (definition)', def);
        this.surveyToPopupId.set(def.surveyId, def.id);
        this.lastShown.set(def.id, Date.now());
        this.persistPopupState();
        this.renderPopup(def.surveyId, def.productId, def.actions, def.style, def.title, def.surveyFrontend?.sdkVersion);
        this.emitEvent('popup_shown', def.surveyId, { popupId: def.id });
    }

    private shouldShow(def: NormalizedPopupDefinition, pathUrl?: string, skipPathCheck = false): boolean {
        // Otra pestaña puede haber enseñado o contestado este popup desde nuestro `init()`.
        if (this.storage) this.loadPopupState(this.storage);
        // La exclusión se evalúa SIEMPRE, también cuando `skipPathCheck` levanta la
        // restricción de "dónde PUEDE mostrarse" (popup de exit ya encolado): decir
        // "no en /cart" es una regla sobre la pantalla en la que se va a pintar.
        if (this.isPathExcluded(def, pathUrl)) {
            return false;
        }
        if (!skipPathCheck && !this.matchesSegmentsPath(def, pathUrl)) {
            return false;
        }
        if (!this.matchesSegmentsLang(def)) {
            return false;
        }

        const cooldowns = def.cooldown || [];
        if (cooldowns.length && !cooldowns.every((cooldown) => this.evaluateCooldown(def, cooldown))) {
            return false;
        }

        const legacyConditions = def.legacyConditions || [];
        if (!legacyConditions.length) return true;
        return legacyConditions.every((condition) => this.evaluateLegacyCondition(def, condition));
    }

    private matchesSegmentsLang(def: PopupDefinition): boolean {
        const langs = def.segments?.lang;
        if (!langs || langs.length === 0) return true;

        // Mismo idioma que reporta el context de analytics: explícito > navigator.language
        // > Intl. ⚠️ NO leer `navigator.language` aquí: en React Native `navigator` existe
        // pero no tiene `language`, y `undefined.toLowerCase()` reventaba la evaluación
        // COMPLETA del trigger (no solo este popup).
        const currentLang = (this.language ?? '').toLowerCase();

        if (!currentLang) {
            this.debug('No language available for lang comparison', { popupId: def.id, langs });
            return true;
        }

        // Acepta si el idioma actual empieza con alguno de los configurados
        // ej: "en-US" coincide con segment "en". Ignora entradas no-string del backend.
        const matches = langs.some(
            (lang) => typeof lang === 'string' && currentLang.startsWith(lang.toLowerCase()),
        );
        if (!matches) {
            this.debug('Lang mismatch for popup', { popupId: def.id, langs, currentLang });
        }
        return matches;
    }

    /** `segments.path`: rutas donde el popup PUEDE mostrarse. Sin lista, en todas. */
    private matchesSegmentsPath(def: PopupDefinition, pathUrl?: string): boolean {
        const paths = def.segments?.path;
        if (!Array.isArray(paths) || paths.length === 0) return true;

        const location = this.resolveCurrentLocation(pathUrl);
        if (!location) {
            this.debug('No window.location available for path comparison', { popupId: def.id, paths });
            return true;
        }

        const matches = paths.some((rawCandidate) => {
            const match = this.matchesPathCandidate(rawCandidate, location);
            this.debug('Path comparison', {
                popupId: def.id,
                candidate: rawCandidate,
                currentPath: location.path,
                currentHref: location.href,
                match,
            });
            return match;
        });

        if (!matches) {
            this.debug('No path match for popup', { popupId: def.id, paths, currentPath: location.path });
        }

        return matches;
    }

    /**
     * `segments.excludedPaths`: rutas donde el popup NO debe mostrarse. Gana sobre
     * `segments.path` (`path: ['/']` + `excludedPaths: ['/cart']` = en todas menos el
     * carrito) y se aplica también cuando no hay `path` (= en todas menos las excluidas).
     */
    private isPathExcluded(def: PopupDefinition, pathUrl?: string): boolean {
        const excluded = def.segments?.excludedPaths;
        if (!Array.isArray(excluded) || excluded.length === 0) return false;

        const location = this.resolveCurrentLocation(pathUrl);
        if (!location) {
            // Sin `window.location` (RN/SSR) no se puede evaluar: no bloqueamos, igual
            // que hace `matchesSegmentsPath` con la lista de inclusión.
            this.debug('No window.location available for excluded path comparison', { popupId: def.id, excluded });
            return false;
        }

        const hit = excluded.find((rawCandidate) => this.matchesPathCandidate(rawCandidate, location));
        if (hit !== undefined) {
            this.debug('Popup excluded by path', {
                popupId: def.id,
                candidate: hit,
                currentPath: location.path,
                currentHref: location.href,
            });
            return true;
        }
        return false;
    }

    /**
     * Compara UN candidato de `segments.path`/`segments.excludedPaths` con la ruta
     * actual. Mismas reglas para incluir y para excluir:
     *  - URL absoluta  → href completo exacto
     *  - empieza por / → subcadena del href (así entran las rutas con hash: `/#/home`)
     *  - resto         → pathname exacto
     * Ignora entradas que no sean string: el backend puede colar un `null` en la lista
     * y no puede tumbar la evaluación del trigger entero (mismo fallo que hubo con
     * `segments.lang`).
     */
    private matchesPathCandidate(rawCandidate: unknown, location: { href: string; path: string }): boolean {
        if (typeof rawCandidate !== 'string') return false;
        const candidate = this.normalizeUrl(rawCandidate);
        if (!candidate) return false;
        if (candidate.startsWith('http://') || candidate.startsWith('https://')) {
            return location.href === candidate;
        }
        if (candidate.startsWith('/')) {
            return location.href.includes(candidate);
        }
        return location.path === candidate;
    }

    /** href + pathname normalizados de la ruta a evaluar, o null si no hay `window.location`. */
    private resolveCurrentLocation(pathUrl?: string): { href: string; path: string } | null {
        if (this.usesScreenLocation()) {
            // React Native: la pantalla de `setScreen` / navegación (sin pantalla, no se bloquea).
            const raw = pathUrl || this.screenPath;
            if (!raw) return null;
            const href = this.normalizeUrl(raw);
            return { href, path: href };
        }
        if (typeof window === 'undefined' || !window.location) return null;
        const href = this.normalizeUrl(pathUrl || window.location.href || '');
        const parsed = this.safeParseUrl(href);
        return { href, path: this.normalizeUrl(parsed?.pathname || window.location.pathname || '') };
    }

    private evaluateCooldown(def: PopupDefinition, condition: PopupTriggerCondition): boolean {
        switch (condition.answered) {
            case 'SHOWED':
                return this.hasCooldownElapsed(this.lastShown.get(def.id), condition.cooldownDays);
            case 'PARTIAL':
            case 'COMPLETED': {
                const progress = this.surveyProgress.get(def.surveyId);
                if (!progress || progress.status !== condition.answered) {
                    return true;
                }
                return this.hasCooldownElapsed(progress.timestamp, condition.cooldownDays);
            }
            default:
                return true;
        }
    }

    private evaluateLegacyCondition(def: PopupDefinition, condition: LegacyPopupTriggerCondition): boolean {
        if (!condition.answered && this.answeredSurveys.has(def.surveyId)) {
            return false;
        }
        return this.hasCooldownElapsed(this.lastShown.get(def.id), condition.cooldownDays);
    }

    private hasCooldownElapsed(timestamp: number | undefined, cooldownDays?: number): boolean {
        if (!timestamp || !cooldownDays) {
            return true;
        }
        return Date.now() - timestamp >= cooldownDays * DAY_IN_MS;
    }

    /** Marcar encuesta como contestada externamente */
    public markSurveyAnswered(surveyId: string): void {
        this.answeredSurveys.add(surveyId);
        this.markSurveyProgress(surveyId, 'COMPLETED');
    }

    /** Queue an exit popup so it can render after navigation */
    public queueExitPopup(surveyId: string, delaySeconds: number, sourceUrl?: string, popupId?: string): void {
        const def = this.findPopupDefinition(surveyId, popupId);
        if (!def) {
            this.debug('No popup definition for exit trigger', { surveyId, popupId });
            return;
        }

        const originUrl = sourceUrl || this.currentHref();
        if (!originUrl) {
            this.debug('Exit popup skipped: missing source URL', { surveyId });
            return;
        }

        if (!this.shouldShow(def, originUrl)) {
            this.debug('Exit popup skipped by conditions/path', { popupId: def.id, sourceUrl: originUrl });
            return;
        }

        const safeDelayMs = Number.isFinite(delaySeconds) ? Math.max(0, delaySeconds * 1000) : 0;
        const deferred: DeferredExitPopup = {
            id: def.id,
            surveyId: def.surveyId,
            sourceUrl: this.normalizeUrl(originUrl),
            dueAt: Date.now() + safeDelayMs,
        };

        const queue = this.getDeferredExitQueue().filter((item) => !(item.id === deferred.id && item.sourceUrl === deferred.sourceUrl));
        queue.push(deferred);
        this.setDeferredExitQueue(queue);
        this.scheduleDeferredExitPopup(deferred);
        this.debug('Exit popup queued', deferred);
    }

    private processDeferredExitQueue(): void {
        const queue = this.getDeferredExitQueue();
        if (!queue.length) return;

        const pending: DeferredExitPopup[] = [];
        const now = Date.now();
        queue.forEach((item) => {
            const def = this.popupDefinitions.find((popup) => popup.id === item.id && popup.surveyId === item.surveyId);
            if (!def) {
                return;
            }
            if (item.dueAt <= now) {
                this.tryShowDeferredExitPopup(item);
                return;
            }
            pending.push(item);
            this.scheduleDeferredExitPopup(item);
        });
        this.setDeferredExitQueue(pending);
    }

    /** La URL (web) o la ruta de la pantalla (React Native) actual; '' si no se conoce. */
    private currentHref(): string {
        if (this.usesScreenLocation()) return this.screenPath ?? '';
        if (typeof window === 'undefined' || !window.location) return '';
        return this.normalizeUrl(window.location.href || '');
    }

    private scheduleDeferredExitPopup(item: DeferredExitPopup): void {
        const delay = Math.max(0, item.dueAt - Date.now());
        const timer = setTimeout(() => this.tryShowDeferredExitPopup(item), delay);
        this.deferredExitTimers.push(timer);
    }

    private tryShowDeferredExitPopup(item: DeferredExitPopup): void {
        const def = this.popupDefinitions.find((popup) => popup.id === item.id && popup.surveyId === item.surveyId);
        if (!def) {
            this.removeDeferredExitPopup(item);
            return;
        }

        const currentUrl = this.normalizeUrl(this.currentHref());
        if (!currentUrl || currentUrl === this.normalizeUrl(item.sourceUrl)) {
            this.removeDeferredExitPopup(item);
            this.debug('Exit popup dropped because route did not change', item);
            return;
        }

        if (!this.shouldShow(def, undefined, true)) {
            this.removeDeferredExitPopup(item);
            this.debug('Exit popup skipped at render-time conditions', item);
            return;
        }

        this.showDefinition(def);
        this.removeDeferredExitPopup(item);
    }

    private findPopupDefinition(surveyId: string, popupId?: string): NormalizedPopupDefinition | undefined {
        if (popupId) {
            const byId = this.popupDefinitions.find((popup) => popup.id === popupId);
            if (byId) return byId;
        }
        return this.popupDefinitions.find((popup) => popup.surveyId === surveyId);
    }

    private removeDeferredExitPopup(item: DeferredExitPopup): void {
        const queue = this.getDeferredExitQueue().filter((entry) => !(entry.id === item.id && entry.sourceUrl === item.sourceUrl));
        this.setDeferredExitQueue(queue);
    }

    private getDeferredExitQueue(): DeferredExitPopup[] {
        if (this.usesScreenLocation()) return this.memoryExitQueue.slice();
        if (typeof window === 'undefined') return [];
        try {
            const raw = window.sessionStorage.getItem(EXIT_QUEUE_STORAGE_KEY);
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) return [];
            return parsed
                .filter((entry: unknown): entry is DeferredExitPopup => {
                    if (typeof entry !== 'object' || entry === null) return false;
                    const item = entry as Partial<DeferredExitPopup>;
                    return typeof item.id === 'string'
                        && typeof item.surveyId === 'string'
                        && typeof item.sourceUrl === 'string'
                        && typeof item.dueAt === 'number'
                        && Number.isFinite(item.dueAt);
                })
                .map((item) => ({
                    ...item,
                    sourceUrl: this.normalizeUrl(item.sourceUrl),
                }));
        } catch {
            return [];
        }
    }

    private setDeferredExitQueue(queue: DeferredExitPopup[]): void {
        if (this.usesScreenLocation()) {
            this.memoryExitQueue = queue.slice();
            return;
        }
        if (typeof window === 'undefined') return;
        try {
            if (!queue.length) {
                window.sessionStorage.removeItem(EXIT_QUEUE_STORAGE_KEY);
                return;
            }
            window.sessionStorage.setItem(EXIT_QUEUE_STORAGE_KEY, JSON.stringify(queue));
        } catch {
            // Ignore storage errors in host environments that block storage access.
        }
    }

    /**
     * DD-828: aplica el interruptor "Collect analytics" que trae el GET de popups. `false`
     * apaga analytics (se tira lo acumulado y no se envía nada más) y se recuerda para el
     * arranque siguiente; `true` o sin cabecera (API anterior) lo enciende y, si estaba
     * retenido por el valor recordado, envía lo acumulado. Se reevalúa en cada GET, así que
     * volver a encenderlo en el Admin funciona en la carga siguiente.
     */
    private applyCollectAnalytics(header: string | null): void {
        const off = header !== null && header.trim().toLowerCase() === 'false';
        const apiKey = this.config?.apiKey;
        if (this.storage && apiKey) writeCollectAnalyticsOff(this.storage, apiKey, off);
        if (off) {
            if (this.collectAnalytics !== 'off') this.log('analytics · off for this app (Collect analytics): nothing is sent');
            this.collectAnalytics = 'off';
            this.analytics?.clear();
            return;
        }
        const previous = this.collectAnalytics;
        this.collectAnalytics = 'on';
        if (previous === 'cached-off' || previous === 'off') {
            this.log('analytics · on again for this app');
            // Apagado confirmado en esta carga: el session_start no se registró y la sesión
            // abierta no contaría. Con `cached-off` sí se registró (solo se retenía el envío).
            if (previous === 'off' && this.sessionOpen) {
                this.track('deepdots_session_start', { reason: 'tracking_enabled' });
            }
            this.resolveGeo();
            this.flushAnalytics();
        }
    }

    /** Fetch al servidor para obtener popups. `null` si la carga falló (red, no-2xx, payload inválido). */
    private async fetchPopupsFromServer(): Promise<unknown[] | null> {
        const apiKey = this.config?.apiKey;
        const baseUrl = this.baseUrl;
        // El backend aplica las reglas de redisplay AQUI: si este userId ya tiene un
        // SHOWED/PARTIAL/COMPLETED dentro del cooldown, no devuelve ese popup. Para que
        // cuadre, hay que preguntar por el MISMO id con el que se reporta el estado en
        // `POST /sdk/popups` — el del tracking (host si lo hay, si no el anonimo
        // persistente). Con `config.userId` a secas, la integracion que no pasa userId
        // (el caso por defecto) preguntaba sin filtro y el backend devolvia todo.
        const userId = this.tracking?.getUserId() ?? this.config?.userId;
        if (!apiKey || !baseUrl) {
            this.log('Missing apiKey or baseUrl. Skipping popups fetch.');
            return [];
        }
        // Sin POST pendiente no se cede el turno: el GET sale en el mismo tick que antes.
        if (this.contactSync) await this.waitForContactSync();
        const filter = userId ? { where: { userId } } : null;
        // DD-1060: el id anónimo del SDK va marcado para que el API no cree un contacto CRM por
        // visitante sin identificar (Lemu: uno por móvil que abría la app). API anterior lo ignora.
        const anonymous = !!userId && !!this.tracking && this.tracking.isAnonymous() && userId === this.tracking.getUserId();
        const popupsUrl = `${baseUrl}/sdk/${encodeURIComponent(apiKey)}/popups`;
        try {
            // DD-1551: el userId (a menudo un email) va en el body del POST, no en la URL: las
            // URLs quedan 30 días en los logs de peticiones del API. Un API anterior no tiene el
            // POST (404/405): entonces el GET de siempre, con el filtro en la query.
            let response = await fetch(`${popupsUrl}/query`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...(userId ? { userId: String(userId) } : {}), ...(anonymous ? { anonymous: true } : {}) }),
            });
            if (response.status === 404 || response.status === 405) {
                const params: string[] = [];
                if (filter) params.push(`filter=${encodeURIComponent(JSON.stringify(filter))}`);
                if (anonymous) params.push('anonymous=true');
                response = await fetch(`${popupsUrl}${params.length ? `?${params.join('&')}` : ''}`);
            }
            if (!response.ok) {
                this.log('Failed to fetch popups', response.status, response.statusText);
                return null;
            }
            this.applyCollectAnalytics(readHeader(response, COLLECT_ANALYTICS_HEADER));
            const raw = await response.text();
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) {
                this.log('Unexpected popups payload', parsed);
                return null;
            }
            this.debug('Fetched popups payload', parsed);
            return parsed;
        } catch (error) {
            this.log('Error fetching popups', error);
            return null;
        }
    }

    /**
     * DD-561: espera al POST de contact de `init()` antes del GET de popups, como mucho
     * `CONTACT_SYNC_TIMEOUT_MS`. Sin atributos nuevos la promesa ya está resuelta y no hay espera.
     * Nunca rechaza.
     */
    private async waitForContactSync(): Promise<void> {
        const pending = this.contactSync;
        this.contactSync = null;
        if (!pending) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), CONTACT_SYNC_TIMEOUT_MS);
        });
        const result = await Promise.race([pending.then(() => 'done' as const, () => 'done' as const), timeout]);
        if (timer) clearTimeout(timer);
        if (result === 'timeout') this.log('contact · POST still pending, fetching popups anyway');
    }

    /**
     * Envía los atributos de contact a la API (`POST /sdk/popups/contact`). Rechaza si no se
     * pudo enviar (sin red o respuesta no-2xx), para que `ContactManager` no guarde la caché
     * y la llamada siguiente reintente.
     */
    private async postContact(body: { publicKey: string; userId: string; userAttributes: ContactAttributes }): Promise<void> {
        // DD-574: un crawler o navegador automatizado no crea ni toca contacts.
        if (this.automatedBrowser) return;
        const baseUrl = this.baseUrl;
        if (!baseUrl) throw new Error('no base URL');
        const endpoint = `${baseUrl}/sdk/popups/contact`;
        let response: Response;
        try {
            response = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
        } catch (error) {
            this.log('Error posting contact', error);
            throw error;
        }
        if (!response.ok) {
            this.log('Failed to post contact', response.status, response.statusText);
            throw new Error(`HTTP ${response.status}`);
        }
        this.log('contact · sent attributes for user:', body.userId);
    }

    /** Notifica eventos de popup a la API */
    private async postPopupEvent(status: POPUPSESSIONSTATUS, popupId: string, userId?: string): Promise<void> {
        const apiKey = this.config?.apiKey;
        const baseUrl = this.baseUrl;
        if (!apiKey || !baseUrl) {
            return;
        }
        const endpoint = `${baseUrl}/sdk/popups`;
        try {
            const response = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    publicKey: apiKey,
                    status,
                    popupId,
                    userId: userId || undefined,
                }),
            });
            if (!response.ok) {
                this.log('Failed to post popup event', response.status, response.statusText);
                return;
            }
            // Contrato Fase 1 §6: el backend devuelve el sessionId; lo cacheamos para
            // inyectarlo en las respuestas de survey (lo cose por user_id).
            try {
                const data = await response.json();
                if (data && typeof data.sessionId === 'string') {
                    this.tracking?.setSessionId(data.sessionId);
                    this.log('tracking · session_id from backend:', data.sessionId);
                }
            } catch {
                // respuesta sin cuerpo JSON: nada que cachear
            }
        } catch (error) {
            this.log('Error posting popup event', error);
        }
    }

    /** Add an event listener */
    on(eventType: DeepdotsEventType, listener: EventListener): void {
        if (!this.listeners.has(eventType)) {
            this.listeners.set(eventType, new Set());
        }
        this.listeners.get(eventType)!.add(listener);
    }

    /** Remove an event listener */
    off(eventType: DeepdotsEventType, listener: EventListener): void {
        const listeners = this.listeners.get(eventType);
        if (listeners) {
            listeners.delete(listener);
        }
    }

    /** Render the popup UI */
    private renderPopup(surveyId: string, productId: string, actions?: PopupActions, style?: PopupStyle, title?: string, surveySdkVersion?: string | null): void {
        const userId = this.tracking?.getUserId() ?? this.config?.userId;
        const sessionId = this.tracking?.getSessionId() ?? undefined;
        const miniService = this.analytics?.getMiniService() ?? undefined;
        const analyticsFeedbackSessionId = this.analyticsFeedbackSessionId;
        this.log('tracking · survey identity →', { userId: userId ?? null, sessionId: sessionId ?? null, miniService: miniService ?? null, analyticsFeedbackSessionId: analyticsFeedbackSessionId ?? null });
        this.renderer.show(
            surveyId,
            productId,
            actions,
            (type, id, payload) => this.emitEvent(type, id, payload),
            () => this.hidePopup(),
            this.env,
            userId,
            style,
            sessionId,
            miniService,
            analyticsFeedbackSessionId,
            this.renderChrome,
            { title, showProgressBar: this.showProgressBar, surveyCss: this.surveyCss, language: this.language, cspNonce: this.cspNonce, surveySdkVersion, debug: this.config?.debug, appearance: this.appearance },
        );
    }

    /** Hide the popup */
    private hidePopup(): void {
        this.renderer.hide();
    }

    /** Emit an event */
    private emitEvent(type: DeepdotsEventType, surveyId: string, data?: Record<string, unknown>): void {
        const event: DeepdotsEvent = { type, surveyId, timestamp: Date.now(), data };
        this.log('Event emitted', event);

        if (type === 'survey_error') {
            // A analítica (BigQuery) para ver los fallos sin depender de la consola del visitante.
            const popupId = (data?.popupId as string | undefined) || this.surveyToPopupId.get(surveyId);
            this.track('deepdots_survey_error', {
                survey_id: surveyId,
                ...(popupId ? { popup_id: popupId } : {}),
                reason: data?.reason,
                message: data?.message,
            });
        }

        if (type === 'popup_shown' || type === 'survey_completed') {
            // A analítica para la tasa de participación (contestados / mostrados) desde el mismo
            // canal: el SHOWED/COMPLETED de la API de popups no llega a App Analytics (DD-633).
            const popupId = (data?.popupId as string | undefined) || this.surveyToPopupId.get(surveyId);
            this.track(type === 'popup_shown' ? 'deepdots_survey_shown' : 'deepdots_survey_completed', {
                survey_id: surveyId,
                ...(popupId ? { popup_id: popupId } : {}),
            });
        }

        const isPartialClick = type === 'popup_clicked' && data?.action === 'partial';
        if (isPartialClick) {
            this.markSurveyProgress(surveyId, 'PARTIAL');
        }
        if (type === 'survey_completed') {
            this.markSurveyAnswered(surveyId);
        }
        if (type === 'popup_shown' || type === 'survey_completed' || isPartialClick) {
            const popupIdFromData = data?.popupId as string | undefined;
            const popupId = popupIdFromData || this.surveyToPopupId.get(surveyId);
            if (popupId) {
                const userIdFromData = data?.userId as string | undefined;
                const status = type === 'popup_shown'
                    ? POPUPSESSIONSTATUS.SHOWED
                    : type === 'survey_completed'
                        ? POPUPSESSIONSTATUS.COMPLETED
                        : POPUPSESSIONSTATUS.PARTIAL;
                void this.postPopupEvent(status, popupId, userIdFromData || this.tracking?.getUserId() || this.config?.userId);
            } else {
                this.debug('No popupId available to post event', { type, surveyId });
            }
        }

        const listeners = this.listeners.get(type);
        if (listeners) {
            listeners.forEach((listener) => {
                try {
                    listener(event);
                } catch (error) {
                    if (this.logger.error) this.logger.error('Error in event listener:', error);
                    else this.logger.log('Error in event listener:', error);
                }
            });
        }
    }

    /** Log debug messages */
    private log(...args: unknown[]): void {
        if (this.config?.debug) {
            this.logger.log('[DeepdotsPopups]', ...args);
        }
    }

    /** External debug method for triggers */
    public debug(...args: unknown[]): void {
        this.log(...args);
    }

    /** Set a custom renderer */
    public setRenderer(renderer: PopupRenderer): void {
        this.renderer = renderer;
        if (this.initialized && this.renderer.init) {
            this.renderer.init();
        }
    }

    private normalizeUrl(value: string): string {
        if (!value) return '';
        const withoutIndex = value.replace(/\/index\.html(?=($|[?#]))/i, '');
        return withoutIndex.length > 1 && withoutIndex.endsWith('/') ? withoutIndex.slice(0, -1) : withoutIndex;
    }

    private safeParseUrl(url: string): URL | null {
        if (!url) return null;
        try {
            return new URL(url, typeof window !== 'undefined' ? window.location.href : undefined);
        } catch {
            return null;
        }
    }

    private mapPopupTriggerType(type: PopupTrigger['type']): TriggerConfig['type'] | null {
        switch (type) {
            case 'time_on_page':
                return 'time';
            case 'scroll':
                return 'scroll';
            case 'exit':
                return 'exit';
            case 'click':
                return 'click';
            case 'event':
                return 'event';
            default:
                return null;
        }
    }

    private markSurveyProgress(surveyId: string, status: PopupTriggerConditionStatus): void {
        const current = this.surveyProgress.get(surveyId);
        if (current?.status === 'COMPLETED' && status !== 'COMPLETED') {
            return;
        }
        this.surveyProgress.set(surveyId, { status, timestamp: Date.now() });
        this.persistPopupState();
    }

    /**
     * Fusiona el estado de redisplay del storage con el de memoria: por cada popup/survey gana
     * la entrada MÁS RECIENTE. Fusionar y no sustituir es lo que hace convivir a varias
     * pestañas sobre el mismo `localStorage`: se llama en el `init()`, antes de cada decisión
     * de mostrar y antes de cada escritura. `answeredSurveys` se reconstruye desde las
     * entradas COMPLETED: es exactamente lo que persiste `markSurveyAnswered`.
     */
    private loadPopupState(storage: KeyValueStorage): void {
        const state = readPopupState(storage);
        Object.entries(state.lastShown).forEach(([popupId, timestamp]) => {
            if (timestamp > (this.lastShown.get(popupId) ?? -Infinity)) this.lastShown.set(popupId, timestamp);
        });
        Object.entries(state.progress).forEach(([surveyId, entry]) => {
            const current = this.surveyProgress.get(surveyId);
            if (current && current.timestamp >= entry.timestamp) return;
            this.surveyProgress.set(surveyId, { status: entry.status, timestamp: entry.timestamp });
            if (entry.status === 'COMPLETED') this.answeredSurveys.add(surveyId);
        });
    }

    /**
     * Vuelca el estado de redisplay al storage. Sin storage (o bloqueado) degrada a memoria.
     * Fusiona antes de escribir: escribir solo la foto en memoria borraba lo que otra pestaña
     * hubiese guardado desde nuestro `init()`.
     */
    private persistPopupState(): void {
        if (!this.storage) return;
        this.loadPopupState(this.storage);
        writePopupState(this.storage, {
            lastShown: Object.fromEntries(this.lastShown),
            progress: Object.fromEntries(this.surveyProgress),
        });
    }

    private isPopupDefinition(value: unknown): value is NormalizedPopupDefinition {
        if (typeof value !== 'object' || value === null) return false;
        const popup = value as Partial<NormalizedPopupDefinition>;

        return typeof popup.id === 'string'
            && typeof popup.title === 'string'
            && typeof popup.message === 'string'
            && typeof popup.surveyId === 'string'
            && typeof popup.productId === 'string'
            && Array.isArray(popup.triggers)
            && popup.triggers.length > 0
            && popup.triggers.every((trigger) => this.isPopupTrigger(trigger))
            && (!popup.cooldown || popup.cooldown.every((condition) => this.isPopupTriggerCondition(condition)));
    }

    private isPopupTrigger(value: unknown): value is PopupTrigger {
        if (typeof value !== 'object' || value === null) return false;
        const trigger = value as Partial<PopupTrigger>;
        return this.isPopupTriggerType(trigger.type)
            && (typeof trigger.value === 'number' || typeof trigger.value === 'string');
    }

    private isPopupTriggerType(value: unknown): value is PopupTrigger['type'] {
        return value === 'time_on_page'
            || value === 'scroll'
            || value === 'exit'
            || value === 'click'
            || value === 'event';
    }

    private isPopupTriggerCondition(value: unknown): value is PopupTriggerCondition {
        if (typeof value !== 'object' || value === null) return false;
        const condition = value as Partial<PopupTriggerCondition>;
        return POPUP_TRIGGER_CONDITION_STATUSES.includes(condition.answered as PopupTriggerConditionStatus)
            && typeof condition.cooldownDays === 'number'
            && Number.isFinite(condition.cooldownDays)
            && condition.cooldownDays >= 0;
    }

    private isLegacyPopupTriggerCondition(value: unknown): value is LegacyPopupTriggerCondition {
        if (typeof value !== 'object' || value === null) return false;
        const condition = value as Partial<LegacyPopupTriggerCondition>;
        if (condition.answered !== undefined && typeof condition.answered !== 'boolean') {
            return false;
        }
        if (condition.cooldownDays !== undefined) {
            return typeof condition.cooldownDays === 'number'
                && Number.isFinite(condition.cooldownDays)
                && condition.cooldownDays >= 0;
        }
        return true;
    }

    private normalizeTriggers(value: unknown): PopupTrigger[] {
        const items = Array.isArray(value) ? value : value ? [value] : [];
        return items
            .filter((trigger): trigger is PopupTrigger => this.isPopupTrigger(trigger))
            .map((trigger) => {
                // `delaySeconds` es opcional y no invalida el popup: un valor raro cuenta como 0.
                const delayMs = triggerDelayMs(trigger.delaySeconds);
                return delayMs > 0
                    ? { type: trigger.type, value: trigger.value, delaySeconds: delayMs / 1000 }
                    : { type: trigger.type, value: trigger.value };
            });
    }

    private normalizeCooldown(value: unknown): PopupTriggerCondition[] {
        if (!Array.isArray(value)) return [];
        return value.filter((condition): condition is PopupTriggerCondition => this.isPopupTriggerCondition(condition));
    }

    private normalizeLegacyConditions(value: unknown): LegacyPopupTriggerCondition[] {
        if (!Array.isArray(value)) return [];
        return value.filter((condition): condition is LegacyPopupTriggerCondition => this.isLegacyPopupTriggerCondition(condition));
    }

    private normalizePopupDefinition(def: unknown): NormalizedPopupDefinition | null {
        if (typeof def !== 'object' || def === null) return null;
        const raw = def as Partial<PopupDefinition> & {
            trigger?: PopupTrigger | PopupTrigger[];
            triggers?: PopupTrigger | PopupTrigger[];
            conditions?: LegacyPopupTriggerCondition[];
            cooldown?: PopupTriggerCondition[];
        };

        const rawTriggers = raw.triggers ?? raw.trigger;
        const triggers = this.normalizeTriggers(rawTriggers);
        if (!triggers.length) return null;

        const rawTriggerList = Array.isArray(rawTriggers) ? rawTriggers : rawTriggers ? [rawTriggers] : [];
        const legacyConditions = [
            ...this.normalizeLegacyConditions(raw.conditions),
            ...rawTriggerList.flatMap((trigger) => this.normalizeLegacyConditions((trigger as { condition?: unknown }).condition)),
        ];
        const cooldown = this.normalizeCooldown(raw.cooldown);

        return {
            ...(raw as PopupDefinition),
            triggers,
            cooldown,
            legacyConditions,
        };
    }

    private validatePopupDefinitions(defs: unknown[]): NormalizedPopupDefinition[] {
        return defs
            .map((def) => this.normalizePopupDefinition(def))
            .filter((def): def is NormalizedPopupDefinition => !!def && this.isPopupDefinition(def));
    }
}

/** Cabecera de una respuesta de `fetch`; null si no está (o el fetch del host no da headers). */
function readHeader(response: Response, name: string): string | null {
    try {
        const headers = (response as { headers?: { get?: (n: string) => string | null } }).headers;
        return typeof headers?.get === 'function' ? headers.get(name) ?? null : null;
    } catch {
        return null;
    }
}

function readCollectAnalyticsOff(storage: KeyValueStorage, apiKey: string): boolean {
    try {
        return storage.getItem(COLLECT_ANALYTICS_STORAGE_KEY) === apiKey;
    } catch {
        return false;
    }
}

function writeCollectAnalyticsOff(storage: KeyValueStorage, apiKey: string, off: boolean): void {
    try {
        if (off) storage.setItem(COLLECT_ANALYTICS_STORAGE_KEY, apiKey);
        else if (storage.getItem(COLLECT_ANALYTICS_STORAGE_KEY) === apiKey) storage.removeItem(COLLECT_ANALYTICS_STORAGE_KEY);
    } catch {
        /* sin storage solo vale para esta carga */
    }
}
