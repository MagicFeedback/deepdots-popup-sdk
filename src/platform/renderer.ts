import type { Appearance } from '../ui/appearance';
import {DeepdotsEventType, PopupActions, PopupStyle} from '../types';
import { isReactNativeEnv, createReactNativeRenderer } from './react-native-renderer';
import { schedulePreloadRenderPopup } from '../ui/preload';
import { sdkWarn } from '../util/logger';
// renderPopup (DOM + @magicfeedback/native) se carga PEREZOSAMENTE solo al mostrar
// un popup en navegador, para que importar el SDK sea seguro en React Native/SSR.

/**
 * Ajustes de presentación que no vienen del estilo del popup. Van agrupados para no seguir
 * alargando la lista posicional de `show`, que ya arrastra doce parámetros.
 */
export interface PopupRenderOptions {
  /**
   * Título de la cabecera: el `title` de la definición del popup, tal cual llega de la API.
   * Varía por popup y vacío es un valor válido (la cabecera se queda solo con la X).
   */
  title?: string;
  /** Barra de progreso: `undefined` deja decidir a la plataforma, `true`/`false` la fuerzan. */
  showProgressBar?: boolean;
  /** CSS del host, inyectado el último: gana sobre el del SDK y el de `@magicfeedback/native`. */
  surveyCss?: string;
  /**
   * Idioma con el que arranca el chrome del popup (botones, progreso, aria-labels, errores).
   * Es el idioma resuelto en `init()` (host > navigator > Intl). Lo pisa el idioma del survey
   * (`formData.lang[0]`) en cuanto este carga, y ambos los pisa `actions.*.label` de la API.
   */
  language?: string;
  /**
   * Nonce de la Content-Security-Policy del host (`DeepdotsInitParams.cspNonce`). Se pone en
   * cada `<style>` que inyecta el popup DOM; sin él, una CSP con `style-src 'nonce-…'` bloquea
   * la hoja del survey. No aplica a React Native (el survey vive en su propio WebView).
   */
  cspNonce?: string;
  /**
   * `surveyFrontend.sdkVersion` del popup (DD-70): versión de `@magicfeedback/native` asignada
   * al survey en el Admin. Se usa si está en el rango soportado y carga; si no, la empaquetada.
   */
  surveySdkVersion?: string | null;
  /** `init({debug})`, para el log de la versión de survey SDK elegida. */
  debug?: boolean;
  /** Claro/oscuro de la app (DD-241). Sin él mandan los colores del Style. */
  appearance?: Appearance;
}

export interface PopupRenderer {
  /** Preparar recursos si aplica */
  init?(): void;
  /**
   * Traer por adelantado lo que la apertura necesitará, en idle. Opcional: solo lo implementan
   * los renderers cuyo coste de apertura se paga delante del usuario.
   */
  preload?(): void;
  /** Mostrar popup */
  show(
    surveyId: string,
    productId: string,
    actions: PopupActions | undefined,
    emit: (type: DeepdotsEventType, surveyId: string, data?: Record<string, unknown>) => void,
    onClose: () => void,
    env?: string,
    userId?: string,
    style?: PopupStyle,
    sessionId?: string,
    miniService?: string,
    analyticsFeedbackSessionId?: string,
    renderChrome?: boolean,
    options?: PopupRenderOptions,
  ): void;
  /** Ocultar popup */
  hide(): void;
  /**
   * ¿Hay un popup a la vista ahora mismo? Opcional. Con él, el core no da por mostrado un popup
   * que el renderer no va a pintar (porque ya hay otro abierto): ni `popup_shown`, ni SHOWED, ni
   * cooldown gastado. Sin él (renderers del host, RN), el core se comporta como siempre.
   */
  isShowing?(): boolean;
}

/** Renderer que no hace nada (SSR / entornos sin DOM) */
export class NoopPopupRenderer implements PopupRenderer {
  show(): void { /* no-op */ }
  hide(): void { /* no-op */ }
}

