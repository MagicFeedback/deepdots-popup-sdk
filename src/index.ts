export { DeepdotsPopups } from './core/deepdots-popups';
export { buildMessageParams, MessageGuard, MESSAGE_CHANNELS, MAX_TRACKED_MESSAGES } from './analytics/messaging';
export type { AutoTrackOptions, DeepdotsRoute } from './types';
export type {
  MessageStage,
  TrackMessageOptions,
  MessageChannel,
  MessageGuardVerdict,
  MessageRejectionReason,
} from './analytics/messaging';
export type {
  DeepdotsConfig,
  DeepdotsInitParams,
  DeepdotsLogger,
  FeedbackSession,
  TriggerConfig,
  DeepdotsEvent,
  DeepdotsEventType,
  EventListener,
  PopupDefinition,
  PopupTrigger,
  PopupTriggerCondition,
  PopupTriggerConditionStatus,
  SessionEndReason,
  SessionStartReason,
} from './types';
export { POPUP_TRIGGER_CONDITION_STATUSES } from './types';
export { NoopPopupRenderer, BrowserPopupRenderer, createDefaultRenderer } from './platform/renderer';
export type { PopupRenderer } from './platform/renderer';
// Para hosts (React Native): inyectar storage persistente y device info.
export { InMemoryStorage } from './tracking/tracking-manager';
export type { KeyValueStorage } from './tracking/tracking-manager';
export type { DeviceInfo } from './analytics/device-info';
export { ContactManager } from './contact/contact-manager';
export type { ContactAttributes, ContactAttributeValue, ContactBody } from './contact/contact-manager';
// Canal de analytics → POST /sdk/feedback (modelo de Feedback del Surveys SDK).
export { buildAnalyticsFeedbackBody, createFeedbackSink } from './analytics/feedback-payload';
export type { AnalyticsKeys, AnalyticsFeedbackBody, FeedbackKV, BuildBodyOptions } from './analytics/feedback-payload';
// Crash & error reporting (#14–17).
export { CrashReporter, crashRecordToParams } from './analytics/crash-reporter';
export type { CrashRecord, CrashSeverity, ReportErrorOptions, DeviceSnapshot, ReactNativeErrorUtils } from './analytics/crash-reporter';
// React Native: renderer-puente para mostrar surveys en react-native-webview.
export { ReactNativePopupRenderer } from './platform/react-native-renderer';
export type { ReactNativeRendererOptions, ReactNativeSurveyPayload } from './platform/react-native-renderer';
export { buildSurveyHtml } from './ui/surveyHtml';
export type { Appearance } from './ui/appearance';
// Techo de la apertura diferida: útil para el host de RN que monte el WebView por su cuenta y
// quiera alinear su propio temporizador con el del SDK.
export { REVEAL_TIMEOUT_MS } from './ui/reveal';
export { NATIVE_READY_GRACE_MS } from './platform/react-native-renderer';

// i18n del chrome del popup (botones, progreso, aria-labels, errores). El host no necesita
// tocarlo — el SDK resuelve el idioma solo — pero se exporta para poder consultar qué idiomas
// trae de serie y qué texto saldría en cada uno.
export { LABELS, SUPPORTED_LANGUAGES, RTL_LOCALES, getLabels, resolveLocale, resolveActionLabels, isRtlLanguage, directionFor } from './i18n/labels';
export type { PopupLabels, PopupLocale, ResolvedActionLabels } from './i18n/labels';
// React Native: auto-wiring en una llamada (storage MMKV + device + platform + lifecycle).
export { setupReactNative, mmkvStorage, collectRnDevice } from './react-native/setup';
export { backgroundTimerTask, BACKGROUND_TASK_MAX_MS } from './analytics/background-task';
export type { BackgroundTaskRunner, BackgroundTimerLike } from './analytics/background-task';
export type { ReactNativeSetupDeps, MmkvLike, DeviceInfoLike, AppStateLike } from './react-native/setup';
// React Native: detección automática (contrato, paso 2). El ref de navegación lo sigue
// `DeepdotsPopups.trackNavigation`; los componentes (`DeepdotsScrollView`, hooks) están en
// `@magicfeedback/popup-sdk/react-native`.
export { scrollPercentFromEvent } from './react-native/scroll';
export type { ScrollEventLike } from './react-native/scroll';
export type { NavigationRefLike } from './core/deepdots-popups';
// `enablePromiseRejectionTracking`: el tracker de promesas rechazadas del host convive con el del SDK.
export { createHermesRejectionHub, enablePromiseRejectionTracking } from './platform/react-native-platform';
export type { PromiseRejectionHub, RejectionTrackingOptions, HermesRejectionTrackerLike } from './platform/react-native-platform';
