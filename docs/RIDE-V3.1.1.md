# ByLoop V3.1.1 — Bike Ride Reliability and Fare Integrity

This is a targeted change set on the V3.1-Implemented shared Express + MongoDB repository. It does not create a second backend. `ByLoopRestaurant` is not modified.

## Deployment prerequisites

1. Use the repository's existing Node runtime requirement (`>=20.11`) and install dependencies from each app's existing package metadata. No dependency versions were intentionally upgraded for this release.
2. MongoDB must run as a replica set (or a compatible sharded deployment) because ride booking, GPS sample recording, fare finalization, and payment confirmation use MongoDB transactions.
3. Configure a strong production `JWT_ACCESS_SECRET` (at least 24 characters). Ride quote HMAC keys are domain-separated from that secret; do not rotate it without planning to invalidate outstanding quote signatures. A quote remains short lived, and a customer can request another quote after an integrity failure.
4. Set `RIDE_QUOTE_TTL_SECONDS` as needed (default 180; clamped to 60–600 seconds) and `RIDE_BUSINESS_TIME_ZONE` (default `Asia/Kolkata`).
5. Before enabling the new active-ride index in production, back up the database and run the index script in a maintenance/deployment window. The script checks for existing duplicate active Bike Rides and stops without choosing or deleting a Ride if any Customer has more than one.

Run the backend index maintenance script from `ByLoopBackend`:

```bash
npm run indexes
```

The script normalizes active rows to a string `activeCustomerKey`, removes the key from terminal rides, then builds model indexes. It intentionally refuses to auto-resolve historical duplicates. Resolve such records manually, then rerun the script. Do not start multiple application instances before this migration has completed successfully.

## One active Bike Ride per Customer

A partial unique index on `RideBooking.activeCustomerKey` enforces one non-terminal Bike Ride per Customer across concurrent API instances. The key is set when a Ride is created and cleared on completion, cancellation, `NO_CAPTAIN`, or expiry. Payment pending or a payment dispute after completion does not retain the active key.

Active states: `REQUESTED`, `SEARCHING_CAPTAIN`, `CAPTAIN_ACCEPTED`, `CAPTAIN_ARRIVING`, `CAPTAIN_ARRIVED`, `RIDE_STARTED`.

Terminal states: `RIDE_COMPLETED`, `CANCELLED`, `NO_CAPTAIN`, `EXPIRED`.

The backend returns `409 ACTIVE_RIDE_EXISTS` with safe active Ride details for a second booking with a different idempotency key. Reuse the same `Idempotency-Key` when retrying one booking request. Food Orders do not use this field or index and remain independent. An explicit `EXPIRED` terminal transition clears the active key; this source baseline does not define a Ride expiry duration or an automatic stale-Ride expiry scheduler, so no new timing policy was invented.

## Fare quote and booking contract

### Create quote

`POST /api/rides/quote` (authenticated Customer)

```json
{
  "pickup": { "latitude": 22.3, "longitude": 73.2 },
  "destination": { "latitude": 22.31, "longitude": 73.21 }
}
```

Response includes `quoteId`, `expiresAt`, estimated distance, estimated fare paise, currency, pricing version, fare breakdown, distance source, and an explicit distance notice. The stored signed snapshot contains the Customer, coordinates, tariff snapshot, fare breakdown, issue/expiry times, and quote metadata. HMAC-SHA256 verification is performed server-side using the derived quote-signing key.

### Confirm booking

`POST /api/rides/customer` (authenticated Customer; `Idempotency-Key` header required, 8–160 characters)

```json
{
  "quoteId": "<quoteId returned by the quote endpoint>",
  "pickup": { "address": "Pickup", "latitude": 22.3, "longitude": 73.2 },
  "destination": { "address": "Drop", "latitude": 22.31, "longitude": 73.21 },
  "paymentMethod": "CASH"
}
```

Allowed methods: `CASH`, `DIRECT_UPI`. The backend verifies quote ownership, expiry, signature, coordinate match, and one-time consumption. Booking uses the original signed quote and stored pricing snapshot, not current Admin pricing. A consumed quote cannot create a second Ride. The original booking's idempotency key returns the same Ride.

Important errors include `RIDE_QUOTE_EXPIRED`, `RIDE_QUOTE_INTEGRITY_FAILED`, `RIDE_QUOTE_LOCATION_MISMATCH`, `RIDE_QUOTE_ALREADY_USED`, and `ACTIVE_RIDE_EXISTS`.

### Active Ride restore

`GET /api/rides/customer/active` returns only non-terminal active Rides. A completed Ride awaiting payment or carrying a dispute is not returned as active and does not block a new booking.

## Distance and GPS tracking

The source archive contains no configured road-routing provider or provider credentials. The new routing abstraction (`configureRideRoutingProvider`) accepts a reviewed server-side provider implementation in a future integration. Until configured, quotes use a Haversine straight-line **provisional estimate**, clearly labelled as such. No road-route distance or duration is claimed.

During `RIDE_STARTED`, only the authenticated assigned Captain may submit:

`POST /api/captain/rides/:rideId/route-samples`

```json
{
  "clientSampleId": "unique-stable-id-for-this-sample",
  "clientTimestamp": "2026-12-24T17:30:00.000Z",
  "latitude": 22.3,
  "longitude": 73.2,
  "accuracyM": 12
}
```

The Captain app samples approximately every 15 seconds. It retries an unacknowledged sample with the same ID/payload, so a lost response does not add the same segment twice. On screen restart, missed samples are not reconstructed; a long gap is marked for review rather than estimated or fabricated.

