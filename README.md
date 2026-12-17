# RailRelay

React journey planner for multi-leg rail trips, connection risk estimates, notifications, journey history, and a separate API backend.

## Run it

```sh
npm install
npm run dev
```

The frontend is served at the Vite URL. Run `npm run server` in another terminal to enable the API proxy at `http://localhost:4000`.

## Project layout

- Frontend source lives at the repository root (`index.html`, `src.jsx`) and in `ui/`.
- API service and its package manifest live in `backend/`.
- Journey draft and history are stored in browser local storage. The API currently keeps journeys and in-app alerts in memory; restart clears them.

## Journey planner

Open **Find & track trains → Journey planner**. Search station names or codes and choose autocomplete values (shown as `CODE · Station name`), select the travel date, and search live timetable services. Add one or more service legs; for a transfer, search the next source/destination pair and add its service. Confirm the legs connect, then save the itinerary to the monitoring dashboard. Each leg includes its train number/name, segment stations, scheduled departure/arrival, and reported delay when supplied by the provider.

## Data integrations

Train status, alternative schedules, and weather responses are marked as demo or unavailable until a data provider is configured. Set `TRAIN_API_URL` only after adding a provider adapter in `backend/server.js`; do not present demo estimates as live status. `GET /api/health`, `GET /api/status`, `GET /api/alternatives`, `GET /api/weather`, and journey/alert routes are available. The interval monitor demonstrates risk reevaluation. Production deployment should trigger the same logic from EventBridge, store journeys in DynamoDB, and deliver alerts through SNS, with provider credentials managed as secrets.

## Risk estimate

Risk is estimated from scheduled change time, reported delay, and the passenger's selected platform-change buffer. HIGH RISK and MISSED are based on those inputs; the app does not yet know station-specific platform layouts, delay confidence, or verified next-train availability.

## Capacitor mobile shell

The frontend is a Vite-built React SPA with modular screens, hooks, domain logic, an API client, and native adapters. Capacitor 9 and Android/iOS packages are installed. `capacitor.config.ts` points Capacitor at `dist`; Vite uses relative asset paths and the page accounts for safe areas and keyboard resizing. Native adapters use Preferences for saved journey/history state, Local Notifications for device reminders, Share for the native share sheet, and Status Bar/Keyboard plugins. Web fallbacks remain available for browser development.

Build and sync web assets with `npm run cap:sync`. Create the platform projects with `npm run cap:android` or `npm run cap:ios`, then run `npx cap sync` after plugin changes. iOS builds require macOS/Xcode; Android builds require Android Studio/SDK. Set `VITE_API_BASE_URL` to the deployed HTTPS backend origin for device builds; local browser development proxies `/api` to port 4000. RailRadar credentials stay in the backend environment and must never be exposed through a `VITE_` variable.

## Station weather and fog

The dashboard calls `GET /api/weather?station=...`. The backend geocodes the Indian station name and fetches OpenWeather current conditions, then normalizes visibility, temperature, humidity, fog/mist/haze classification, severity, observation time, and a passenger advisory. Set `OPENWEATHER_API_KEY` only in the backend environment. Weather and geocoding responses are cached in memory for ten minutes per station to respect provider update cadence. These are nearby weather estimates, not official railway operational alerts.

### Station weather and journey forecast

The journey dashboard requests current weather for each distinct station represented in the saved train legs. The existing RailRadar station lookup does not provide station coordinates in the planner flow, so the backend resolves station names with OpenWeather geocoding and caches those coordinates. Set `OPENWEATHER_API_KEY` only in the backend environment; it is never sent from the browser. Current conditions use `/data/2.5/weather`; `/data/2.5/forecast` is requested for the journey date and reports a clear unavailable message when the date falls outside the provider's forecast window or the account cannot access the endpoint. Fog codes include mist, smoke, haze, and fog; visibility is reported separately as poor visibility. Weather is informational and does not imply a train delay.
