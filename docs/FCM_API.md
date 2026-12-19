# RailRelay Phase 2 FCM & Device Auth API

This document describes the implemented Firebase Cloud Messaging (FCM) push notification and device authentication contracts in RailRelay.

---

## 1. Authentication & Security Model

### Headers

- **Device authentication** (required on all device, journey, push-subscription, and alert routes):
  - `X-Device-Id`: UUID v1–v5 issued by `POST /api/devices/register`.
  - `Authorization`: `Bearer <deviceSecret>` (256-bit `base64url` secret issued once on initial device registration).
- **Monitor trigger authentication** (required on HTTP `POST /api/monitor/run`):
  - `X-Monitor-Secret`: `<MONITOR_TRIGGER_SECRET>` (or `Authorization: Bearer <MONITOR_TRIGGER_SECRET>`), compared in constant time via SHA-256 + `crypto.timingSafeEqual`.

### Secret Hashing & Storage

- Server generates `deviceId` (`crypto.randomUUID()`) and `deviceSecret` (`crypto.randomBytes(32).toString('base64url')`).
- Plaintext `deviceSecret` is never stored or logged. The backend stores only `{ secretHash, secretSalt }` derived with `crypto.scrypt` (`N=16384, r=8, p=1, keylen=32`) and optional `DEVICE_SECRET_PEPPER`.
- Verification uses `crypto.timingSafeEqual`. Unknown device IDs and client-chosen unauthenticated `deviceId` claims are rejected with `401`.

### Rate Limits

| Limiter | Window | Max Requests | Scope | Applied Routes |
|---|---:|---:|---|---|
| `registerRateLimit` | 60s | 15 | Client IP | `POST /api/devices/register` |
| `deviceWriteRateLimit` | 60s | 40 | `deviceId` | `POST /api/devices/unregister`, `POST /api/journeys`, `PUT /api/journeys/:id`, `PUT /api/journeys/:id/push` |
| `alertNotifyRateLimit` | 3600s | 12 | `deviceId` | `POST /api/alerts` |
| `monitorRateLimit` | 60s | 6 | Client IP | `POST /api/monitor/run` |

