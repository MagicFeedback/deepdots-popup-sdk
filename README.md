# Deepdots Popup SDK

TypeScript SDK for loading and displaying Deepdots surveys as popups in browser apps.

Package name: `@magicfeedback/popup-sdk`

## What It Does

- Loads popup definitions from the Deepdots API
- Triggers popups by time on page, scroll depth, click, route exit, or host-driven events
- Emits lifecycle events so the host app can track popup activity
- Supports route and language targeting through `segments.path` / `segments.excludedPaths` / `segments.lang`
- Collects analytics (navigation, engagement, messaging, crashes) and sends them to Deepdots
- Falls back to a no-op renderer outside the browser

## Installation

```bash
npm install @magicfeedback/popup-sdk
```

## Recommended Setup

Popup definitions are always managed remotely: the SDK fetches them from the Deepdots API at runtime.

```ts
import { DeepdotsPopups } from '@magicfeedback/popup-sdk';

const popups = new DeepdotsPopups();

popups.init({
  nodeEnv: 'production',
  key: 'YOUR_APP_KEY', // Integrations › Analytics: one key for analytics, popups and contacts
  userId: 'customer-123',
  debug: false,
});

popups.on('popup_shown', (event) => {
  console.log('Popup shown', event);
});

popups.on('survey_completed', (event) => {
  console.log('Survey completed', event);
});

popups.autoLaunch();
```

Notes:

- `nodeEnv: 'production'` uses `https://api.deepdots.com`.
- `nodeEnv: 'development'` uses `https://api-dev.deepdots.com`.
- `userId` is optional, but recommended when popups are targeted per user.
- `autoLaunch()` can be called immediately after `init()`: the SDK waits until the remote popups are loaded.

### React Native

Wrap your app in `DeepdotsProvider` and pass the native modules you have installed. Both are
optional: without `mmkv` the SDK keeps its state in memory (user id, pending analytics and
fatal crashes are lost when the app closes), without `deviceInfo` analytics carry no device data.

```tsx
import * as MMKV from 'react-native-mmkv';            // v2, v3 or v4 (createMMKV)
import DeviceInfo from 'react-native-device-info';
import { DeepdotsProvider, useDeepdots } from '@magicfeedback/popup-sdk/react-native';

export default function App() {
  return (
    <DeepdotsProvider
      config={{ apiKey: 'YOUR_PUBLIC_API_KEY', nodeEnv: 'production' }}
      mmkv={MMKV}
      deviceInfo={DeviceInfo}
    >
      <Root />
    </DeepdotsProvider>
  );
}
```

- `mmkv` takes the `react-native-mmkv` module or an instance you already created. With the
  module the SDK creates its own `deepdots-sdk` instance (`createMMKV()` on v4, `new MMKV()` on
  v2/v3).
- The Provider never loads these modules by itself: Metro cannot resolve a `require` by name at
  runtime, and doing so crashed Release builds at startup (fixed in DD-656).
- Need more control (your own renderer or container)? Use `setupReactNative(sdk, config, deps)`,
  which takes the same `mmkv` / `deviceInfo` plus `appState`, `renderer` and `backgroundTask`.

## Real Use Cases From `examples/`

### 1. Remote website integration

Files:

- `examples/index.html`
- `examples/product.html`
- `examples/demo-sdk.js`

This flow initializes the SDK against the API, auto-launches popups on page load, and logs popup events in the page UI. It is the closest example to a standard website integration.

### 2. Host-driven business event trigger

Files:

- `examples/clients/casino/sdk.js`
- `examples/clients/casino/sdk-trigger-event-example.js`

This flow tracks search behavior in the host app and calls:

```ts
sdk.triggerEvent('search');
```

Use this pattern when popup logic depends on product behavior instead of plain DOM triggers. In the casino demo, the popup is shown after repeated searches with low intent signals.

### 3. Route-exit popup after navigation

Files:

- `examples/index.html`
- `examples/product.html`

Exit triggers are queued when the user leaves a matching route and rendered on the next route after the configured delay. This is useful for "before you go" feedback flows that should appear after navigation, not before it.

### 4. Local sandbox with debug logging

File:

- `examples/demo.html`

Initializes the SDK against the API with `debug: true`, exposes the instance as `window.deepdots`, and logs every lifecycle event on the page. Useful for inspecting triggers, `getUserId()` / `getSessionId()`, and the analytics payload from the console.

## API Essentials

### `init(config)`

Initializes the SDK.

```ts
popups.init({
  apiKey: 'YOUR_PUBLIC_API_KEY',
  userId: 'customer-123',
  nodeEnv: 'production',
  debug: false,
});
```

