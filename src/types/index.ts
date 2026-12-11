import type { BackgroundTaskRunner } from '../analytics/background-task';
/**
 * Configuration options for initializing the DeepdotsPopups SDK
 */
import type { KeyValueStorage } from '../tracking/tracking-manager';
import type { DeviceInfo } from '../analytics/device-info';
import type { AnalyticsKeys } from '../analytics/feedback-payload';

/**
 * Custom logger to receive the SDK's debug output instead of the console.
 * Only `log` is required; `warn`/`error`/`info` fall back to `log` when omitted.
 * Lets the host pipe debug output to a file, Firebase, etc. `console` satisfies this shape.
 */
export interface DeepdotsLogger {
    log: (...args: unknown[]) => void;
    warn?: (...args: unknown[]) => void;
    error?: (...args: unknown[]) => void;
    info?: (...args: unknown[]) => void;
}

/**
 * A session of the analytics channel as the Deepdots API sees it. Every session becomes ONE
 * feedback, and `sessionId` is what the API stores as `sdkSessionId` on it: the value to look
 * that feedback up with (`GET /feedbacks?filter={"where":{"sdkSessionId":"<sessionId>"}}`).
 * A session that closes again keeps that one feedback: the API updates it.
 *  - `open`: the API acknowledged the session's first batch; its events keep accumulating.
 *  - `closed`: the API acknowledged the session's closing batch (`completed: true`); the
 *    feedback is created from it within seconds.
 */
export interface FeedbackSession {
    sessionId: string;
    status: 'open' | 'closed';
}

/** Signals the SDK detects on its own (see `DeepdotsInitParams.autoTrack`). */
export interface AutoTrackOptions {
    /** React Native: listen to `AppState` for session start/end. Default `true`. */
    lifecycle?: boolean;
    /**
     * React Native: screens reported by `trackNavigation(ref)` / `useDeepdotsNavigation(ref)`
     * (page views, `segments.path`, `excludedPaths` and the `exit` trigger). Default `true`.
     * A host call to `setScreen` turns the detection off for that instance.
     */
    screens?: boolean;
    /**
     * Scroll depth reported by `DeepdotsScrollView` (React Native) or the window scroll listener
     * (web) for `scroll` triggers. Default `true`. A host call to `onScroll` turns it off.
     */
    scroll?: boolean;
    /**
     * Web: the element click listener of `click` triggers. Default `true`. A host call to
     * `triggerClick` turns it off. In React Native clicks are always reported with `triggerClick`.
     */
    clicks?: boolean;
    /**
     * Uncaught errors: `window` `error`/`unhandledrejection` (web), `ErrorUtils` and promise
     * rejections without `catch` under Hermes (React Native). Default `true`. Handlers installed
     * by other tools (Sentry, Crashlytics) keep receiving everything.
     */
    errors?: boolean;
}

/** A route detected by the React Navigation helper, as passed to `screenName`. */
export interface DeepdotsRoute {
    /** Route name in the navigator (e.g. `ProductDetail`). */
    name: string;
    /** Route params, if any. */
    params?: Record<string, unknown>;
}

export type { Appearance } from '../ui/appearance';
import type { Appearance } from '../ui/appearance';