Rate-limited responses return HTTP `429` with `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `Retry-After`, and `{ "error": "Rate limit exceeded. Please try again later." }`.

---

## 2. Endpoints

### `GET /api/health`

Public health and capability check (never returns credentials).

- **Response `200 OK`**:
```json
{
  "ok": true,
  "provider": "railradar | unconfigured",
  "cacheMs": 180000,
  "quota": null,
  "storeMode": "dynamodb | memory",
  "fcmConfigured": false,
  "aws": {
    "region": "ap-south-1",
    "dynamoConfigured": false,
    "tableName": null,
    "snsConfigured": false,
    "snsTopicConfigured": false,
    "smsEnabled": false,
    "fcmConfigured": false
  }
}
```

---

### `POST /api/devices/register`

Registers a new device (issuing `deviceId` + `deviceSecret`) or refreshes an existing authenticated device's FCM token.

#### A. Initial Registration (Unauthenticated)

- **Request Body**:
```json
{
  "platform": "android | ios | web",
  "fcmToken": "optional_fcm_token_20_to_4096_chars",
  "pushEnabled": true
}
```
  - `platform` defaults to `"web"` if omitted; must be one of `android`, `ios`, `web`.
  - `fcmToken` (if non-empty) must match `/^[A-Za-z0-9:_\-.]{20,4096}$/`.
  - Supplying `deviceId` in the body without valid auth headers is rejected with `401`.
- **Response `201 Created`**:
```json
{
  "registered": true,
  "deviceId": "uuid",
  "deviceSecret": "base64url_256_bit_secret",
  "fcmConfigured": true,
  "pushActive": true,
  "device": {
    "deviceId": "uuid",
    "platform": "android",
    "pushEnabled": true,
    "failureCount": 0,
    "invalidReason": "",
    "invalidatedAt": "",
    "createdAt": "2026-12-18T15:00:00.000Z",
    "updatedAt": "2026-12-18T15:00:00.000Z",
    "tokenUpdatedAt": "2026-12-18T15:00:00.000Z",
    "lastSeenAt": "2026-12-18T15:00:00.000Z",
    "hasFcmToken": true
  }
}
```
  > `deviceSecret` is returned **only once** at initial registration.

#### B. Token Refresh / Update (Authenticated)

- **Headers**: `X-Device-Id`, `Authorization: Bearer <deviceSecret>`
- **Request Body**:
```json
{
  "platform": "android",
  "fcmToken": "refreshed_fcm_token",
  "pushEnabled": true
}
```
- **Response `200 OK`**: Same shape as `201`, **without** `deviceSecret`.
- **Errors**:
  - `400`: Invalid `platform` or invalid `fcmToken` format.
  - `401`: Invalid/unknown credentials, partial auth headers, or unauthenticated `deviceId` claim.
  - `429`: Registration rate limit exceeded.

---

### `POST /api/devices/unregister`

Clears the authenticated device's stored `fcmToken`, sets `pushEnabled: false`, and optionally unbinds a journey owned by that device.

- **Headers**: `X-Device-Id`, `Authorization: Bearer <deviceSecret>`
- **Request Body** (optional):
```json
{
  "journeyId": "optional_owned_journey_id"
}
```
- **Response `200 OK`**:
```json
{
  "unregistered": true,
  "device": {
    "deviceId": "uuid",
    "platform": "android",
    "pushEnabled": false,
    "hasFcmToken": false,
    "invalidReason": "USER_UNREGISTERED",
    "invalidatedAt": "2026-12-18T15:05:00.000Z"
  }
}
```
- **Errors**: `401` (unauthenticated/invalid device), `429` (rate limit).

---

### Journey Endpoints (Authenticated & Owner-Scoped)

All journey routes require `X-Device-Id` and `Authorization: Bearer <deviceSecret>`.

- **`GET /api/journeys`**
  - Lists journeys owned by `req.deviceAuth.deviceId` (`ownerDeviceId === deviceId`).
  - **Response `200 OK`**: `{ "journeys": [...], "storeMode": "dynamodb | memory" }`
- **`POST /api/journeys`**
  - Creates a journey owned by the authenticated device (`ownerDeviceId` set server-side).
  - Required body fields: `source`, `destination`, non-empty `legs` array. Optional `pushEnabled: true` binds the device if it has an active FCM token.
  - **Response `201 Created`**: Saved journey object.
- **`GET /api/journeys/:id`**
  - Returns the journey if `ownerDeviceId === req.deviceAuth.deviceId`.
  - **Errors**: `401` (unauthenticated), `403` (owned by another device or unowned legacy journey), `404` (not found).
- **`GET /api/journeys/:id/status`**
  - Returns latest stored monitor status snapshot (`STATUS#LATEST`) for the owned journey.
  - **Errors**: `401`, `403`, `404` (`Journey not found.` or `No stored status snapshot yet`).
- **`PUT /api/journeys/:id`**
  - Creates (if new) or updates an owned journey (`ownerDeviceId` enforced).
  - If `pushEnabled === true` and device has an active FCM token, binds `DEVICE#<deviceId>` to `JOURNEY#<id>`.
  - If `pushEnabled === false`, unbinds `DEVICE#<deviceId>` from `JOURNEY#<id>`.
  - **Errors**: `400` (missing `source`/`destination`/`legs`), `401`, `403` (journey exists with different/missing `ownerDeviceId`), `429`.

> **Legacy Journey Compatibility & Safe Recovery**:
> Pre-Phase-2 journeys stored without `ownerDeviceId` cannot be read, modified, or claimed via HTTP routes (`403` fail-closed) to prevent unauthorized hijacking. The scheduled monitor (`aws/monitor.mjs`) continues evaluating active journeys in `ACTIVE_JOURNEYS` for SNS until they expire or are replaced.
>
> **Safe Recovery Procedure** for clients holding a pre-Phase-2 `journey.id` in local storage that receives `403` on sync:
> 1. Do **not** assign `ownerDeviceId` automatically on unverified HTTP requests.
> 2. On the client, re-save the itinerary under a newly generated UUID (`POST /api/journeys` without the legacy `id`, or `PUT /api/journeys/<new-uuid>`) after device registration (`POST /api/devices/register`).
> 3. Optionally, an operator with direct AWS DynamoDB console/CLI access may mark the legacy `JOURNEY#<oldId> META` item `GSI1PK = PAUSED_JOURNEYS` so the monitor stops polling it once migrated.

