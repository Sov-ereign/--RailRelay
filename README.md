# RailRelay

React and Capacitor journey monitor for multi-leg Indian Railways trips, live train delay tracking, connection risk estimates, alternative train suggestions, smart notifications, AI travel briefings, and an AWS-ready serverless backend.

## Run locally

```sh
npm install
npm run dev
```

The frontend is served at the Vite URL (`http://localhost:5173/`). Run `npm run server` in another terminal to enable the API backend at `http://localhost:4000` (configure keys in `.env` based on [`.env.example`](.env.example)).

## Deploy the frontend to Vercel

Import this repository in Vercel with the repository root as the project root. `vercel.json` configures the Vite production build, `dist` output, and SPA fallback. Vercel builds use root-relative asset URLs; Capacitor builds continue using relative URLs.

For live train, weather, and assistant data, deploy the API separately and set `VITE_API_BASE_URL` in the Vercel project's Production and Preview environment variables to that backend's HTTPS origin (for example, `https://api.example.com`, with no trailing slash). Add the Vercel deployment origin(s) to the backend's `CORS_ORIGINS`, then redeploy the frontend after changing its environment variable. Keep `RAILRADAR_API_KEY`, `GEMINI_API_KEY`, and AWS credentials in the backend only; Vite environment values are included in the browser bundle. Open-Meteo weather requests do not need a key.

## Project layout

- Frontend source lives at the repository root (`index.html`, `src.jsx`) and in `ui/` (`components/`, `domain/`, `hooks/`, `platform/`, `services/`).
- Backend API, RailRadar client, and DynamoDB/SNS storage adapters live in `backend/` (`server.js`, `railradar.js`, `aws.js`).
- AWS SAM infrastructure template and Lambda handlers live in `aws/` (`template.yaml`, `monitor.mjs`, `api.mjs`).
- Journey state, monitoring preference, notification rules, and history are persisted locally in browser `localStorage` (or Capacitor `Preferences` on device) and synced to the backend (`DynamoDB` when configured, or in-memory fallback for local dev).

## Dynamic journeys & live delay tracking

The dashboard starts with no static demo trip. On **My journey**, you can:
- **Track a train right now:** enter a supported RailRadar train identifier to pull its live route, stops, platform, delay, next halt, and ETA.
- **Open journey planner:** search origin and destination stations (`CODE · Station name`), compare direct and multi-leg connecting itineraries, and save one to the dashboard.
- **Enter manually:** build or edit legs with custom station names, times, and transfer buffers.

When monitoring is active (`MONITORING` toggle in the header), the dashboard polls `GET /api/status` every 5 minutes while visible (and on return to the foreground) with a 3-minute backend cache to conserve RailRadar's 500/month free-tier quota. Delays and platforms automatically recalculate connection risk and update the chronological **Journey timeline**.

## Risk estimate & alternative trains

- Risk (`LOW`, `MODERATE`, `HIGH RISK`, `MISSED`) is estimated from scheduled change time, live reported delay, and your personal transfer buffer across all connecting legs.
- `GET /api/alternatives` queries RailRadar `/trains/between/:from/:to` (cached 10 minutes), filters for catchable departures after your expected arrival (or next day via `nextDay=1`), ranks options by buffer fit, and lets you switch your connecting leg in one click.

## Smart notifications, FCM push & AI travel assistant

- **Smart notifications (`NotificationCenter`):** tracks per-connection risk baselines with a 700ms debounce and 10-minute cooldown deduplication to emit escalations, recoveries, and `+10m` delay-surge alerts across in-app toasts, Web/Capacitor local notifications, Android FCM push notifications, and optional AWS SNS SMS/topic delivery.
- **Secure FCM push & device auth:** mobile/web clients register via `POST /api/devices/register` (receiving a server-generated `deviceId` and 256-bit `deviceSecret` stored only as a salted `scrypt` hash on the backend) and authenticate journey/alert/push mutations with `X-Device-Id` and `Authorization: Bearer <deviceSecret>`. The backend sends FCM HTTP v1 pushes using server-side Firebase service-account credentials (`FIREBASE_SERVICE_ACCOUNT_JSON` or `FIREBASE_SERVICE_ACCOUNT_PATH`), maps alerts to Android notification channels (`railrelay_risk_critical` / `railrelay_risk_updates`), deduplicates across monitor cycles, and cleans up `UNREGISTERED` / `SENDER_ID_MISMATCH` tokens automatically. Keep `android/app/google-services.json` and Firebase Admin credentials out of Git and out of `VITE_*` variables.
- **AI Travel Assistant & alert summaries (`POST /api/assistant`):** provides live **Journey brief** and **Alert summary** digests plus interactive Q&A (including `+Nm` delay what-if scenarios). Works out of the box with a local rule-based engine and upgrades to Gemini (`gemini-4-hydrogen` via the Interactions API) when `GEMINI_API_KEY` is set.