export interface DeepdotsInitParams {
    /**
     * App key of your Analytics (Integrations › Analytics). One key for analytics, popups and
     * contacts: with it you do not need `apiKey` nor `analytics`. If you also pass the old keys,
     * they win.
     */
    key?: string;
    /** Popup option key (old). Prefer `key`. */
    apiKey?: string;
    /** Node environment: 'development' or 'production' */
    nodeEnv?: 'development' | 'production';
    /** Enable debug logging */
    debug?: boolean;
    /** Custom logger for debug output. When set (and `debug` is true), the SDK routes its logs here instead of `console`. Default: `console`. */
    logger?: DeepdotsLogger;
    /** Optional user id to send with popup events */
    userId?: string;
    /** Starts tracking enabled (default) or disabled (e.g. until consent is granted). Equivalent to calling `setTrackingEnabled` after init. */
    trackingEnabled?: boolean;
    /** Host app version (for analytics device info / Technology #11). */
    appVersion?: string;
    /**
     * Injectable persistent storage. It must be synchronous and write to disk at once (RN: MMKV,
     * e.g. `mmkvStorage(mmkv)`): a fatal JS crash is saved here and sent on the next launch, and a
     * write-behind adapter over AsyncStorage loses it when the process dies. If missing, uses
     * localStorage, or memory in React Native (fatal crashes and the user id are then lost).
     */
    storage?: KeyValueStorage;
    /** Platform used in the analytics envelope. Default is 'web'; in RN pass 'android'/'ios'. */
    platform?: 'web' | 'android' | 'ios';
    /**
     * BCP-47 language tag (e.g. 'es-ES') used for the analytics context AND for popup
     * language segmentation (`segments.lang`). If omitted, the SDK auto-detects:
     * `navigator.language` on web, or the `Intl` locale as a fallback (works in
     * React Native with Hermes, where `navigator.language` is absent). If no source
     * resolves a language, popups with `segments.lang` cannot be filtered and are shown.
     */
    language?: string;
    /** Injectable device info (RN: from react-native-device-info). If missing, it is derived from the browser. */
    device?: DeviceInfo;
    /**
     * React Native (iOS): opens a native background task while each analytics request is in
     * flight, so the session's closing request finishes after the app goes to background
     * instead of when the user opens the app again. `begin(name)` starts the task and returns
     * the function that ends it (iOS `beginBackgroundTask` / `endBackgroundTask`). The SDK ends
     * it when the request settles, or after 25 s. Use `backgroundTimerTask(BackgroundTimer)`
     * for `react-native-background-timer`, iOS only. Without it, nothing changes: a closing
     * request that does not finish is stored and sent on the next launch.
     */
    backgroundTask?: BackgroundTaskRunner;
    /**
     * What the SDK detects on its own. Everything is on by default; set a signal to `false` to
     * turn it off. `lifecycle` (React Native): the SDK listens to `AppState` itself
     * (`active` → session start, `inactive` → send pending data, `background` → session end), so
     * the host does not need to call `onForeground` / `onInactive` / `onBackground`. Calling them
     * as well is harmless: nothing is sent twice.
     */
    autoTrack?: AutoTrackOptions;
    /**
     * Renames the screens the React Navigation helper detects (page views and path
     * segmentation). Return the name to use (e.g. the path configured on the platform:
     * `route => route.name === 'Cart' ? '/cart' : null`); `null`/`undefined` keeps the detected
     * route name. Not applied to `setScreen` calls.
     */
    screenName?: (route: DeepdotsRoute) => string | null | undefined;
    /**
     * Analytics channel keys (`POST /sdk/feedback`). If provided, analytics is SENT
     * to the configured integration; if missing, it stays in dry-run mode: nothing is sent, and the payload is only
     * logged when `debug` is true.
     */
    analytics?: AnalyticsKeys;
    /**
     * Send analytics (events, crashes, page views) when the page runs on a local dev host
     * (`localhost`, `*.localhost`, `127.x.x.x`, `0.0.0.0`, `::1`). Default `false`: there the
     * analytics channel stays in dry-run, so local development does not land in your
     * production project. Popups, surveys and answers work the same. Web only.
     */
    trackLocalhost?: boolean;
    /**
     * Run against the API also in crawlers and automated browsers (`navigator.webdriver`:
     * Playwright, Selenium, Puppeteer). Default `false`: there the SDK makes no API call (no
     * popups, no contact, no analytics), so bots never become contacts nor use a popup's daily
     * viewer quota (DD-574). Set it to `true` only for your own end-to-end tests. Web only.
     */
    allowAutomatedBrowsers?: boolean;
    /**
     * Called when the analytics channel opens or closes a session (needs `analytics`), with the
     * id the Deepdots API stores as `sdkSessionId` on the feedback the session becomes: send it
     * to your backend to attach data to that feedback later. A session whose only batch is the
     * closing one reports just `closed`. `closed` does not come when the page unloads before the
     * closing request returns, for a session dropped after 30 min hidden, nor when the closing
     * request fails (the API closes those itself, later): their id already came with `open`. Key
     * by `sessionId`, not by order: the next session's `open` can arrive before the previous
     * one's `closed`. Same value as `getFeedbackSessionId()` while the session is open.
     */
    onFeedbackSession?: (session: FeedbackSession) => void;
    /**
     * IP geolocation (country/city) added to analytics. Default `true`. The lookup calls
     * third-party services (ipapi.co, then ipwho.is, then ipinfo.io as fallbacks, 3 s timeout
     * each) and only runs when `analytics` is configured, tracking is enabled and the 30-day
     * cache is missing or expired. Set `false` to never call them nor attach country/city.
     */
    geolocation?: boolean;
    /**
     * Internal user attributes known only by the host (language, age, plan, ...), sent
     * to the backend Contact for segmentation/targeting. Requires `userId`. Equivalent to calling
     * `setContactAttributes` after init (sends only when values changed from the last sync).
     */
    contactAttributes?: Record<string, string | number | boolean>;
    /**
     * Whether the SDK renders the popup "modal" (card + backdrop + positioning) around the survey.
     * Default `true`. Only affects React Native (the survey WebView HTML); the web DOM popup is
     * unaffected. With `false` the survey is delivered transparent and edge-to-edge so the host
     * mounts its own Modal/container and controls the styling — avoids the "double modal" when the
     * host already wraps the WebView. The survey stays fully functional (bridge, form, nav buttons,
     * close). Ver `ReactNativePopupRenderer`.
     */
    renderChrome?: boolean;
    /**
     * Barra de progreso ("Question X of Y" + barra) en la cabecera del popup. Si se omite,
     * manda el `showProgressBar` que la plataforma configura en el estilo del survey; `true` o
     * `false` lo fuerzan desde el host. Solo se pinta con más de una página, fuera de la
     * pantalla de inicio y antes de completar, igual que en la web de surveys.
     */
    showProgressBar?: boolean;
    /**
     * CSS propio del host, inyectado como último bloque de estilos del popup: gana en cascada
     * sobre el del SDK y sobre el de `@magicfeedback/native` sin tener que tocar ninguno. Es la
     * vía para reestilar el área de preguntas (enunciados, opciones, escalas) por integración,
     * en vez de cambiar los defaults que comparten todos los clientes.
     */
    surveyCss?: string;
    /**
     * Claro u oscuro desde la app (DD-241): `'system'` sigue al sistema (`prefers-color-scheme`),
     * `'light'` / `'dark'` lo fuerzan. Sin él mandan los colores del Style del survey (un Style
     * oscuro ya sale en oscuro). En oscuro se usan los colores opcionales `dark` del Style; el
     * survey recibe el modo. Se cambia luego con `setAppearance()`. Paridad con nativo (DD-240).
     */
    appearance?: Appearance;
    /**
     * Nonce de la Content-Security-Policy de la página, para hosts con una CSP estricta
     * (`style-src 'nonce-…'` sin `'unsafe-inline'`). El popup lo pone en cada `<style>` que
     * inyecta en el `<head>` (hoja del survey, spinner, responsive, `surveyCss`, `@font-face`);
     * sin él el navegador las bloquea y el survey sale sin estilos. Debe ser el MISMO nonce de
     * la cabecera CSP de esa respuesta (en Angular, el token `CSP_NONCE`). Solo web: en React
     * Native el survey vive en su propio WebView y no le afecta la CSP del host.
     */
    cspNonce?: string;

}
export interface DeepdotsConfig {
    /** API key for authentication */
    apiKey?: string;
    /** Enable debug logging */
    debug?: boolean;
    /** Optional user id to send with popup events */
    userId?: string;
}

