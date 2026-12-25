# Admin Bike Ride Fare API

All endpoints below require an authenticated `ADMIN` access token. Ride fare configurations are stored as versions of the existing shared `PricingConfiguration` collection; no second database or fare service is introduced.

## Read fare history

`GET /api/admin/ride-fare`

Returns up to 100 versions containing configured Bike Ride fare fields, newest first.

## Publish a fare version

`PUT /api/admin/ride-fare`

```json
{
  "baseFarePaise": 0,
  "perKmPaise": 0,
  "perMinutePaise": 0,
  "minimumFarePaise": 0,
  "roundingRule": "NEAREST_RUPEE",
  "currency": "INR",
  "timeWindows": [
    {
      "daysOfWeek": [1, 2, 3, 4, 5],
      "startMinute": 540,
      "endMinute": 1020,
      "multiplier": 1,
      "additionalPaise": 0
    }
  ],
  "effectiveFrom": "2027-01-01T00:00:00.000Z"
}
```

All amounts are integer paise. The zero values above are schema examples only, not recommended or seeded business rates. Configure actual values before enabling customer ride booking. `daysOfWeek` uses JavaScript UTC weekday numbers (Sunday `0` through Saturday `6`); `startMinute` and `endMinute` are minutes after midnight UTC. Overnight windows are supported when `startMinute` is greater than `endMinute`.

Each publish creates a new version and records an Admin audit event. Existing rides retain their embedded fare snapshot. A future-effective version does not replace the currently effective version before its effective time.

## Fare calculation notes and current limitation

The API currently calculates distance with the V3.1 Haversine/straight-line estimate and explicitly returns `distanceSource: "STRAIGHT_LINE_ESTIMATE"`. The repository does not contain a trusted road-routing provider or persisted Captain GPS route samples. It therefore cannot claim road distance or a GPS-validated actual route distance. Duration is calculated from server-recorded ride start/completion timestamps and added at completion; the distance component remains an estimate until a trusted route/GPS trace dependency is implemented. No provider or secret key has been invented.
