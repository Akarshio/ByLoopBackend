# Customer authentication session

- Customer sessions begin at successful OTP verification and have a fixed absolute lifetime of 365 days.
- `createdAt` and `expiresAt` are server-generated. Refresh does not change `expiresAt`.
- Access tokens remain short-lived (`JWT_ACCESS_TTL`, default `15m`). Refresh tokens are random opaque values; only SHA-256 hashes are stored as the active server-side token hash.
- Refresh rotation has a 60-second concurrency grace window. The rotated token is encrypted at rest server-side for that narrow replay window so simultaneous refresh requests can converge on the same rotated token.
- Each customer app installation supplies a device identifier at verification. Sessions are independently revocable; logout revokes the matching refresh-token session.
- Every authenticated API request checks that its session still exists, is not revoked, and has not reached absolute expiry.
- The Customer App stores the session in Android Keystore/iOS Keychain via `react-native-keychain`; selected outlet preferences remain in AsyncStorage. Existing AsyncStorage session data is migrated to Keychain on first read.
- `JWT_ACCESS_SECRET` and `OTP_PEPPER` must be configured securely. No token or OTP values should be logged.
