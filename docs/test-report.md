# Deployment verification report

**Date:** 26 December 2026  
**Live app:** https://shop.mpoxel.in  
**Live GitHub commit:** `7f6c64b889ffcd6d4dc2ec9daf23af14b6e0c71a`

## Passed

- The Render build and deployment for the commit above completed successfully.
- Live browser check: the homepage loads and the listings request reaches the empty state without the prior JSON parsing error.
- Live API check: Firebase Admin is configured; the listings endpoint returns an empty list when there are no active listings.
- Firestore is provisioned in Mumbai and all nine required composite indexes are enabled. Browser Firestore rules deny direct reads and writes; marketplace access uses authenticated server routes.
- `npm test`: 6 tests passed, 0 failed. Coverage includes Indian phone-number redaction and number words, OTP/PIN/link/off-platform message blocking, image metadata limits, Razorpay signature validation, and captured INR payment matching.
- Manual review covered server-side token checks, payment verification, private contact and pickup fields, admin authorization checks, and delivery-partner access boundaries.

## Not ready or not verified

- Razorpay is not configured on the marketplace service. Promotion and membership checkout cannot run until its credentials and a marketplace webhook are configured.
- Cloudinary is not configured. Profile, listing, and chat image uploads are unavailable.
- EmailJS and WhatsApp Cloud API are not configured. Email notifications and seller WhatsApp alerts cannot be delivered.
- `ADMIN_UIDS` is not configured, so an owner admin account is not yet authorized for the admin dashboard.
- The optional GPT-6 Luna listing helper is unavailable until `VELONA_API_KEY` is configured.
- Google sign-in and phone verification were not tested. Email/password is enabled, but no end-to-end account session was created for this check.
- Local lint was not run because dependencies are not installed in this workspace. The Render production build passed, but that does not replace lint or full integration testing.
- No payment, subscription, image upload, email, WhatsApp, delivery, admin moderation, or account-deletion flow was executed against provider test accounts.

## Next verification step

Add the missing server-side provider settings in Render, configure the Razorpay webhook and approved WhatsApp template, and set the intended admin UID. Then run `npm install`, `npm test`, `npm run lint`, and `npm run build` locally, followed by the test-mode staging checklist in the README before enabling live payments.

