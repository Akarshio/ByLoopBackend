# Bike Ride direct Cash / UPI payments

Bike Ride uses only `CASH` and `DIRECT_UPI`. It does not create a Razorpay `Payment`, gateway order, QR, capture, retry, or refund. Food Orders continue using the existing Razorpay implementation.

After ride completion, the backend creates one `RidePayment` per ride in `PAYMENT_PENDING`. For Direct UPI, the customer can mark that they sent payment (`CUSTOMER_MARKED_PAID`); this is not proof of payment. The assigned Captain independently confirms actual receipt through `POST /api/captain/rides/:rideId/confirm-payment`. Cash is confirmed through the same Captain action after physical receipt. Only confirmation transitions to `PAID` and creates one idempotent `CaptainRideEarning` ledger entry. Customer disputes move the payment to `DISPUTED`, which cannot be silently confirmed through the normal pending transition.

Captain UPI ID/QR profile fields are used for direct customer-to-Captain transfer. The UPI app return is never interpreted as payment verification. Captain earnings are not credited while payment is pending or disputed.


Bike Ride dispatch retries terminate a ride as `NO_CAPTAIN` after `CAPTAIN_DISPATCH_MAX_ATTEMPTS` unsuccessful searches (default `16`); the terminal transition is audited and surfaced to the Customer App. Food Delivery dispatch behavior is unchanged.