Config fields:

- `key?: string` — the app key of your Analytics (Integrations › Analytics). One key for
  analytics, popups and contacts: with it you need neither `apiKey` nor `analytics`. The old
  keys still work and, if you pass them too, they win.
- `apiKey?: string` — popup option key (old, prefer `key`)
- `userId?: string`
- `nodeEnv?: 'development' | 'production'`
- `debug?: boolean` — verbose logging
- `logger?: DeepdotsLogger` — replaces `console` for SDK logs
- `trackingEnabled?: boolean` — starts analytics on (default) or off, for consent flows
- `analytics?: { publicKey: string; integration: string }` — (old, prefer `key`) enables the real analytics
  delivery. Without it the analytics channel stays in dry-run: nothing is sent, and the
  payload is only logged when `debug` is on.
- `trackLocalhost?: boolean` — default `false`: on a local dev host (`localhost`, `*.localhost`,
  `127.x.x.x`, `0.0.0.0`, `::1`) the analytics channel stays in dry-run even with `analytics`
  set, so local development does not land in your production project. Popups and surveys work
  the same. Pass `true` to send from localhost (for example to test analytics against DEV).
- `allowAutomatedBrowsers?: boolean` — default `false`: in a crawler (bingbot, Googlebot...) or a
  browser driven by automation (`navigator.webdriver`: Playwright, Selenium, Puppeteer) the SDK
  makes no API call (no popups, no contact, no analytics), so bots never become contacts nor use
  a popup's daily viewer quota. Pass `true` only for your own end-to-end tests. Web only.
