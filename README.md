<p align="center">
  <img src="./public/images/railrelay-logo-full.png" alt="RailRelay — Connecting Transit" width="320" />
</p>

# 🚆 RailRelay

### Your journey, with a little more certainty.

RailRelay is a journey companion for Indian Railways. Plan direct or connecting trips, follow train running status, keep an eye on transfer risk, and get useful alerts as plans change. It runs as a responsive web app and can also be packaged for Android and iOS.

<p align="center">
  <a href="https://rail-relay.vercel.app/"><strong>Open RailRelay ↗</strong></a>
</p>

<div align="center">
  <h2>📸 RailRelay in action</h2>
  <p>Captured from the live app · responsive home screen</p>
  <table>
    <tr>
      <td align="center"><strong>Desktop</strong></td>
      <td align="center"><strong>Mobile</strong></td>
    </tr>
    <tr>
      <td align="center"><img src="./docs/screenshots/railrelay-desktop.png" alt="RailRelay live app on desktop" width="760" /></td>
      <td align="center"><img src="./docs/screenshots/railrelay-mobile.png" alt="RailRelay live app on a mobile screen" width="245" /></td>
    </tr>
  </table>
</div>

<h3 align="center">A closer look</h3>

<table>
  <tr>
    <td align="center"><strong>Journey planner</strong><br /><img src="./docs/screenshots/railrelay-planner.png" alt="RailRelay journey planner" width="600" /></td>
    <td align="center"><strong>Spot a train</strong><br /><img src="./docs/screenshots/railrelay-tracker.png" alt="RailRelay train tracking search" width="600" /></td>
  </tr>
  <tr>
    <td align="center"><strong>Find trains between stations</strong><br /><img src="./docs/screenshots/railrelay-search.png" alt="RailRelay station-to-station train search" width="600" /></td>
    <td align="center"><strong>My journey</strong><br /><img src="./docs/screenshots/railrelay-journey.png" alt="RailRelay journey dashboard and quick tracking" width="600" /></td>
  </tr>
</table>

<p align="center">
  <a href="https://rail-relay.vercel.app/">Live app</a> ·
  <a href="#features">Features</a> ·
  <a href="#run-locally">Run locally</a> ·
  <a href="#deployment">Deployment</a>
</p>