---

### Journey Push Subscription Endpoints

#### `PUT /api/journeys/:id/push`

Subscribes or unsubscribes the authenticated device from push notifications for an owned journey.

- **Headers**: `X-Device-Id`, `Authorization: Bearer <deviceSecret>`
- **Request Body**:
```json
{
  "enabled": true
}
```
  (`enabled` defaults to `true` when omitted; pass `false` to unsubscribe.)
- **Response `200 OK`**:
```json
{
  "journeyId": "trip-123",
  "deviceId": "uuid",
  "subscribed": true,
  "fcmConfigured": true
}
```
- **Errors**:
  - `400`: `{ "error": "Register an active FCM token before subscribing this journey to push alerts." }` (when enabling without a registered `fcmToken`).
  - `401`: Missing or invalid device credentials.
  - `403`: Journey is not owned by this device.
  - `404`: Journey not found.
  - `429`: Rate limit exceeded.

#### `DELETE /api/journeys/:id/push`

Unbinds the authenticated device from push notifications for an owned journey.

- **Headers**: `X-Device-Id`, `Authorization: Bearer <deviceSecret>`
- **Response `200 OK`**:
```json
{
  "journeyId": "trip-123",
  "deviceId": "uuid",
  "subscribed": false
}
```
- **Errors**: `401`, `403`, `404`.

---

### Alert Endpoints

#### `POST /api/alerts`

Saves an alert for an owned journey and optionally triggers AWS SNS (`notify: true`).

- **Headers**: `X-Device-Id`, `Authorization: Bearer <deviceSecret>`
- **Request Body**:
```json
{
  "journeyId": "trip-123",
  "status": "HIGH RISK",
  "kind": "high-risk",
  "title": "High connection risk at New Delhi",
  "message": "HIGH RISK: only 5 min to change (buffer 8 min).",
  "notify": false,
  "phoneNumber": "+919876543210"
}
```
- **Response `201 Created`**: Saved alert object with `{ ..., "sns": { ... } | null }`.
- **Errors**: `400` (`journeyId` and `status` required), `401`, `403` (not journey owner), `404` (journey not found), `429` (`alertNotifyRateLimit`: 12/hour per device).

#### `GET /api/alerts/:id`

Lists up to 30 recent alerts for an owned journey (`:id` is `journeyId`).

- **Headers**: `X-Device-Id`, `Authorization: Bearer <deviceSecret>`
- **Response `200 OK`**: `{ "alerts": [...], "storeMode": "dynamodb | memory" }`
- **Errors**: `401`, `403`, `404`.

---

### `POST /api/monitor/run`

Executes one `runMonitorCycle` pass over HTTP (e.g., manual operator trigger). EventBridge invokes `aws/monitor.handler` directly via AWS Lambda IAM without going through this HTTP endpoint.

- **Headers**: `X-Monitor-Secret: <MONITOR_TRIGGER_SECRET>` (or `Authorization: Bearer <MONITOR_TRIGGER_SECRET>`)
- **Request Body** (optional): `{ "forceAll": false }`
- **Response `200 OK`**:
```json
{
  "checkedAt": "2026-12-18T15:10:00.000Z",
  "storeMode": "dynamodb",
  "fcmConfigured": true,
  "activeCount": 1,
  "checkedJourneys": 1,
  "updatedLegs": 1,
  "alertsEmitted": 1,
  "notificationsSent": 0,
  "fcmSent": 1,
  "fcmCleaned": 0,
  "results": [
    {
      "journeyId": "trip-123",
      "risk": "HIGH RISK",
      "legChanges": 1,
      "alertsEmitted": 1
    }
  ]
}
```
- **Errors**:
  - `503`: `MONITOR_TRIGGER_SECRET` is not configured.
  - `401`: Missing or invalid monitor secret.
  - `429`: Monitor trigger rate limit exceeded (6/min per IP).