/**
 * Options for configuring survey triggers
 */
export interface TriggerConfig {
    /** Trigger type: 'time' (delay), 'scroll' (scroll percentage), 'exit' (route exit), 'click' (element id), 'event' (host event) */
    type: 'time' | 'scroll' | 'exit' | 'click' | 'event';
    /** Value for the trigger (milliseconds for time, percentage for scroll, seconds for exit, element id for click, event name for event) */
    value?: number | string;
    /** Survey ID to show when triggered */
    surveyId: string;
    /** Optional popup definition id (used to disambiguate repeated survey ids) */
    popupId?: string;
    /**
     * Seconds to wait once the trigger fires before showing the popup ("Delay" in the Admin).
     * For `exit` it is the wait on the next route. 0 or missing = at once.
     */
    delaySeconds?: number;
}

/**
 * Event types emitted by the SDK
 */
export type DeepdotsEventType =
    | 'popup_shown'
    | 'popup_clicked'
    | 'survey_completed'
    /**
     * Fallo al enviar una página del survey (el popup enseña `errorSubmit`). `data`:
     * `{reason: 'send_failed' | 'no_page' | 'unknown', message}`. No es interacción del
     * usuario: no marca el popup como PARTIAL. También va a analítica como `deepdots_survey_error`.
     */
    | 'survey_error';

/**
 * Event payload structure
 */
export interface DeepdotsEvent {
    type: DeepdotsEventType;
    surveyId: string;
    timestamp: number;
    data?: Record<string, unknown>;
}

/**
 * Event listener callback
 */
export type EventListener = (event: DeepdotsEvent) => void;

