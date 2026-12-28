# Firestore data model

Marketplace document reads and writes run through server routes. Browser clients have no direct Firestore permissions.

| Collection | Document key | Main fields | Access / use |
|---|---|---|---|
| `profiles` | Firebase UID | name, role, photo, status, delivery approval | Safe public fields; admin controls status |
| `privateProfiles` | Firebase UID | email, phone, phone verification, home/block, delivery fee/availability | Server only; never used for public listing responses |
| `listings` | auto ID | seller UID/name, title, description, category, paise price, condition, verified photo metadata, server-set immediate start and selected end date, pickup details, moderation state, promotion and membership expiry | Public API exposes safe listing fields; pickup remains server-only |
| `payments` | Razorpay order ID | UID, kind, amount paise, listing ID, currency, provider status | Server-only payment intent and status |
| `paymentReceipts` | Razorpay payment ID | UID, order/subscription, kind, amount, paid time | Idempotent fulfillment receipt |
| `subscriptions` | Razorpay subscription ID | UID, plan ID, status, paid count, expiry | Server-only subscription state |
| `memberships` | Firebase UID | subscription ID, status, amount, paid count, paid expiry, cancellation state | Trusted membership lifecycle and ad top placement |
| `privatePaymentConfig` | server-generated plan cache ID | Razorpay plan ID and fixed amount | Server-only reuse of the monthly plan |
| `chats` | deterministic SHA-256 ID | listing, participants, order ID, last message, read/unread counters | Only participant-checked API access |
| `chats/{chatId}/messages` | auto ID | sender UID, redacted text, image URL, read state, safety marker | Server writes after moderation; reported chat review is audited |
| `orders` | auto ID | buyer/seller/listing, pickup/delivery state, private pickup/drop blocks, OTP hash, chat ID, timestamps | Parties and assigned delivery partner receive only needed details |
| `deliveryJobs` | order ID | partner UID, order, offered/accepted/declined/out-for-delivery status | Assigned partner only through server routes |
| `notifications` | auto ID | recipient UID, type, safe title/body, read state | Recipient-only API response |
| `reports` | auto ID | reporter, target type/ID, reason, state, admin review notes | Admin review; reported chat access creates an audit record |
| `moderationEvents` | auto ID | chat ID, sender, recipient, signal types, message hash, review state | Admin safety queue; no raw blocked message stored |
| `reviews` | order plus review target | buyer, seller/delivery target, rating, text | Buyer may review a completed order and accepted delivery |
| `emailLogs` | auto ID | event name, sent/failed/unconfigured state, safe provider detail | Admin delivery troubleshooting |
| `webhookEvents` | SHA-256 event ID | processing lease, done state, event type, outcome | Razorpay webhook deduplication/retry tracking |
| `auditLogs` | auto ID | admin UID, action, report/chat reference, timestamp | Admin moderation audit |
| `deletionRequests` | auto ID | user UID, email, request state, timestamp | Support workflow; order/payment/safety records may remain where required |
| `rateLimits` | SHA-256 UID/action | window start, count, expiry | Server-side action throttling |
| `blocks` | blocker UID plus blocked UID | blocker, target, timestamp | Prevents new or continued private chat |

All prices are integer paise. Times are Unix seconds unless a Firestore timestamp is used for server event ordering. User phone numbers and home/pickup details are kept in private documents or private order fields and are omitted from listing, chat, report, and admin summary responses.
