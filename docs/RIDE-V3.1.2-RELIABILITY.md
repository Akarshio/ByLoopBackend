# ByLoop Ride V3.1.2 Reliability Notes

## Scope and deliberate deferrals

V3.1.2 is a targeted reliability release on top of V3.1.1. It does not add Google Maps, Mapbox, Directions, Geocoding, a paid routing provider, or any new external dependency. It does not redesign the fare formula, fare rates, Admin fare configuration, or the quote/signature workflow.

Pickup-to-destination Haversine distance remains a **provisional straight-line estimate**. Captain GPS samples are retained as timestamped operational evidence only. V3.1.2 no longer adds GPS segment values to a Ride travelled-distance aggregate; `RideGpsSample.segmentMeters` is stored as zero and the legacy `RideBooking.gpsDistanceMeters` remains zero. GPS points and accuracy are used only for sanity checks, final-sample acknowledgement, and destination-proximity review. They are not road distance and are not used as an automatic final fare input.

Ride completion sets `fareStatus=REVIEW_REQUIRED`, `fareReviewReason=DISTANCE_FARE_ALGORITHM_DEFERRED`, `actualDistanceKm=null`, `distanceSource=UNAVAILABLE` and `finalFarePaise=null`. No Ride payment record is created until an authorized Admin completes the existing evidence-backed fare review. This preserves the original booked fare snapshot and prevents a provisional estimate from being presented as an actual amount due.

## RideQuote TTL index migration

`RideQuote.expiresAt` is declared once as a schema-level TTL index. The migration preserves the existing 2,592,000-second (30-day) retention policy.

Run from the backend project directory after configuring `MONGODB_URI` and taking a database backup:

```bash
npm run indexes
```

The script:

1. Inspects the actual `RideQuote` index list.
2. Drops only the known, plain, non-unique, non-sparse, non-partial, non-hidden legacy `expiresAt_1` index if it has no TTL option.
3. Creates the 30-day TTL index only when it is absent.
4. Aborts for a non-standard/custom `expiresAt` index or an unexpected TTL retention value.
5. Re-reads the index list and requires exactly one matching TTL index.

TTL expiry removes only the quote record; the immutable pricing snapshot is copied into the booked Ride and remains in that Ride. The script does not delete quote or Ride documents during index replacement. The migration is safe to rerun after a successful run. It also preflights Ride adjustment and active-Ride uniqueness data before creating the corresponding indexes; do not bypass a preflight failure by dropping unrelated indexes.

## Captain GPS sample contract

Endpoint:

```http
POST /api/captain/rides/:rideId/route-samples
Authorization: Bearer <Captain access token>
Content-Type: application/json
```

Example body:

```json
{
  "clientSampleId": "stable-client-generated-id",
  "clientTimestamp": "2026-12-25T10:15:00.000Z",
  "latitude": 22.3001,
  "longitude": 73.1801,
  "accuracyM": 9,
  "isFinalSample": true
}
```

The server verifies that the caller is the assigned Captain and the Ride is `RIDE_STARTED`, validates coordinate ranges, rejects future/stale timestamps, applies accuracy and server-receive interval limits, rejects out-of-order or impossible-speed samples, and stores the server receipt timestamp. `clientSampleId` is unique within a Ride. A compound `{ rideId, serverReceivedAt, _id }` index supports stable evidence paging and latest-sample reads. Retrying the same ID with the identical coordinates, accuracy and client timestamp is idempotent. Reusing an ID with a different payload is rejected. If an earlier accepted sample's HTTP acknowledgement was lost, a retry using the same ID with `isFinalSample=true` promotes that stored sample without changing its original server receipt timestamp.

The client and backend default sampling interval is 15 seconds. Server defaults are:

| Setting | Environment variable | Default |
|---|---|---:|
| Minimum ordinary sample interval | `RIDE_GPS_SAMPLE_INTERVAL_SECONDS` | 15 seconds |
| Maximum accepted accuracy | `RIDE_GPS_MAX_ACCURACY_METERS` | 50 metres |
| Maximum sample age | `RIDE_GPS_MAX_AGE_SECONDS` | 120 seconds |
| Destination proximity | `RIDE_DESTINATION_GEOFENCE_METERS` | 200 metres |
| Completed Ride evidence retention | `RIDE_GPS_RETENTION_DAYS` | 90 days |

The Captain app constant `RIDE_GPS_SAMPLE_INTERVAL_MS` should remain aligned with the backend interval. A final sample is allowed to bypass the ordinary minimum interval because it is part of the completion handshake; it must still pass freshness and accuracy validation.

## Ride completion handshake

Normal completion uses:

```http
POST /api/captain/rides/:rideId/complete
```