/**
 * Motivo del `deepdots_session_end` (último lote de la sesión, enviado con `completed:true`):
 *  - `page_hide`: la página web se cierra o se navega fuera (`pagehide`).
 *  - `background`: la app pasa a background (RN/nativo). Única señal disponible en móvil:
 *    el kill de la app por el usuario o el SO NO produce ningún callback.
 *  - `user_change`: `setUserId()` o un `init()` con otro `userId` (login/logout del host).
 *  - `tracking_disabled`: `setTrackingEnabled(false)` (consentimiento revocado).
 *  - `manual`: `endSession()` llamado por el host.
 *  - `idle_timeout`: la pestaña vuelve a verse tras más de 30 min oculta (web). La sesión
 *    anterior se cierra y se abre otra, como hace GA con su timeout de sesión.
 */
export type SessionEndReason =
    | 'page_hide'
    | 'background'
    | 'user_change'
    | 'tracking_disabled'
    | 'manual'
    | 'idle_timeout';

/**
 * Motivo del `deepdots_session_start` (param `reason`): por qué EMPIEZA la sesión. Permite a
 * analytics separar una carga/arranque real de una vuelta desde background ("Started here").
 * Mismos valores que el SDK nativo donde el significado coincide:
 *  - `cold_start`: `init()` (carga de la página / arranque de la app RN) sin sesión suspendida
 *    que reanudar. Una recarga en menos de 1 min no emite `session_start` sino
 *    `deepdots_session_resume`.
 *  - `foreground`: `onForeground()` (RN, AppState 'active') tras un cierre (`onBackground()`
 *    o `endSession()`). Con la sesión abierta no emite nada.
 *  - `tracking_enabled`: `setTrackingEnabled(true)` (consentimiento concedido).
 *  - `user_change`: `setUserId()` o un `init()` con otro `userId`, tras cerrar la del anterior.
 *  - `idle_timeout`: la pestaña vuelve a verse tras más de 30 min oculta (web): la sesión
 *    anterior se cerró (o se descartó) y empieza otra.
 *  - `bfcache_restore`: la página vuelve de la bfcache (botón atrás, `pageshow` con
 *    `persisted`) fuera de la ventana de reanudación (web).
 */
export type SessionStartReason =
    | 'cold_start'
    | 'foreground'
    | 'tracking_enabled'
    | 'user_change'
    | 'idle_timeout'
    | 'bfcache_restore';

/** Trigger type used by remote popup definitions */
export type PopupTriggerType = 'time_on_page' | 'scroll' | 'exit' | 'click' | 'event';

export type PopupTriggerConditionStatus = 'SHOWED' | 'PARTIAL' | 'COMPLETED';

export const POPUP_TRIGGER_CONDITION_STATUSES: PopupTriggerConditionStatus[] = [
    'SHOWED',
    'PARTIAL',
    'COMPLETED',
];

/** Extra condition used to activate the popup */
export interface PopupTriggerCondition {
    answered: PopupTriggerConditionStatus; // user progress status in the survey
    cooldownDays: number; // cooldown days before showing again
}

/** Trigger attached to the popup definition */
export interface PopupTrigger {
    type: PopupTriggerType;
    value: number | string; // seconds on page, scroll percentage, click id, or event name
    /**
     * "Delay (seconds)" in the Admin: wait this long after the trigger fires before showing the
     * popup. 0 or missing = at once. For `exit` the Admin stores the delay here and `value` is 0.
     */
    delaySeconds?: number;
}

/** Accept action (open survey) */
export interface PopupActionAccept {
    label: string;
    surveyId: string; // survey id to launch
}

/** Decline action */
export interface PopupActionDecline {
    label: string;
    cooldownDays?: number; // optional: do not show again until X days pass
}

/** Start Surveys Action */
export interface PopupActionStart {
    label: string;
}

/** Complete action (accept and auto-complete survey) */
// Requires the survey to support auto-completion via parameters.
export interface PopupActionComplete {
    label: string;
    surveyId: string; // survey id to launch
    autoCompleteParams: Record<string, unknown>; // parameters used for auto-completion
    cooldownDays?: number;
}

/** Set of actions available in the popup */
export interface PopupActions {
    accept?: PopupActionAccept;
    decline?: PopupActionDecline;
    complete?: PopupActionComplete;
    start?: PopupActionStart;
    back?: PopupActionDecline;
}

/** Fuente personalizable del popup + survey (viene de la API por popup) */
export interface PopupFont {
    /** Nombre de la familia. Ej: "Inter" (nombre limpio, NO un stack). */
    family: string;
    /** Opcional: URL a un archivo de fuente (woff2/ttf/otf) para armar un @font-face. */
    url?: string;
}