---

## 3. FCM HTTP v1 Notification Payloads

Sent to `https://fcm.googleapis.com/v1/projects/{projectId}/messages:send` using cached Google OAuth2 bearer tokens (`https://www.googleapis.com/auth/firebase.messaging`):

```json
{
  "message": {
    "token": "<device_fcm_token>",
    "notification": {
      "title": "RailRelay: High connection risk at New Delhi",
      "body": "HIGH RISK: only 5 min to change (buffer 8 min).",
      "image": "https://rail-relay.vercel.app/images/railrelay-logo.png"
    },
    "data": {
      "journeyId": "trip-123",
      "alertId": "uuid",
      "dedupeKey": "12919->12952@New Delhi:high-risk:HIGH RISK",
      "level": "HIGH RISK",
      "kind": "high-risk",
      "createdAt": "2026-12-18T15:10:00.000Z",
      "deepLink": "railrelay://journey"
    },
    "android": {
      "priority": "HIGH",
      "ttl": "3600s",
      "notification": {
        "channel_id": "railrelay_risk_critical",
        "icon": "ic_stat_railrelay",
        "color": "#1E88FF",
        "image": "https://rail-relay.vercel.app/images/railrelay-logo.png",
        "sound": "default",
        "default_light_settings": true
      }
    },
    "apns": {
      "headers": {
        "apns-priority": "10"
      },
      "payload": {
        "aps": {
          "sound": "default"
        }
      },
      "fcm_options": {
        "image": "https://rail-relay.vercel.app/images/railrelay-logo.png"
      }
    }
  }
}
```

### Channel Routing

| Alert Condition | Android `channel_id` | Android `priority` | APNs `apns-priority` |
|---|---|---|---|
| `level === 'MISSED'` or `level === 'HIGH RISK'` or `kind === 'delay-surge'` | `railrelay_risk_critical` | `HIGH` | `10` |
| `MODERATE`, `recovered`, or other updates | `railrelay_risk_updates` | `NORMAL` | `5` |

### Deduplication & Token Cleanup

- **Monitor Deduplication**: Before dispatching SNS/FCM for an alert, `store.claimAlertDedupe(journeyId, dedupeKey, cooldownSeconds)` executes a conditional write (`attribute_not_exists(PK) OR #ttl <= :nowEpoch`, default 600s TTL). Duplicate claims within the cooldown window skip external dispatch.
- **Invalid Token Cleanup**: Responses matching `UNREGISTERED` (HTTP `404`), `SENDER_ID_MISMATCH` (`403`), or invalid registration token `INVALID_ARGUMENT` (`400`) clear `fcmToken`, set `pushEnabled: false`, and delete the `JOURNEY#<id> / DEVICE#<id>` binding. Transient errors (`UNAVAILABLE`, `503`, `429`, network failures) increment `failureCount` without clearing the token.

---

## 4. DynamoDB Single-Table Key Schema

All Phase 2 entities share the existing `RailRelayTable` (`PK`, `SK`, `GSI1`, `ttl`):

| Entity | `PK` | `SK` | `GSI1PK` / `GSI1SK` | `ttl` |
|---|---|---|---|---|
| Device | `DEVICE#<deviceId>` | `META` | — | +90 days |
| Device-Owned Journey Index | `DEVICE#<deviceId>` | `JOURNEY#<journeyId>` | — | — |
| Journey Push Subscription | `JOURNEY#<journeyId>` | `DEVICE#<deviceId>` | `DEVICE_SUBS#<deviceId>` / `JOURNEY#<journeyId>` | +14 days |
| Alert Dedupe Lock | `JOURNEY#<journeyId>` | `DEDUPE#<dedupeKey>` | — | +cooldown (default 600s) |
| Rate Limit Bucket | `RATELIMIT#<bucketId>` | `WINDOW#<windowStartMs>` | — | window end + 60s |