The Captain app first obtains a fresh fix, posts it as `isFinalSample=true`, waits for `{ accepted: true }`, then calls completion. The backend requires the final sample to be the latest stored sample, fresh within `RIDE_GPS_MAX_AGE_SECONDS`, within the accepted accuracy threshold, and the final position to be within the configured destination-proximity threshold (expanded by the recorded accuracy allowance). The geofence is only a basic proximity check; it is not proof of a road route or travelled distance.

If the device cannot obtain or upload a suitable final sample, the Captain must explicitly choose **Complete with review**. That calls the same endpoint with:

```json
{ "allowGpsReview": true }
```

The backend records `completionGpsReviewOverride`, `completionGpsFinalSampleAcknowledged`, final-sample reference, destination distance and a completion GPS status. Completion remains possible, but fare remains under review; no GPS distance or final fare is fabricated. The ordinary completion endpoint cannot silently bypass the final-sample check.

## Restricted GPS evidence access and retention

Admin-only evidence endpoint:

```http
GET /api/admin/rides/:rideId/gps-samples?limit=100&after=<ISO timestamp>&afterId=<sample ObjectId>
```

The endpoint is protected by Admin authorization, uses stable time/ObjectId pagination, and audit-logs access. It returns operational coordinates, accuracy, client timestamp and server receipt timestamp; it does not claim a road route or travelled distance. Do not expose this endpoint to Customers or unrelated Captains.

The durable worker deletes completed Ride GPS samples after `RIDE_GPS_RETENTION_DAYS`, except while a Ride payment dispute is `OPEN` or `UNDER_REVIEW`. Evidence is retained while an unresolved dispute exists. No continuous Customer tracking is introduced.

## Financial adjustment idempotency and immutability

Admin financial adjustments require an `Idempotency-Key` request header containing 8–160 safe characters. The server checks the key and the dispute business-operation key in the transaction. A retry with the same key and same request returns the existing adjustment. Reusing the key for a different request returns a conflict. A second adjustment for the same dispute is rejected or returns the matching previous record; a different key cannot bypass the one-adjustment-per-dispute invariant.

Before creating unique indexes, `npm run indexes` checks for existing duplicate dispute IDs and non-empty idempotency keys. Only exact, standard, plain legacy indexes are replaced. Unexpected/custom index definitions or duplicate data abort migration for manual review. `CaptainRideEarning` is immutable, and `CaptainRideEarningAdjustment` is append-only. Adjustments are separate ledger entries; they never overwrite/delete the original confirmed Ride earning. The Captain earnings summary includes each adjustment once.

## Durable search expiration

An `EXPIRE_RIDE_SEARCH` durable job is created for a Bike Ride in `SEARCHING_CAPTAIN`, and the recovery loop reconstructs missing jobs after restart. The expiry time is derived from existing dispatch configuration (`CAPTAIN_DISPATCH_MAX_ATTEMPTS`, `CAPTAIN_OFFER_TTL_SECONDS`, `CAPTAIN_SEARCH_RETRY_SECONDS`, `CAPTAIN_SEARCH_ESCALATED_RETRY_SECONDS`); V3.1.2 adds no arbitrary timeout. The default `CAPTAIN_SEARCH_ESCALATED_RETRY_SECONDS` remains 60 seconds, matching the previously used delay.

Only unassigned `SEARCHING_CAPTAIN` rides can be expired by this job. Active offer expiry is respected. The state change and active-customer lock release are atomic. Assigned/arrived and `RIDE_STARTED` rides are not expired by this job; completed and terminal rides are untouched. A terminal Ride releases the one-active-Ride restriction regardless of later payment/dispute status.

In production run the durable worker as its existing separate process where configured (`RUN_WORKER_IN_API=false`):

```bash
npm run worker:start
```

Ensure the worker is deployed and supervised; a queued job cannot execute if the durable worker is not running.

## Database deployment sequence

1. Back up MongoDB and deploy to staging first.
2. Configure the existing backend environment. Optional V3.1.2 settings are shown in `.env.example`.
3. Run `npm run indexes` once before sending traffic to the updated backend.
4. If the script reports duplicate active rides, duplicate adjustment operations, or non-standard indexes, stop and reconcile those records/indexes manually; do not drop unrelated indexes.
5. Deploy the updated backend and durable worker.
6. Deploy the updated Captain JS bundle. Confirm the native platform project has the permissions/capabilities described in the Captain guide.
7. Test normal final-sample completion and explicit complete-with-review before production rollout.

## Regression boundaries

- `ByLoopUser` was not modified in V3.1.2.
- `ByLoopRestaurant` was not modified in V3.1.2.
- Food Orders, Razorpay, Restaurant READY events, the durable `readyAt + 30 seconds` delivery job, manual weekly settlement, and P/D accounting were not intentionally changed.
- Existing V3.1.1 authentication, signed quote consumption, Captain UPI snapshot, direct Cash/UPI confirmation and post-PAID payment disputes are preserved.