## AWS serverless architecture (EventBridge, Lambda, DynamoDB, SNS)

`aws/template.yaml` defines the production AWS SAM stack:
- **EventBridge (`TrainWatchSchedule`):** triggers `MonitorFunction` periodically (`rate(15 minutes)` by default, configurable via `MonitorScheduleExpression`).
- **Lambda (`MonitorFunction` & `ApiFunction`):** `aws/monitor.mjs` executes `runMonitorCycle` to check active journeys, recalculate delays and connection risk, and store snapshots; `aws/api.mjs` wraps the Express API for API Gateway HTTP API.
- **DynamoDB (`RailRelayTable`):** single-table store (`PK`/`SK` + `GSI1` + TTL) for journeys (`META`), latest status snapshots (`STATUS#LATEST`), and alerts (`ALERT#...`).
- **SNS (`RailRelayAlertsTopic` + SMS):** sends transactional SMS to passengers' E.164 phone numbers and/or publishes alerts to topic/email subscribers.

Available backend routes include `GET /api/health`, `GET /api/status`, `GET /api/alternatives`, `GET /api/weather`, `GET/POST/PUT /api/journeys`, `GET /api/journeys/:id/status`, `GET/POST /api/alerts`, `POST /api/monitor/run`, and `POST /api/assistant`.

### Deploying the AWS stack

```sh
sam build -t aws/template.yaml
sam deploy --guided
```

Provide `RailRadarApiKey` (and optionally `GeminiApiKey`, `AlertEmail`, and `MonitorScheduleExpression`), then point `VITE_API_BASE_URL` to the stack's `ApiUrl` output. Open-Meteo requires no key. To run the local Express server against deployed AWS resources, set `AWS_REGION`, `DYNAMODB_TABLE`, `SNS_TOPIC_ARN`, and `SNS_SMS_ENABLED=true` in `.env`.

## Station weather and fog

The dashboard requests Open-Meteo conditions for each distinct station in the active journey: temperature, feels-like temperature, relative humidity, visibility, WMO condition, wind speed, and precipitation. The backend resolves journey station codes through RailRadar's station lookup and passes those station coordinates to Open-Meteo; it does not substitute the passenger's location or use city-name geocoding. Current conditions and station coordinates are cached for ten minutes. The journey-date hourly forecast is shown when Open-Meteo provides it (up to 16 forecast days); otherwise the UI explains that it is unavailable. Fog alerts use WMO fog codes 45/48, and poor-visibility alerts use the returned visibility value. Conditions are nearby estimates and do not imply a train delay.
## Capacitor mobile app

This React/Vite app has generated Android and iOS projects under `android/` and `ios/`. `capacitor.config.ts` uses `dist` as the web asset directory. Capacitor 9 plugins provide Preferences, local notifications, sharing, app lifecycle, status bar, and keyboard support. Native app resume triggers a fresh train status check when monitoring is enabled. The mobile Vite build uses relative asset paths for the local WebView bundle; safe areas and keyboard resizing are accounted for in the UI.

Before building a device app, copy `.env.mobile.example` to `.env.mobile` and set `VITE_API_BASE_URL` to the deployed HTTPS backend origin. This variable is compiled into the app, so it must contain only the public backend URL; provider credentials stay on the backend. The API CORS configuration allows Capacitor's `capacitor://localhost` and `http://localhost` origins. Local browser development still proxies `/api` to port 4000.

Run `npm run cap:sync` to build the mobile web bundle and sync assets/plugins to both native projects. On macOS, use `npm run cap:ios` to open Xcode; on a machine with Android Studio and SDK installed, use `npm run cap:android`. `npm run cap:run:android` and `npm run cap:run:ios` build and launch on a connected device or emulator. `npm run cap:add:android` and `npm run cap:add:ios` are only needed if regenerating a platform project. Android builds require Android Studio/SDK; iOS builds require macOS/Xcode. See the [Capacitor environment requirements](https://capacitorjs.com/docs/getting-started/environment-setup).