/** Configurable popup styles */
export interface PopupStyle {
    theme: 'light' | 'dark';
    position: 'bottom' | 'bottom-right' | 'bottom-left' | 'top' | 'top-right' | 'top-left' | 'center';
    /**
     * Card size (DD-334). `regular` (default) is up to 600px wide; `small` up to 360px, for one
     * short question that should not cover the page.
     */
    size?: 'small' | 'regular';
    /**
     * Cover the page with a backdrop and keep the clicks while the popup is open (DD-334).
     * Default `false`. Ignored for `center`, which always blocks the page.
     */
    blockPage?: boolean;
    /** @deprecated Not used by the SDK; kept only for API compatibility */
    imageUrl?: string | null;
    /** Fuente personalizada. Si falta, se mantiene el comportamiento actual. */
    font?: PopupFont;
}

/** Segments/targeting rules for showing the popup */
export interface PopupSegments {
    lang?: string[]; // allowed languages
    path?: string[]; // app routes where it can be shown
    /**
     * App routes where it must NOT be shown. Wins over `path`: a route listed here
     * blocks the popup even if `path` matches it (so `path: ['/']` +
     * `excludedPaths: ['/cart']` = everywhere but the cart).
     * Same matching rules as `path`: an absolute URL matches the full href, an entry
     * starting with `/` matches any href containing it (this is what covers hash
     * routes like `/#/cart`), anything else matches the pathname exactly.
     */
    excludedPaths?: string[];
    [key: string]: unknown; // possible future extension
}

/** Full popup definition */
export interface PopupDefinition {
    id: string;
    title: string;
    message: string; // rendered safe HTML (recommended to sanitize upstream)
    triggers: PopupTrigger[];
    cooldown?: PopupTriggerCondition[];
    actions?: PopupActions;
    surveyId: string;
    productId: string;
    style?: PopupStyle;
    segments?: PopupSegments;
    /**
     * Versión del survey asignada en el Admin (latest o fijada) y su survey SDK (DD-70). La manda
     * la API desde DD-70; con APIs anteriores falta y se usa el survey SDK empaquetado.
     */
    surveyFrontend?: PopupSurveyFrontend | null;
}

/** `surveyFrontend` de `GET /sdk/{publicKey}/popups` (DD-70). */
export interface PopupSurveyFrontend {
    /** Versión de MagicSurvey resuelta (X.Y.Z). */
    version?: string;
    /** "latest" o la X.Y.Z fijada. */
    preference?: string;
    status?: string;
    /** `@magicfeedback/native` con el que se construyó esa versión; null si no se conoce. */
    sdkVersion?: string | null;
}

export interface FormStyle
{
    id: string;
    logo: string;
    title: string;
    companyName: string;
    backgroundColor: string;
    boxBackgroundColor: string;
    buttonOnTopColor: string;
    buttonPrimaryColor: string
    buttonSecondaryColor: string;
    loadingBarColor: string;
    favIcon: string;
    startMessage: string;
    successMessage: string;
    addLogoInMsg: boolean;
    privacyPolicyUrl: string;
    helpUrl: string;
    integrationId: string;
    redirectLink: string;
    redirectError: string;
    redirectTime: number;
    integrationThemeId: string;
    contentAlign: 'top' | 'center';
    logoSize: 'small' | 'medium' | 'large';
    logoPosition: 'left' | 'right' | 'center';
    showProgressBar: boolean;
    showProgressUnit: boolean;
    progressUnit: 'percentage' | 'fraction';
    /** Qué cuenta la barra (DD-210): la pregunta actual (por defecto) o las respondidas. */
    progressMode?: 'current' | 'completed';
    /** Colores opcionales para modo oscuro (DD-239), mismas claves que los claros. */
    dark?: Partial<Pick<FormStyle, 'backgroundColor' | 'boxBackgroundColor' | 'buttonPrimaryColor' | 'buttonSecondaryColor' | 'buttonOnTopColor' | 'loadingBarColor' | 'logo'>> | null;
}


export interface FormData {
    id: string;
    name: string;
    description: string;
    type: string;
    identity: string;
    status: string;
    createdAt: Date;
    updatedAt: Date;
    externalId?: string | null;
    companyId: string;
    productId: string;
    userId: string;
    /**
     * Idiomas configurados en la integración del survey. `@magicfeedback/native` localiza
     * preguntas y placeholders con el primero, y el popup traduce su chrome con el mismo.
     */
    lang?: string[];
    style: FormStyle
}

export enum POPUPSESSIONSTATUS {
    NONE = "NONE",
    SHOWED = "SHOWED",
    PARTIAL = "PARTIAL",
    COMPLETED = "COMPLETED",
    DEPRECATED = "DEPRECATED",
}