/**
 * z-index del contenedor del popup: el máximo de 32 bits (DD-1100). Los chats de terceros
 * (Intercom, Zendesk…) van en 2147483000; con 999999 su burbuja tapaba la X de un popup abajo a
 * la derecha y no se podía cerrar. Con un empate gana el último del DOM, por eso `show()` mueve
 * el contenedor al final del body.
 */
export const POPUP_Z_INDEX = 2147483647;

/** Renderer para navegadores usando la implementación actual basada en renderPopup */
export class BrowserPopupRenderer implements PopupRenderer {
  private container: HTMLElement | null = null;
  private visible = false;

  init(): void {
    if (typeof document === 'undefined') return;
    if (!this.container) {
      this.container = document.createElement('div');
      this.container.id = 'deepdots-popup-container';
      this.container.style.cssText = `
          position: fixed;
          top: 0;
          left: 0;
          width: 100%;
          height: 100%;
          display: none;
          z-index: ${POPUP_Z_INDEX};
          background: rgba(0, 0, 0, 0.5);
          justify-content: center;
          align-items: center;
        `;
    }
    if (!document.body.contains(this.container)) {
      document.body.appendChild(this.container);
    }
  }

  /**
   * Descarga el chunk de `renderPopup` antes de que ningún trigger dispare, para que abrir el
   * popup no empiece por esperar ~238 KB de JS.
   */
  preload(): void {
    schedulePreloadRenderPopup();
  }

  show(
    surveyId: string,
    productId: string,
    actions: PopupActions | undefined,
    emit: (type: DeepdotsEventType, surveyId: string, data?: Record<string, unknown>) => void,
    onClose: () => void,
    env: string = 'production',
    userId?: string,
    style?: PopupStyle,
    sessionId?: string,
    miniService?: string,
    analyticsFeedbackSessionId?: string,
    _renderChrome?: boolean, // solo aplica a RN (WebView); el popup DOM web siempre lleva su chrome
    options?: PopupRenderOptions,
  ): void {
    if (this.visible) return;
    if (!this.container || !document.body.contains(this.container)) this.init();
    if (!this.container) return; // aún sin DOM
    // Al final del body: con el mismo z-index que un widget del host añadido después, gana el último.
    if (document.body.lastElementChild !== this.container) document.body.appendChild(this.container);
    this.visible = true;
    const container = this.container;
    void import('../ui/renderPopup').then(
      ({ renderPopup }) => {
        renderPopup(container, surveyId, productId, actions, emit, onClose, env, userId, style, sessionId, miniService, analyticsFeedbackSessionId, options);
      },
      (error) => {
        // El chunk del popup no llegó (red caída antes de la precarga, CDN que falla). Sin esto
        // el rechazo acababa sin capturar en la página del host y `visible` se quedaba a true:
        // ningún popup más en esta carga. Se libera para que el siguiente trigger lo reintente.
        this.visible = false;
        sdkWarn('[Deepdots] popup renderer failed to load:', error);
      },
    );
  }

  isShowing(): boolean {
    return this.visible;
  }

  hide(): void {
    this.visible = false;
    if (this.container) {
      this.container.style.display = 'none';
      // `renderPopup` abre el contenedor invisible y lo revela al cargar el survey; si se cierra
      // antes de esa revelación, el estado oculto no puede quedarse pegado al contenedor.
      this.container.style.visibility = '';
      this.container.style.pointerEvents = '';
      this.container.innerHTML = '';
    }
  }
}

/** Factoría para obtener renderer por defecto */
export function createDefaultRenderer(): PopupRenderer {
  if (typeof document === 'undefined') {
    // Entorno sin DOM: probar RN primero
    if (isReactNativeEnv()) return createReactNativeRenderer();
    return new NoopPopupRenderer();
  }
  // Si estamos en React Native y hay WebView con document emulado, aún queremos RN renderer
  if (isReactNativeEnv()) return createReactNativeRenderer();
  return new BrowserPopupRenderer();
}
