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
