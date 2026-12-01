/**
 * Entry de React Native: `@magicfeedback/popup-sdk/react-native`.
 *
 * El cliente solo envuelve su app:
 *   <DeepdotsProvider config={{ apiKey, nodeEnv }}>...</DeepdotsProvider>
 * y el SDK hace TODO (storage persistente, device info, platform, lifecycle/engagement,
 * y render de surveys en WebView). Sin pegar nada en su proyecto.
 *
 * Peer deps: react, react-native, react-native-webview. Opcionales, los pasa el host como props
 * (`mmkv`, `deviceInfo`): react-native-mmkv (persistencia), react-native-device-info (device info).
 * No se cargan solos: Metro no resuelve `require(nombre)` en runtime (DD-656).
 */
import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { AppState, Modal, NativeModules, Platform, View } from 'react-native';
import { WebView } from 'react-native-webview';

import { DeepdotsPopups } from '../core/deepdots-popups';
import { ReactNativePopupRenderer, type ReactNativeSurveyPayload } from '../platform/react-native-renderer';
import {
  setupReactNative,
  resolveMmkv,
  resolveDeviceInfo,
  type MmkvInput,
  type DeviceInfoLike,
} from './setup';
import type { BackgroundTaskRunner } from '../analytics/background-task';
import { registerReactNativeDefaults } from '../platform/react-native-defaults';

// Igual que la entrada principal en RN (`index.native.ts`): el módulo nativo de background
// (iOS) y las promesas rechazadas sin `catch` (Hermes) los usa el SDK sin que el host haga nada.
registerReactNativeDefaults({ AppState, NativeModules, Platform });
import type { DeepdotsInitParams } from '../types';

const sdk = new DeepdotsPopups();
const DeepdotsContext = createContext<DeepdotsPopups>(sdk);

/** Acceso al SDK desde cualquier componente: `const dd = useDeepdots()`. */
export const useDeepdots = (): DeepdotsPopups => useContext(DeepdotsContext);

export interface DeepdotsProviderProps {
  config: DeepdotsInitParams;
  children?: React.ReactNode;
  /**
   * `react-native-mmkv` para guardar user id, cola de crashes y analytics pendiente entre
   * arranques: el módulo (`import * as MMKV from 'react-native-mmkv'`, v2 a v4) o una instancia
   * ya creada. Sin él, el storage es en memoria (se pierde al cerrar la app).
   *
   * El SDK ya no hace `require('react-native-mmkv')` por su cuenta (DD-656): Metro no resuelve un
   * require por nombre en tiempo de ejecución y en builds Release mataba la app al arrancar.
   */
  mmkv?: MmkvInput | null;
  /** `react-native-device-info` (`import DeviceInfo from 'react-native-device-info'`). Opcional. */
  deviceInfo?: DeviceInfoLike | { default?: DeviceInfoLike } | null;
  /** Background task nativa para los envíos (iOS). Igual que en `setupReactNative`. */
  backgroundTask?: BackgroundTaskRunner | null;
}

export function DeepdotsProvider({
  config,
  children,
  mmkv: mmkvInput,
  deviceInfo: deviceInfoInput,
  backgroundTask,
}: DeepdotsProviderProps) {
  const [survey, setSurvey] = useState<ReactNativeSurveyPayload | null>(null);
  const rendererRef = useRef<ReactNativePopupRenderer | null>(null);

  useEffect(() => {
    const renderer = new ReactNativePopupRenderer({
      onShow: (p) => setSurvey(p),
      onHide: () => setSurvey(null),
    });
    rendererRef.current = renderer;

    const mmkv = resolveMmkv(mmkvInput);
    const deviceInfo = resolveDeviceInfo(deviceInfoInput);

    const dispose = setupReactNative(sdk, config, {
      mmkv,
      deviceInfo,
      appState: AppState,
      platform: Platform.OS === 'ios' ? 'ios' : 'android',
      renderer,
      backgroundTask: backgroundTask ?? null,
    });
    return dispose;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <DeepdotsContext.Provider value={sdk}>
      {children}
      {survey ? (
        // El Modal se abre en cuanto hay popup, y es el HTML del WebView el que se revela solo
        // cuando el survey está pintado (apertura diferida): con el Modal transparente, hasta ese
        // momento no se ve nada, ni velo ni spinner. No se difiere el Modal con `onReady` porque
        // React Native no monta los hijos de un Modal cerrado: el WebView no llegaría a cargar y
        // el aviso no llegaría nunca. El host que quiera diferir su contenedor debe montar el
        // WebView invisible (ver el ejemplo de `ReactNativePopupRenderer`).
        <Modal visible transparent animationType="slide">
          <View style={{ flex: 1 }}>
            <WebView
              style={{ flex: 1 }}
              originWhitelist={['*']}
              javaScriptEnabled
              // El survey enfoca la pregunta de texto al pasar de página; en iOS el WebView
              // ignora ese foco (no abre el teclado) si no se desactiva esto.
              keyboardDisplayRequiresUserAction={false}
              source={{ html: survey.html, baseUrl: 'https://sdk.deepdots.com/' }}
              onMessage={(e: { nativeEvent: { data: string } }) =>
                rendererRef.current?.handleMessage(e.nativeEvent.data)
              }
            />
          </View>
        </Modal>
      ) : null}
    </DeepdotsContext.Provider>
  );
}

export { setupReactNative, resolveMmkv, resolveDeviceInfo } from './setup';
export type { MmkvInput, MmkvLike, DeviceInfoLike, ReactNativeSetupDeps } from './setup';
export { ReactNativePopupRenderer } from '../platform/react-native-renderer';