---

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Technology](#technology)
- [Run locally](#run-locally)
- [Configuration](#configuration)
- [Deployment](#deployment)
- [Mobile app](#mobile-app)
- [API overview](#api-overview)
- [Project structure](#project-structure)
- [Implementation details](#live-journeys-and-delay-tracking)

## Features

| Area | What you can do |
| --- | --- |
| **Live train tracking** | Look up a train’s running status, route, stops, delay, platform, current location, and next halt. |
| **Journey planning** | Search stations and compare direct services with connecting itineraries; save a selected route or enter legs manually. |
| **Connection watch** | Set a personal transfer buffer and see a connection risk estimate based on scheduled change time and reported delays. |
| **Alternative trains** | Find later services for a connection and review options against the remaining transfer window. |
| **Smart alerts** | Receive in-app and device notifications for risk changes, recovery, and significant delay increases. Optional SMS/topic delivery uses AWS SNS. |
| **Travel assistant** | Get a journey briefing or alert summary, ask questions, and explore delay what-if scenarios. Uses a local rules engine by default and Gemini when configured. |
| **Weather along the route** | View current station conditions and a journey-date forecast, including visibility and fog indicators. |
| **Journey history** | Save completed or previous plans locally for later reference. |
| **Web and mobile** | Use the responsive web app or package it for Android and iOS with Capacitor. |

## How it works

1. **Track a train** by entering its train number, or search for origin and destination stations.
2. **Build a trip** from a direct service or one or more connecting services. You can also add journey legs manually.
3. **Keep watch** while the app is open. With monitoring enabled, RailRelay checks status every five minutes and refreshes when you return to the app.
4. **Review changes** in the journey timeline, connection risk panel, weather cards, and notification feed. Search for an alternative service when a transfer becomes tight.

Journey details, notification preferences, and history are saved on the device using browser `localStorage` or Capacitor Preferences. When the backend is configured, journeys and alerts can also be stored remotely.

## Technology

- **UI:** React 19, Vite 6, Lucide icons, custom responsive CSS
- **Mobile:** Capacitor 9 for Android and iOS, with Preferences, notifications, sharing, app lifecycle, status bar, and keyboard plugins
- **API:** Node.js, Express 5, and `serverless-http`
- **Train data:** Indian Railways NTES API, with server-side caching and periodic polling
- **Weather:** Open-Meteo
- **Assistant:** Local rule-based responses, with optional Gemini integration
- **AWS option:** API Gateway, Lambda, EventBridge, DynamoDB, and SNS, defined with AWS SAM

## Run locally

```sh
npm install
npm run dev
```

The frontend is served at the Vite URL (`http://localhost:5173/`). In a second terminal, start the API:

```sh
npm run server
```

The API listens at `http://localhost:4000`. Copy [`.env.example`](.env.example) to `.env` and add backend credentials as needed. Without AWS settings, the backend uses an in-memory store. Without provider keys, the UI still runs, but live train data and Gemini responses need their corresponding backend configuration.

## Configuration

| Variable | Purpose |
| --- | --- |
| `VITE_API_BASE_URL` | Public HTTPS origin of a separately deployed API. Leave blank for local development, where Vite proxies `/api` to port 4000. |
| `CORS_ORIGINS` | Comma-separated frontend origins permitted by the API. Include your Vercel deployment and any preview origins you use. |
| `NTES_CACHE_MS` | Optional backend cache duration for train and station data. |
| `NTES_TIMEOUT_MS` | Optional timeout for NTES requests. |
| `GEMINI_API_KEY` | Optional Gemini-powered briefings and alert summaries. Keep it on the backend. |
| `AWS_REGION` | AWS region for optional persistence and notification services. |
| `DYNAMODB_TABLE` | Optional DynamoDB table for journeys, snapshots, and alerts. |
| `SNS_TOPIC_ARN` | Optional SNS topic for cloud alert delivery. |
| `SNS_SMS_ENABLED` | Enables the optional SNS SMS path when set to `true`. |

Never put provider credentials in `VITE_` variables: Vite embeds those values in the browser bundle. See [`.env.example`](.env.example) and [`.env.mobile.example`](.env.mobile.example) for templates.

## Deployment

### Vercel frontend

Import the repository into Vercel with the project root as the repository root. [`vercel.json`](vercel.json) configures the Vite build, `dist` output, and SPA fallback. For live data, deploy the API separately, set `VITE_API_BASE_URL` to its HTTPS origin, add the Vercel origin to the API’s `CORS_ORIGINS`, and redeploy the frontend.

### AWS serverless backend

The SAM template in `aws/template.yaml` defines an API Gateway HTTP API, Lambda API handler, scheduled monitoring Lambda, EventBridge schedule, DynamoDB table, and SNS topic. Deploy with:

```sh
sam build -t aws/template.yaml
sam deploy --guided
```

Configure any optional Gemini/SNS settings when prompted. NTES does not require an API key. Use the stack’s `ApiUrl` output as `VITE_API_BASE_URL`. For local development against AWS storage, set the relevant AWS variables in `.env`.

## Mobile app

Android and iOS projects are in `android/` and `ios/`. Before building, create `.env.mobile` from `.env.mobile.example` and set `VITE_API_BASE_URL` to the deployed API’s HTTPS origin. Then sync the web assets and plugins:

```sh
npm run cap:sync
```

Open the native project with `npm run cap:android` or `npm run cap:ios`. Android builds need Android Studio and the Android SDK. iOS builds need macOS and Xcode. The mobile Vite build uses relative asset paths for the bundled WebView app.

## API overview

The Express API is in `backend/server.js`; the serverless entry points are in `aws/`. Main route groups include:

| Route | Purpose |
| --- | --- |
| `GET /api/health` | Backend and integration health |
| `GET /api/status` | Train running status |
| `GET /api/alternatives` | Alternative trains for a connection |
| `GET /api/weather` · `GET /api/weather/forecast` | Current station weather and date-specific forecast |
| `GET /api/journeys` · `POST /api/journeys` · `PUT /api/journeys/:id` | Store and update journeys |
| `GET /api/journeys/:id/status` | Stored status snapshot |
| `GET /api/alerts/:id` · `POST /api/alerts` | Read and create journey alerts |
| `POST /api/monitor/run` | Run a monitoring cycle |
| `POST /api/assistant` | Journey briefing, alert summary, and assistant responses |

Additional routes support station search and boards, train schedules/routes/coaches, and itinerary planning. See `backend/server.js` for the full route list.

## Project structure

```text
ui/                 React app, components, domain logic, and API clients
backend/             Express API, train/weather integrations, AWS adapters
aws/                 SAM template and Lambda handlers
android/             Capacitor Android project
ios/                 Capacitor iOS project
docs/screenshots/    Captures of the live app used in this README
public/images/       Desktop and mobile train artwork
tests/               Node test files for journey, location, and integrations
```

## Data and service notes

- Live status depends on NTES availability. Cached provider responses may be shown to reduce upstream requests.
- Monitoring runs while the app is open, at five-minute intervals, and refreshes when the app returns to the foreground. The AWS EventBridge monitor is separately configurable.
- Weather is a nearby station estimate from Open-Meteo; it does not indicate a train delay. Forecast availability depends on the selected travel date and provider coverage.
- AWS persistence and SMS delivery are optional. Local development can use in-memory backend storage and on-device preferences.
- The travel assistant is informational. Check official railway updates for operational decisions.

## Live journeys and delay tracking

The dashboard starts with no static demo trip. On **My journey**, you can:
- **Track a train right now:** enter a supported NTES train identifier to pull its live route, stops, platform, delay, next halt, and ETA.
- **Open journey planner:** search origin and destination stations (`CODE · Station name`), toggle **Catchable now** for today's remaining trains (IST), compare direct and delay-aware `X → Y → Z` connecting itineraries (ranked by earliest physical-clock arrival and shortest non-backtracking hub), and save one to the dashboard.
- **Station arrival alarms:** set persistent arrival reminders (`5m`, `10m`, `15m`, or `30m` before your destination or selected intermediate stop) using RailRelay's loud `.wav` alert across web and Capacitor Android/iOS (`railrelay_station_alarms_v2`).
- **Enter manually:** build or edit legs with custom station names, times, and transfer buffers.

When monitoring is active (`MONITORING` toggle in the header), the dashboard polls `GET /api/status` every 5 minutes while visible and refreshes on return to the foreground. The backend caches provider responses to conserve API quota. Delays and platforms automatically recalculate connection risk and update the chronological **Journey timeline**.

## Connection risk and alternative trains

- Risk (`LOW`, `MODERATE`, `HIGH RISK`, `MISSED`) is estimated from scheduled change time, live reported delay, and your personal transfer buffer across all connecting legs.
- `GET /api/alternatives` queries NTES `/trains/between/:from/:to` (cached 10 minutes), filters for catchable departures after your expected arrival (or next day via `nextDay=1`), ranks options by buffer fit, and lets you switch your connecting leg in one click.

## Smart notifications, FCM push & AI travel assistant

- **Smart notifications (`NotificationCenter`):** tracks per-connection risk baselines with a 700ms debounce and 10-minute cooldown deduplication to emit escalations, recoveries, and `+10m` delay-surge alerts across in-app toasts, Web/Capacitor local notifications, Android FCM push notifications, and optional AWS SNS SMS/topic delivery.
- **Secure FCM push & device auth:** mobile/web clients register via `POST /api/devices/register` (receiving a server-generated `deviceId` and 256-bit `deviceSecret` stored only as a salted `scrypt` hash on the backend) and authenticate journey/alert/push mutations with `X-Device-Id` and `Authorization: Bearer <deviceSecret>`. The backend sends FCM HTTP v1 pushes using server-side Firebase service-account credentials (`FIREBASE_SERVICE_ACCOUNT_JSON` or `FIREBASE_SERVICE_ACCOUNT_PATH`), maps alerts to Android notification channels (`railrelay_risk_critical` / `railrelay_risk_updates`), deduplicates across monitor cycles, and cleans up `UNREGISTERED` / `SENDER_ID_MISMATCH` tokens automatically. Keep `android/app/google-services.json` and Firebase Admin credentials out of Git and out of `VITE_*` variables.
- **AI Travel Assistant & alert summaries (`POST /api/assistant`):** provides live **Journey brief** and **Alert summary** digests plus interactive Q&A (including `+Nm` delay what-if scenarios). Works out of the box with a local rule-based engine and upgrades to Gemini (`gemini-4-hydrogen` via the Interactions API) when `GEMINI_API_KEY` is set.

## AWS monitoring and storage details

`aws/template.yaml` defines the production AWS SAM stack:
- **EventBridge (`TrainWatchSchedule`):** triggers `MonitorFunction` every five minutes by default. SAM deployments can override this with the `MonitorScheduleExpression` parameter; the SDK deploy script (`npm run aws:deploy`) can override it with the `MONITOR_SCHEDULE` environment variable. Actual deployed AWS schedules may differ from these repository defaults if an override was used or the stack was not updated.
- **Lambda (`MonitorFunction` & `ApiFunction`):** `aws/monitor.mjs` executes `runMonitorCycle` to check active journeys, recalculate delays and connection risk, and store snapshots; `aws/api.mjs` wraps the Express API for API Gateway HTTP API.
- **DynamoDB (`RailRelayTable`):** single-table store (`PK`/`SK` + `GSI1` + TTL) for journeys (`META`), latest status snapshots (`STATUS#LATEST`), and alerts (`ALERT#...`).
- **SNS (`RailRelayAlertsTopic` + SMS):** sends transactional SMS to passengers' E.164 phone numbers and/or publishes alerts to topic/email subscribers.

Available backend routes include `GET /api/health`, `GET /api/status`, `GET /api/alternatives`, `GET /api/weather`, `GET/POST/PUT /api/journeys`, `GET /api/journeys/:id/status`, `GET/POST /api/alerts`, `POST /api/monitor/run`, and `POST /api/assistant`.

### Deploying the AWS stack

```sh
sam build -t aws/template.yaml
sam deploy --guided
```

For SAM, optionally configure `GeminiApiKey`, `AlertEmail`, and `MonitorScheduleExpression` (default: `rate(5 minutes)`). The SDK deploy script also defaults to `rate(5 minutes)` and accepts `MONITOR_SCHEDULE` from the shell or `.env`. These are repository defaults; check the deployed EventBridge rule to confirm the schedule currently active in AWS. Then point `VITE_API_BASE_URL` to the stack's `ApiUrl` output. Open-Meteo requires no key. To run the local Express server against deployed AWS resources, set `AWS_REGION`, `DYNAMODB_TABLE`, `SNS_TOPIC_ARN`, and `SNS_SMS_ENABLED=true` in `.env`.

## Station weather and fog details

The dashboard requests Open-Meteo conditions for each distinct station in the active journey: temperature, feels-like temperature, relative humidity, visibility, WMO condition, wind speed, and precipitation. The backend resolves journey station codes through NTES station lookup and passes those station coordinates to Open-Meteo; it does not substitute the passenger's location or use city-name geocoding. Current conditions and station coordinates are cached for ten minutes. The journey-date hourly forecast is shown when Open-Meteo provides it (up to 16 forecast days); otherwise the UI explains that it is unavailable. Fog alerts use WMO fog codes 45/48, and poor-visibility alerts use the returned visibility value. Conditions are nearby estimates and do not imply a train delay.

### Train name suggestions

The browser loads a local directory of train numbers and names from [RailRaag timetable metadata](https://github.com/shwetankg07/RailRaag/blob/main/public/data/trains-meta.json) ([data notices](https://github.com/shwetankg07/RailRaag/blob/main/LICENSE)). Suggestions are a snapshot. Select a service by number to fetch current NTES data. Trains missing from the directory can still be entered by number.
