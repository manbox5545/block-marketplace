# Marketplace readiness report

**Checked:** 28 December 2026  
**Public app:** https://shop.mpoxel.in  
**Live source commit:** `d674411ed246cd787a06510318f65248e7dacb94`  
**Latest Render deploy:** `dep-dcp43qjtqb8s739mpqtg` — live  
**Review branch:** `codex/marketplace-production-readiness` — not deployed

## Checks completed

- The live homepage loaded and reached the empty-listings state.
- The live health route returned `status: ok` and reported Firebase, Razorpay, and Cloudinary as configured. The live check does not inspect all required provider settings.
- A Render variable-name audit found Firebase, Razorpay key/secret, Cloudinary credentials, EmailJS settings, the notification email, and the GPT-6 Luna key. Values were not read or printed.
- The existing readiness and security helper suite was rerun on Node.js 24.24.0: 11 passed, 0 failed. It does not cover the latest order-chat UI or Firestore transaction. Those changes have not yet had a full app build or end-to-end run.
- The review branch makes signed Cloudinary uploads work without an upload preset, exposes per-provider readiness booleans, and permits admin access through a matching verified Firebase email in `ADMIN_EMAILS` or `ADMIN_NOTIFY_EMAIL`, while preserving UID and Firebase custom-claim access.
- The review branch pins Render and the package engine to Node.js 24.24.0.

## Blockers and unverified flows

- The live service still runs the `main` branch; the review changes are not live.
- The marketplace webhook is enabled in Razorpay for 11 payment and subscription events, and `RAZORPAY_WEBHOOK_SECRET` has been saved in Render without deploying. Delivery/signature verification has not been tested against the deployed endpoint yet.
- Seller WhatsApp automation was removed by request. Order placement creates a private buyer-seller chat with an unread “Order placed” system message; when a seller returns, the unread order chat opens and identifies the buyer. The admin order email includes the seller’s private phone number for manual WhatsApp follow-up. It never includes the buyer’s phone number.
- EmailJS settings are present, but no real notification event was triggered, so delivery to the inbox is not verified. The EmailJS template must include `{{seller_name}}` and `{{seller_phone}}` for the private manual-follow-up details to render.
- Admin authorization was unit-tested, but no Firebase account session or admin dashboard flow was run. The verified email must match the configured admin email after these changes are deployed.
- Google sign-in and phone verification were not tested.
- No real or test-mode photo upload, paid checkout, subscription renewal/cancellation, listing review, buyer-seller chat, order pickup OTP, delivery job, report review, or account deletion was executed.
- The latest Render build passed for the live main commit, but the review branch has not had a full Next.js build or lint run. The audit workspace does not contain the complete repository or installed app dependencies.

## Needed before production-ready

1. Add `{{seller_name}}` and `{{seller_phone}}` to the existing EmailJS template so manual order-follow-up details appear in the admin email.
2. Verify that the deployed webhook accepts Razorpay's signed events and that subscription/payment status emails are recorded.
3. Test the full Next.js build, lint, and the order-chat UI against a staging Firebase environment; the local workspace does not contain the complete app or its dependencies.

The webhook secret and `NODE_VERSION=24.24.0` were saved in Render without a deploy. Production code has not yet been merged or deployed.