Backend checks include: coordinate validity; sample accuracy up to 50m; client timestamp not more than 15 seconds in the future or five minutes stale; strictly increasing client timestamp; unique Ride/Captain/sample ID; speed using server receive timestamps (55m/s ceiling); a gap over 120 seconds; and accuracy-noise reduction for segment distance. Only the backend's validated samples contribute to the stored route track. A sample gap or impossible jump makes the track review-only.

A track is automatically usable for final fare only when it has at least two accepted samples, no detected gaps, a non-zero distance no greater than 100km, and passes a coarse plausibility check against the pickup/drop straight-line distance. Otherwise, Ride completes but fare remains `REVIEW_REQUIRED`, `finalFarePaise` stays null, no payment is created, and Captain earnings are not credited.

This is a conservative GPS polyline-distance safeguard, not a guarantee of perfectly measured road distance. GPS drift, sparse fixes, or device/network outages can cause review. If GPS is insufficient, Admin must review actual evidence; do not substitute the quote's straight-line distance as travelled distance.

## Fare calculation and time windows

Admin controls Ride fares through the shared pricing collection:

- `GET /api/admin/ride-fare`
- `PUT /api/admin/ride-fare`

Both require Admin authorization. PUT accepts base fare, per-kilometre rate, per-minute rate, minimum fare, rounding rule, INR currency, time windows, and an ISO-8601 `effectiveFrom`. Time windows use days `0`–`6` (Sunday–Saturday) and minutes `0`–`1439` in `Asia/Kolkata` by default. Overlaps, including overnight overlaps, are rejected. No rates are seeded or invented by this feature; Admin must configure a valid existing shared pricing record.

Every quote uses the active configuration at its issue time. Its immutable snapshot survives later Admin changes. A booked Ride's final fare always uses its original tariff snapshot and server-recorded `startedAt`/`completedAt` duration.

### GPS fare review

- `GET /api/admin/ride-fare-reviews`
- `POST /api/admin/rides/:rideId/fare-review`

The POST is Admin-only and requires `verifiedDistanceKm`, `evidenceReference`, and `note`. The backend calculates fare from that manually verified distance, server-recorded duration, and the Ride's original tariff snapshot. It writes an Admin resolution record and creates a `PAYMENT_PENDING` Ride payment; it does not mark payment paid or credit Captain earnings. Admin must base the distance on credible evidence outside the API; the API does not verify the evidence itself.

## Captain UPI profile and direct Ride payments

`PATCH /api/captain/upi` (authenticated Captain) accepts `{ "upiId": "name@bank" }` and optional `upiQrUrl`. Validation runs in app and backend. A QR for an old UPI ID is cleared when the VPA is changed without a replacement QR. No bank/KYC verification is performed or implied.

When a Captain accepts a Bike Ride, that Captain's UPI ID/QR destination is snapshotted to the Ride. Later profile edits do not silently change an existing Ride's destination. If there is no valid saved destination, Direct UPI cannot be used for that Ride; the Customer may switch to Cash.

Bike Ride payments are only direct `CASH` or `DIRECT_UPI` between Customer and assigned Captain. UPI app launch/return or Customer self-report never confirms receipt. The assigned Captain must confirm receipt through the protected Captain API. Payment confirmation checks that the Ride is completed and final fare is set, and checks that payment amount matches the final Ride fare. Only then does the transaction mark payment `PAID` and upsert one earnings ledger entry (`RIDE_PAID:<rideId>`).

## Payment issues and financial adjustments

Customer endpoint:

- `POST /api/rides/customer/:rideId/dispute-payment`
- `GET /api/rides/customer/:rideId/payment-dispute`

A Customer can report a payment issue after a completed Ride, whether the original payment is pending, Customer-marked, or Captain-confirmed `PAID`. A single dispute record per Ride makes repeat submissions idempotent. The dispute stores a snapshot of original amount/status/method and a resolution history.

Admin endpoints:

- `GET /api/admin/ride-payment-disputes`
- `GET /api/admin/ride-payment-disputes/:disputeId`
- `PATCH /api/admin/ride-payment-disputes/:disputeId`
- `POST /api/admin/ride-payment-disputes/:disputeId/financial-adjustments`

Only Admins can review/resolve. Resolved disputes cannot be silently reopened. A financial adjustment is a separate audited ledger record and does not edit the original Captain earning or imply an external transfer/refund. No automated refund or gateway reversal is created.

## Food Order and Restaurant isolation

New Bike Ride bookings and direct payments use Ride-specific models/endpoints. Gateway-facing payment routes are restricted to `FOOD_ORDER`. Legacy `Payment.ownerType = RIDE` rows from earlier versions are acknowledged without changing their financial state by delayed gateway callbacks. Food Order Razorpay initiation, QR, verification, capture, refund, Restaurant settlement, delivery dispatch and `readyAt + 30 seconds` behavior are not intentionally changed. `ByLoopRestaurant` source files are byte-for-byte identical to the supplied V3.1-Implemented archive.

## Data and operational notes

New/extended persistence includes `RideQuote`, `RideGpsSample`, `RidePaymentDispute`, `CaptainRideEarningAdjustment`, and added RideBooking fields/indexes. The index script is idempotent for normalized active/terminal rides, except it intentionally stops on pre-existing duplicate active records. Retain backups and run migration before exposing booking traffic.

No Admin frontend exists in the source repository; the APIs are backend-only. The routing provider abstraction is not configured by this release. GPS review will be required for trips with an insufficient or unreliable track.