- `onFeedbackSession?: (session: { sessionId: string; status: 'open' | 'closed' }) => void` —
  called when an analytics session opens or closes, with the id the Deepdots API stores as
  `sdkSessionId` on the feedback the session becomes. See
  [Linking your backend to a session](#linking-your-backend-to-a-session).
- `geolocation?: boolean` — IP geolocation (country/city) for analytics, default `true`. It
  calls third-party services (`ipapi.co`, then `ipwho.is`, then `ipinfo.io` as fallbacks, 3 s
  timeout each, stopping at the first answer). It only runs when `analytics` is set, tracking
  is enabled and the 30-day cache is missing or expired, at most once per SDK instance. Pass
  `false` to never call those services nor attach country/city.
- `appVersion?: string` — reported in the analytics device context
- `storage?: KeyValueStorage` — persistence override (React Native uses MMKV; the browser
  defaults to `localStorage`)
- `platform?: 'web' | 'android' | 'ios'` — defaults to `'web'`
- `device?: DeviceInfo` — device context override, for hosts where the SDK cannot detect it
- `autoTrack?: { lifecycle?, screens?, scroll?, clicks?, errors? }` — what the SDK detects on
  its own; all `true` by default, set one to `false` to turn it off. When the host calls the
  manual method of a signal (`setScreen`, `onScroll`, `triggerClick`), the SDK stops detecting
  that signal in that instance (logged with `debug`), so an existing integration never counts
  anything twice.
  - `lifecycle` (React Native): the SDK listens to `AppState` itself (`active` → session start,
    `inactive` → send pending data with the current screen, `background` → session end). Calling
    `onForeground` / `onInactive` / `onBackground` yourself as well is harmless: nothing is sent
    twice.
  - `screens` (React Native): screens reported by the React Navigation helper. See
    [React Native: screens, scroll and clicks](#react-native-screens-scroll-and-clicks).
  - `scroll`: scroll depth from `DeepdotsScrollView` / `useDeepdotsScroll` (React Native) or the
    window scroll listener (web).
  - `clicks` (web): the element click listener of `click` triggers.
  - `errors`: uncaught errors — `window` `error` / `unhandledrejection` on web; `ErrorUtils` and,
    under Hermes, promise rejections without `catch` in React Native. `ErrorUtils` handlers
    installed by Sentry, Crashlytics or the app keep receiving everything; for promise
    rejections on Hermes see the note under "Errors" below.
- `screenName?: (route) => string | null` — React Native: renames the screens the navigation
  helper detects (`route` is `{ name, params }`). Return the name to use, for example the path
  configured for the popup on the platform (`route => route.name === 'Cart' ? '/cart' : null`);
  `null` keeps the route name. Not applied to `setScreen`.
- `backgroundTask?: (name) => () => void` — React Native on iOS, **usually not needed**: the
  package ships a tiny native module (`ios/DeepdotsBackgroundTask.m`, linked by autolinking on
  `pod install`) that asks iOS for background time while each analytics request is in flight,
  so the request that closes the session finishes when the app goes to background instead of
  when the user opens it again. Pass your own function only to replace it (for example
  `backgroundTimerTask(BackgroundTimer)` with `react-native-background-timer`). Without either
  (Expo Go, or an app not rebuilt yet), the closing batch is stored and sent on the next launch.
- `contactAttributes?: Record<string, string | number | boolean>`
- `renderChrome?: boolean` — React Native only. Defaults to `true`. When `false`, the survey
  WebView HTML is delivered transparent and edge-to-edge, without the SDK's own card, backdrop,
  or positioning, so the host mounts its own `Modal`/container and controls the styling. This
  avoids a "double modal" when the host already wraps the WebView. The survey stays fully
  functional (message bridge, form, nav buttons, close). No effect on the web DOM popup.
- `cspNonce?: string` — for pages with a strict Content-Security-Policy (`style-src 'nonce-…'`
  without `'unsafe-inline'`). The popup puts it on every `<style>` it injects into `<head>`
  (survey stylesheet, spinner, responsive rules, `surveyCss`, `@font-face`); without it the
  browser blocks them and the survey renders unstyled. Pass the same nonce your CSP header
  uses for that response (in Angular, the `CSP_NONCE` token). Web only.
- `language?: string` — BCP-47 tag (`'en'`, `'en-US'`, …) used for popup language
  segmentation (`segments.lang`) and for the analytics context. If omitted it is
  auto-detected from `navigator.language`, falling back to the `Intl` locale (which is
  what makes it work in React Native, where `navigator.language` does not exist). If no
  source resolves a language, popups with `segments.lang` cannot be filtered and are shown. It
  is also the starting language for the popup's own texts (see below).

### React Native: screens, scroll and clicks

In React Native there is no `window.location`, no History API and no DOM, so the SDK takes the
current screen, the scroll depth and the clicks from the app:

```tsx
import { createNavigationContainerRef, NavigationContainer } from '@react-navigation/native';
import { DeepdotsScrollView, useDeepdotsNavigation, useDeepdots } from '@magicfeedback/popup-sdk/react-native';

const navigationRef = createNavigationContainerRef();

function Navigation() {
  useDeepdotsNavigation(navigationRef); // screens: no setScreen calls
  return <NavigationContainer ref={navigationRef}>{/* … */}</NavigationContainer>;
}

function Article() {
  const dd = useDeepdots();
  return (
    <DeepdotsScrollView>{/* same props as ScrollView; feeds `scroll` triggers */}
      <Button title="Buy" onPress={() => dd.triggerClick('buy-button')} />
    </DeepdotsScrollView>
  );
}
```

- **Screens.** `useDeepdotsNavigation(ref)` (or `dd.trackNavigation(ref)` with the main entry,
  which returns the function that stops it) follows every route change of the
  `NavigationContainer`. The current screen sends `page_view`, and it is the route the SDK uses
  for `segments.path`, `segments.excludedPaths` and the `exit` trigger: leaving a screen queues
  its exit popups for the next one, as on web. The screen path is the route name with a leading
  `/` (`Cart` → `/Cart`), so either configure the popup with that path or map routes with
  `init({ screenName })`. `setScreen(name)` does the same by hand. Before any screen is known,
  path segments do not block a popup (the previous behaviour).
- **Scroll.** `DeepdotsScrollView` is a `ScrollView` that reports how far the content was
  scrolled; for a `FlatList` or `SectionList`, pass `onScroll={useDeepdotsScroll()}`. Or call
  `dd.onScroll(percentage)` yourself. Each `scroll` popup fires at most once per screen.
- **Clicks.** Call `dd.triggerClick(id)` in the `onPress` of the element; it shows the popups
  whose `click` trigger has that id. On web it also works, and turns off the DOM click listener.
- **Errors.** With Hermes (the default engine), promise rejections without `catch` are captured
  like web's `unhandledrejection`. Hermes accepts only ONE rejection tracker, cannot tell what
  the previous one was, and since React Native 0.89 freezes `HermesInternal`, so the SDK cannot
  wrap it. The SDK installs its own tracker in `init()` (only with `autoTrack.errors` on) and,
  in development, restores React Native's red "Uncaught (in promise)" warning. This means a
  tracker installed behind the SDK's back, before or after `init()` (for example by Sentry's or
  Crashlytics' own setup), is not chained: one replaces the other. If your app needs its own
  tracker, register it through the SDK and both receive every rejection:

  ```ts
  import { enablePromiseRejectionTracking } from '@magicfeedback/popup-sdk';

  enablePromiseRejectionTracking({
    allRejections: true,
    onUnhandled: (id, error) => myReporter.captureException(error),
    onHandled: (id) => {},
  });
  ```

  It takes the same options as `HermesInternal.enablePromiseRejectionTracker`, works before or
  after `init()`, and returns `false` where there is nothing to register (web, JSC). A reporter
  that installs its tracker by itself and does not let you pass it through must be told not to
  (most have an option for it), or the SDK must be started with `autoTrack: { errors: false }`
  so the SDK leaves the tracker alone. With JSC they are not captured, as before.

These run without `autoLaunch()`, as `setPath` / `onScroll` / `triggerClick` do in the native
SDK. With the main entry (`import { DeepdotsPopups } from '@magicfeedback/popup-sdk'`) the
components and hooks take the SDK instance as a prop / argument
(`<DeepdotsScrollView sdk={dd}>`, `useDeepdotsNavigation(ref, dd)`).

### Popup texts and language

The survey content (questions, placeholders, Yes/No labels) is localized by
`@magicfeedback/native` using the language configured for the integration. The texts the SDK
itself renders around it — the footer buttons, the progress counter, the follow-up badge, the
aria-labels and the error hints — are resolved in this order:

1. `actions.*.label` from the popup definition, whenever the platform configures it.
2. The survey's own language (`formData.lang[0]`), applied as soon as the survey loads. A
   Danish survey therefore gets a Danish footer with no extra configuration.
3. The `language` passed to `init()` (or auto-detected), used until the survey loads.
4. English.

Built-in languages — the 11 a survey can be authored in, plus `zh-CN`:

| | | |
|---|---|---|
| `en` English | `da` Danish | `fi` Finnish |
| `no` Norwegian (incl. `nb`/`nn`) | `es` Spanish | `sv` Swedish |
| `ar` Arabic | `bn` Bengali | `de` German |
| `pt` Portuguese | `fr` French | `zh-CN` Chinese (incl. plain `zh`) |

Region and case are ignored, so `da`, `da-DK` and `da_DK` all resolve to Danish, and `pt-BR`
and `pt-PT` share one set; any other language falls back to English. `SUPPORTED_LANGUAGES` and
`getLabels()` are exported if you need to inspect them.

Right-to-left: for Arabic the SDK stamps `dir="rtl"` on the popup container, so the header,
footer and progress bar mirror along with the survey content (which `@magicfeedback/native`
flips on its own since 2.2.22). The direction follows the same resolution chain as the texts,
and is always set explicitly — `ltr` included — so the popup never inherits the direction of
the host page.

### Deferred opening (no loading spinner)

The popup is not shown while the survey loads. Its chrome is mounted invisible, the survey is
fetched, and the popup is revealed once the questions and their images are painted, so it appears
complete instead of opening on a spinner. If loading takes longer than `REVEAL_TIMEOUT_MS`
(1200 ms, exported) the popup opens anyway with the spinner, so a bad network delays the opening
but never prevents it. This is automatic on both the web DOM popup and the React Native WebView.

In React Native, the WebView pays for its own startup and for the survey bundle on top of the
fetch, so the renderer also tells the host when the survey is painted:

```tsx
const renderer = new ReactNativePopupRenderer({
  onShow: (p) => setSurvey({ ...p, ready: false }),
  onReady: () => setSurvey((s) => (s ? { ...s, ready: true } : s)),
  onHide: () => setSurvey(null),
});

// The WebView must be mounted (and merely invisible) for the survey to start loading.
// `<Modal visible={survey.ready}>` would NOT work: React Native does not mount the children of
// a closed Modal, so the WebView would never load and `onReady` would never fire.
{survey ? (
  <View style={[StyleSheet.absoluteFill, { opacity: survey.ready ? 1 : 0 }]}
        pointerEvents={survey.ready ? 'auto' : 'none'}>
    <WebView source={{ html: survey.html }}
             onMessage={(e) => renderer.handleMessage(e.nativeEvent.data)} />
  </View>
) : null}
```

`onReady` is optional: a host that opens its container on `onShow` still never shows the spinner,
because the HTML reveals itself; the container just appears a few hundred ms before the card.

### Survey version (latest or pinned in the Admin)

Each popup draws its survey with the survey version assigned to it in the Admin (*Survey frontend version*: latest or pinned), like the survey page does. The API sends it per popup as `surveyFrontend.sdkVersion`, the `@magicfeedback/native` version that survey release was built with.

- Supported versions: `SUPPORTED_SURVEY_SDK_VERSIONS` (now 2.2.38, 2.2.39, 2.2.44, 2.2.47, 2.2.48), the ones whose survey CSS this SDK vendors (`src/assets/survey-css/<v>.css`, scoped to `.deepdots-popup` like `style.css`). JS and CSS follow the version together.
- DOM popup: the browser bundle of that exact version comes from jsDelivr (then unpkg); its CSS ships inside this SDK as a lazy chunk. React Native's WebView loads both from the CDN (the CSS from this package's `dist/assets/assets/survey-css`).
- Missing (older API, survey release without `sdkVersion`), unsupported, or failing to load (no network, a CSP without `cdn.jsdelivr.net`/`unpkg.com` in `script-src`): the bundled JS and CSS (`BUNDLED_SURVEY_SDK_VERSION`), as before. Never one version's JS with another's CSS.
- With `debug: true` the choice is logged (`[Deepdots] survey SDK 2.2.38 (assigned)`); an invalid version or a load failure is always logged as a warning (unsupported is debug-only: it is normal for older survey versions). The popup element carries it in `data-survey-sdk`.
- Adding a version: `node scripts/vendor-survey-css.mjs --src <readable magicfeedback-default.css> --version <v> --out src/assets/survey-css/<v>.css`, then add it to `SUPPORTED_SURVEY_SDK_VERSIONS` and `src/ui/surveyCss.ts` (a test checks the three match). The release gate then tests it: `apps/test-app/e2e/survey-sdk.spec.ts` opens a popup with each listed version (`?surveySdk=<v>`) and checks its JS, its CSS and that the survey draws and answers.

### Focus on text questions

When the first question of a page is a text field (text, long text, email or number), the cursor
is placed in it so the user can start typing:

- **When the popup opens:** only on devices with a mouse or trackpad (`pointer: fine`). On touch
  devices it does nothing, so the keyboard never pops up over a popup the user has not touched.
- **After Start, Next or Back:** on every device, since the user has just tapped.

Only the first question counts: if the page starts with a rating and the text field comes after
it, nothing is focused. The focus is never taken away from a field of the host page.

The focus itself comes from `@magicfeedback/native` (its `autofocus` option, which the popup sets
to `'navigation'`, and `focusFirstQuestion()` when the popup is revealed). Versions of
`@magicfeedback/native` without that option simply ignore it.

In React Native on iOS, the WebView ignores focus set from JavaScript unless the keyboard is
allowed to open without a direct tap. `DeepdotsProvider` already does this; if you mount the
WebView yourself, add `keyboardDisplayRequiresUserAction={false}` to it.

### `autoLaunch()`

Starts the triggers derived from the popup definitions loaded during `init()`.

```ts
popups.autoLaunch();
```

### `triggerEvent(eventName)`

Shows the first eligible popup whose definition contains:

```ts
triggers: [{ type: 'event', value: eventName }]
```

Example:

```ts
popups.triggerEvent('search');
```

It can be called right after `init()`: if the popup definitions are still loading, the event is kept and evaluated as soon as they arrive (the same applies to `triggerSurvey`).

### `triggerSurvey(surveyId, popupId?)`

Opens a specific survey directly, bypassing trigger evaluation.

```ts
popups.triggerSurvey('survey-home-001');
```

### `markSurveyAnswered(surveyId)`

Marks a survey as answered so cooldown rules like `{ answered: 'COMPLETED', cooldownDays: 30 }` start applying.

```ts
popups.markSurveyAnswered('survey-home-001');
```

### `on(eventType, listener)` / `off(eventType, listener)`

Subscribe or unsubscribe from SDK events.

```ts
const onShown = (event) => console.log(event);

popups.on('popup_shown', onShown);
popups.off('popup_shown', onShown);
```

## Analytics & Tracking

Beyond popups, the SDK collects analytics and sends it to Deepdots, linked by a persistent
anonymous `user_id`. Navigation (`page_view`), active time (`user_engagement`), device context,
session start/end and unhandled errors are automatic. The rest is instrumented by the host:

| Method | What it records |
|---|---|
| `track(name, params?)` | Any custom event |
| `trackMessage(stage, options)` | Message funnel — push / in-app notifications |
| `trackSearch(query, resultsCount, params?)` | Searches, with `has_results` derived |
| `trackFunnelStep(funnel, step, taskId, params?)` | A funnel step, correlated by `taskId` |
| `trackFindabilityFriction(topic, params?)` | Friction signal |
| `trackMeaningfulInteraction(interactionType, params?)` | A meaningful interaction, grouped by `interaction_type` |
| `enterMiniService(name, entryPointType?)` / `exitMiniService(name)` | A task flow with a start and an end — [not a page](#mini-services--enterminiservicename-entrypointtype--exitminiservicename) |
| `setUserAttributes(map)` / `setMetric(key, value)` | Breakdown dimensions / measurable values |
| `setUserId(userId?)` | Login, logout or account switch |
| `endSession()` | Closes the session explicitly |
| `onForeground()` / `onInactive()` / `onBackground()` | React Native lifecycle. Not needed: the SDK listens to `AppState` itself (`autoTrack.lifecycle`). Calling them as well does not send anything twice |
| `setTrackingEnabled(enabled)` | Kill switch (consent) |
| `reportError(error, options?)` | A handled error |
| `previewAnalytics()` / `flushAnalytics()` | Inspect the pending payload / send it now |
| `getFeedbackSessionId()` / `init({ onFeedbackSession })` | The id of the feedback the current session becomes |

### What the SDK sends with tracking off

With `trackingEnabled: false` (in `init`) or after `setTrackingEnabled(false)`:

- No user id and no session id.
- No analytics events and no crash events.
- No geolocation.
- The anonymous id the SDK stored on the device is deleted. Turning tracking on again creates a new one.
- `metadata` you pass to the survey is always sent with the response.

To run an anonymous popup: set `trackingEnabled: false`, keep geolocation off, and put no identity (`userId`, email, name) in `metadata`.

### Linking your backend to a session

Every analytics session becomes one feedback in Deepdots, and the API stores the session's id
on it as `sdkSessionId`. Send that id to your backend and it can find the feedback
(`GET /feedbacks?filter={"where":{"sdkSessionId":"<id>"}}`) and add data to it later, such as
the push deliveries the app never sees. A session keeps that one feedback even when it closes
again (the app retries a closing batch whose response it lost, or a late batch lands after the
close): the API updates the feedback instead of creating another one.

```ts
popups.init({
  apiKey: 'YOUR_PUBLIC_API_KEY',
  analytics: { publicKey: 'YOUR_PUBLIC_API_KEY', integration: 'YOUR_INTEGRATION_ID' },
  onFeedbackSession: ({ sessionId, status }) => {
    // 'open': first batch accepted. 'closed': the feedback exists within seconds.
    myBackend.reportSession(sessionId, status);
  },
});
```

- `open` comes when the API accepts the session's first batch, `closed` when it accepts the
  closing one (`completed: true`). A session whose only batch is the closing one reports just
  `closed`.
- `closed` does not come when the page unloads before the closing request returns, for a
  session dropped after 30 minutes hidden, nor when the closing request fails (network error,
  5xx): its events are re-sent with the next session and the API closes the old record itself,
  later. In all three cases the id already came with `open`.
- Key what you store by `sessionId`, not by arrival order: the closing request and the next
  session's first one go out in parallel, so the new session's `open` can arrive before the
  previous one's `closed`.
- `getFeedbackSessionId()` returns the open session's id, or `null` before its first batch is
  accepted and after it closes.
- This is not `getSessionId()`, the SDK's own session id. That one travels in the metadata as
  `deepdots_session_id`, and the feedback can't be looked up by it.

### Messaging — `trackMessage(stage, options)`

Records one stage of a notification funnel. The SDK cannot observe the host's notification
system, so all three stages are instrumented by the host:

```ts
popups.trackMessage('delivered', {
  id: 'msg-42',              // same id across the three stages
  title: 'Summer sale',
  channel: 'push',           // 'push' | 'in_app'
  campaign: 'summer_sale',   // optional
});

popups.trackMessage('clicked', { id: 'msg-42', title: 'Summer sale', channel: 'push' });

popups.trackMessage('converted', {
  id: 'msg-42', title: 'Summer sale', channel: 'push',
  value: 49.9, currency: 'EUR',   // optional
});
```

Rules to follow when instrumenting it:

- **Send the three stages.** `delivered` is the denominator of CTR and conversion rate. Without
  it those metrics cannot be computed. Send it when the message reaches the device, before the
  user opens it — for in-app messages, when it is rendered.
- **The same `message_id` across the three stages.** It is what correlates the funnel. It must be
  unique per send, not per campaign.
- **One `message_id` = one channel.** If a campaign goes out as a push *and* as an in-app
  message, use two different `message_id` values sharing the same `campaign`.
- **One call per stage.** If your click handler can run through two paths (opening the
  notification plus a deep link), make sure only one of them emits `clicked`.

Since **1.2.0** the SDK discards events that break these rules instead of forwarding them, and
warns on the console:

```
[DeepdotsPopups] trackMessage discarded (channel_conflict): message_id "msg-42" was already reported on channel "push"; discarding "in_app"
```

| Rule | What is discarded | `reason` |
|---|---|---|
| `channel` must be `push` or `in_app` | any other value | `invalid_channel` |
| Each `(message_id, stage)` is sent once | the 2nd call to the same stage of the same message | `duplicate_stage` |
| A `message_id` keeps its channel | events on a channel other than the first one seen | `channel_conflict` |

These checks last for the session and are per device, and they cap at 500 tracked `message_id`
values (oldest evicted first). A rejected event does not consume state: after a
`channel_conflict` on `in_app`, the same stage on the correct channel is still sent.

> **`delivered` on push has a structural limit.** On the device it is only observable if the app
> process receives the notification: a *data* push on Android, a `UNNotificationServiceExtension`
> with `mutable-content` on iOS. Notifications arriving while the app is killed, or with
> restricted permissions, will not fire it — so a client-side `delivered` count sits below the
> real one. For a reliable denominator, take `delivered` from your sending provider.

### Mini-services — `enterMiniService(name, entryPointType?)` / `exitMiniService(name)`

A mini-service is a **self-contained task inside the app, with a start and an end**: a booking,
a checkout, an onboarding, a form the user fills in. Deepdots treats it as a flow. It reports
completion and drop-off per mini-service, draws it in the session journey as a lane between
where it was entered and where it was left, and tags every event emitted while it is active
with `mini_service`.

```ts
popups.enterMiniService('checkout', 'cart_button'); // the user starts the task
// ...
popups.exitMiniService('checkout');                 // and finishes it
```

- Enter it when the task starts and exit it when the task is done. One still open when the
  session closes is exited by the SDK.
- `entryPointType` is optional and says where the user started it from (a banner, a menu, a
  deep link). It is sent as `entry_point_type`.

**A mini-service is not a page, a section or an area of the app.** Navigation is already
recorded as `page_view`, with the screen and how long the user stayed on it, and time per area
comes from grouping those page views by screen. Opening a mini-service for every section turns
each navigation into an abandoned flow: a move from `/feedback` to `/explorer` reads as
*"entered the explorer mini-service and never completed it"*, the journey loses the edge
between the two pages, and every section counts as drop-off.

## Supported Trigger Types

Popup definitions use these trigger types:

- `time_on_page`: shows after N seconds on the page
- `scroll`: shows after reaching a scroll percentage (React Native: `DeepdotsScrollView` or
  `onScroll(percentage)`)
- `click`: shows after clicking the element with the given DOM id, or when the host calls
  `triggerClick(id)` (React Native)
- `exit`: shows after leaving a matching route and waiting N seconds on the destination route
- `event`: shows when the host app calls `triggerEvent(name)`

## Popup Definition Shape

The API returns popup definitions with this structure. `triggers` is an array, `time_on_page`
values are in seconds, and `segments.path` / `segments.excludedPaths` accept full URLs, path
fragments such as `/pricing`, or hash routes such as `/#/home`:

```ts
interface PopupDefinition {
  id: string;
  title: string;
  message: string;
  triggers: Array<{
    type: 'time_on_page' | 'scroll' | 'exit' | 'click' | 'event';
    value: number | string;
  }>;
  cooldown?: Array<{
    answered: 'SHOWED' | 'PARTIAL' | 'COMPLETED';
    cooldownDays: number;
  }>;
  actions?: {
    accept?: {
      label: string;
      surveyId: string;
    };
    start?: {
      label: string;
    };
    back?: {
      label: string;
    };
    complete?: {
      label: string;
      surveyId: string;
      autoCompleteParams: Record<string, unknown>;
      cooldownDays?: number;
    };
    decline?: {
      label: string;
      cooldownDays?: number;
    };
  };
  surveyId: string;
  productId: string;
  style?: {
    theme: 'light' | 'dark';
    position: 'top' | 'bottom' | 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left' | 'center';
    size?: 'small' | 'regular'; // card up to 360px / 600px (default regular)
    blockPage?: boolean;        // backdrop + keeps the clicks; center always blocks (default false)
    imageUrl: string | null;
    font?: {
      family: string;   // clean family name, not a stack
      url?: string;     // woff2/ttf/otf, turned into an @font-face
    };
  };
  segments?: {
    path?: string[];          // routes where it can be shown (empty/absent = all routes)
    excludedPaths?: string[]; // routes where it must NOT be shown; wins over `path`
    lang?: string[];
    [key: string]: unknown;
  };
}
```

## Events

The SDK emits:

- `popup_shown`
- `popup_clicked`
- `survey_completed`
- `survey_error`

With analytics configured (`init({ analytics })`) and tracking on, `popup_shown` and `survey_completed` are also sent to analytics as `deepdots_survey_shown` and `deepdots_survey_completed` (`survey_id`, `popup_id`), so App Analytics can compute survey participation (completed / shown). They are sent only when the popup is really painted (not when another popup is already open).

Payload:

```ts
interface DeepdotsEvent {
  type: 'popup_shown' | 'popup_clicked' | 'survey_completed' | 'survey_error';
  surveyId: string;
  timestamp: number;
  data?: Record<string, unknown>;
}
```

`data` often contains values such as:

- `popupId`
- `action`
- `userId`

`popup_clicked` means the user did something in the popup. On the web, `data.action` is one of `start_survey`, `manual_send`, `back`, `complete`, `close_icon`, or `partial` (the user answered a page and moved on; this one also marks the popup as `PARTIAL` in the backend). Loading the survey, the start of a submit, and validation or submit errors are not interactions and do not emit it. In React Native the bridge emits it once per popup, with `action: 'partial'`, on the first real interaction (sending an answer or going back).

`survey_error` means a page of the survey could not be sent and the popup is showing its generic error message. `data` is `{reason, message}`:

- `reason: 'send_failed'`: the API did not save the answers (HTTP error or network).
- `reason: 'no_page'`: the survey lost track of its current page.
- `reason: 'unknown'`: any other error from the survey renderer. `message` has its text, cut to 300 characters.

An empty required question is not an error and does not emit it. `survey_error` is not an interaction, so it does not mark the popup as `PARTIAL`. With tracking enabled it is also sent to analytics as `deepdots_survey_error` (`survey_id`, `popup_id`, `reason`, `message`). The texts shown in the popup do not change.

## Important Behavior Notes

- `segments.path`, `segments.excludedPaths`, and `segments.lang` are the segments currently evaluated by the SDK runtime. If no language can be resolved, popups with `segments.lang` are shown rather than filtered out.
- `segments.excludedPaths` wins over `segments.path`, and applies on its own when `path` is absent. So `{ "path": ["/"], "excludedPaths": ["/cart"] }` means "everywhere except the cart", and `{ "excludedPaths": ["/cart"] }` means the same thing. Both lists use the same matching rules, which includes the substring match for entries starting with `/` — an entry such as `/cart` also excludes `/cart-recovery`, and `/` on its own would exclude every route.
- For a deferred `exit` popup, `segments.excludedPaths` is checked twice: on the route the popup was queued from, and again on the destination route where it would be painted. `segments.path` is only checked on the first one, because the destination route is different by definition.
- `exit` triggers work across anchor navigation, hash navigation, `history.pushState()`, and `history.replaceState()`. In React Native they follow screen changes (`setScreen` or the navigation helper).
- Pending `exit` popups are stored in `sessionStorage` until they are shown or discarded (in memory in React Native).
- The default browser renderer uses Deepdots forms and applies button labels from `actions.accept`, `actions.start`, `actions.back`, and `actions.complete`.
- `title`, `message`, and `style` belong to the popup definition contract, but the current browser renderer focuses on the embedded form and does not render those fields as standalone popup copy/layout controls.
- `actions.decline` is accepted in the definition shape, but the current browser renderer does not render a dedicated decline button or enforce `decline.cooldownDays`.
- In browser mode, the default renderer creates a single `#deepdots-popup-container` on `document.body` and injects the popup and survey stylesheets into `<head>` (bundled with the SDK, no external request). With a custom renderer (`setRenderer`) the SDK adds no container of its own.

## Running The Examples Locally

```bash
npm install
npm run build
python3 -m http.server 4173
```

Then open:

- `http://localhost:4173/examples/index.html`
- `http://localhost:4173/examples/product.html`
- `http://localhost:4173/examples/demo.html`
- `http://localhost:4173/examples/clients/casino/index.html`

Using a local HTTP server is recommended. Some browser module imports and navigation flows do not behave correctly when opening the files directly with `file://`.

## Development

```bash
npm run build
npm run build:watch
npm run lint
npm test
npm run release:check   # the pull request release gate, locally
```

## Versioning & supported versions

Releases follow semver and are published only by CI, each with release notes, a `vX.Y.Z` tag,
a compatibility manifest (`release/compatibility.json`) and the exact tested tarball attached to
its GitHub Release. Which versions get fixes, and for how long: [docs/VERSIONING.md](docs/VERSIONING.md).

## License

MIT
