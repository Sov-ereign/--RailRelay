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

For live train, weather, and assistant data, deploy the API separately and set `VITE_API_BASE_URL` in the Vercel project's Production and Preview environment variables to that backend's HTTPS origin (for example, `https://api.example.com`, with no trailing slash). Add the Vercel deployment origin(s) to the backend's `CORS_ORIGINS`, then redeploy the frontend after changing its environment variable. Keep `RAILRADAR_API_KEY`, `OPENWEATHER_API_KEY`, `GEMINI_API_KEY`, and AWS credentials in the backend only; Vite environment values are included in the browser bundle.

## Project layout

- Frontend source lives at the repository root (`index.html`, `src.jsx`) and in `ui/` (`components/`, `domain/`, `hooks/`, `platform/`, `services/`).
- Backend API, RailRadar client, and DynamoDB/SNS storage adapters live in `backend/` (`server.js`, `railradar.js`, `aws.js`).
- AWS SAM infrastructure template and Lambda handlers live in `aws/` (`template.yaml`, `monitor.mjs`, `api.mjs`).
- Journey state, monitoring preference, notification rules, and history are persisted locally in browser `localStorage` (or Capacitor `Preferences` on device) and synced to the backend (`DynamoDB` when configured, or in-memory fallback for local dev).

## Dynamic journeys & live delay tracking

The dashboard starts with no static demo trip. On **My journey**, you can:
- **Track a train right now:** enter any 5-digit Indian Railways train number to pull its live route, stops, platform, and running delay from RailRadar.
- **Open journey planner:** search origin and destination stations (`CODE · Station name`), compare direct and multi-leg connecting itineraries, and save one to the dashboard.
- **Enter manually:** build or edit legs with custom station names, times, and transfer buffers.

When monitoring is active (`MONITORING` toggle in the header), the dashboard polls `GET /api/status` every 5 minutes while visible (and on return to the foreground) with a 3-minute backend cache to conserve RailRadar's 500/month free-tier quota. Delays and platforms automatically recalculate connection risk and update the chronological **Journey timeline**.

## Risk estimate & alternative trains

- Risk (`LOW`, `MODERATE`, `HIGH RISK`, `MISSED`) is estimated from scheduled change time, live reported delay, and your personal transfer buffer across all connecting legs.
- `GET /api/alternatives` queries RailRadar `/trains/between/:from/:to` (cached 10 minutes), filters for catchable departures after your expected arrival (or next day via `nextDay=1`), ranks options by buffer fit, and lets you switch your connecting leg in one click.

## Smart notifications & AI travel assistant

- **Smart notifications (`NotificationCenter`):** tracks per-connection risk baselines with a 700ms debounce and 10-minute cooldown deduplication to emit escalations, recoveries, and `+10m` delay-surge alerts across in-app toasts, Web/Capacitor local notifications, and optional AWS SNS SMS/topic delivery.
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

Provide `RailRadarApiKey` (and optionally `OpenWeatherApiKey`, `GeminiApiKey`, `AlertEmail`, and `MonitorScheduleExpression`), then point `VITE_API_BASE_URL` to the stack's `ApiUrl` output. To run the local Express server against deployed AWS resources, set `AWS_REGION`, `DYNAMODB_TABLE`, `SNS_TOPIC_ARN`, and `SNS_SMS_ENABLED=true` in `.env`.

## Station weather and fog

The dashboard requests OpenWeatherMap conditions for the distinct stations in the active journey, including temperature, feels-like temperature, humidity, wind, visibility, condition icons, fog and poor-visibility alerts, and a journey-date forecast when available. Station names are geocoded server-side because the planner does not currently pass coordinates. Set `OPENWEATHER_API_KEY` only in the backend environment; it is never sent to the browser. Current weather and station geocoding are cached for ten minutes. Forecast data outside the provider's available window or unavailable under the account's API plan is shown as unavailable. Conditions are nearby estimates and do not imply a train delay.
## Capacitor mobile shell

The frontend is a Vite-built React SPA with modular screens, hooks, domain logic, an API client, and native adapters. Capacitor 9 and Android/iOS packages are installed. `capacitor.config.ts` points Capacitor at `dist`; Vite uses relative asset paths and the page accounts for safe areas and keyboard resizing. Native adapters use Preferences for saved journey/history state, Local Notifications for device reminders, Share for the native share sheet, and Status Bar/Keyboard plugins. Web fallbacks remain available for browser development.

Build and sync web assets with `npm run cap:sync`. Create the platform projects with `npm run cap:android` or `npm run cap:ios`, then run `npx cap sync` after plugin changes. iOS builds require macOS/Xcode; Android builds require Android Studio/SDK. Set `VITE_API_BASE_URL` to the deployed HTTPS backend origin for device builds; local browser development proxies `/api` to port 4000. Provider credentials stay in the backend environment and must never be exposed through a `VITE_` variable.
