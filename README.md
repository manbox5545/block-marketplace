# Block Market

A mobile-first marketplace for nearby first-hand and second-hand items, private buyer-seller chat, optional approved delivery, and verified payments.

## Architecture

- **Next.js 16 App Router** serves the browser UI and server-only marketplace API routes.
- **Firebase Authentication** handles email/password, Google sign-in, and optional linked phone verification. The browser does not read or write Firestore directly.
- **Firebase Admin + Firestore** store profiles, listings, private contact/pickup details, payments, orders, chats, delivery jobs, moderation records, and audit logs. Firestore client rules deny all direct access.
- **Cloudinary** receives server-signed browser uploads. A signed upload preset is optional; the server limits the signed parameters to a per-user folder and verifies ownership, image type, byte size, and dimensions before accepting references.
- **Razorpay** uses the same server-side order, signature, payment re-fetch, monthly plan/subscription, and signed-webhook pattern found in `manbox5545/chat`. This app has separate collections and item prices; it does not call or change the production chat API.
- **EmailJS** is called server-side for operational notifications. **WhatsApp Cloud API** sends a seller-only order template without buyer contact information.
- **Velona GPT-6 Luna** is used only when the seller asks for help rewriting a listing description. The prompt says not to invent item facts.

The payment repository inspected before this build uses a Python WSGI API, Firebase Admin/Firestore, server-created Razorpay orders, signed webhook intake, a second server-side Razorpay payment fetch, and separate subscription lifecycle synchronization. This app carries those checks into its own Next.js service. The existing chat production repository and API were left unchanged.

## Run locally

1. Use Node.js 24.24.0 or a later 24.x LTS release.
2. Copy `.env.example` to `.env.local` and fill the server and Firebase web settings.
3. Enable Email/Password and Google in Firebase Authentication. Enable Phone only if you want the optional phone-verification flow. Add the local and staging app domains to Firebase's authorized domains.
4. Create Firestore and apply `firestore.rules` and `firestore.indexes.json`.
5. Create a Cloudinary account and set the server-side cloud name, API key, and API secret. A signed upload preset is optional; if you use one, configure it as signed.
6. Set up the EmailJS service and template using the variables in the table below.
7. Use Razorpay test credentials first. Add the staging webhook URL `/api/razorpay/webhook`, secret, and events listed below.
8. Set `ADMIN_UIDS` to registered Firebase UIDs or set `ADMIN_EMAILS` to verified Firebase email addresses. The verified `ADMIN_NOTIFY_EMAIL` is also accepted. These settings are server-only; there is no frontend admin password.
9. Run:

   ```sh
   npm install
   npm run dev
   ```

   Open `http://localhost:3000`.

If Firebase server settings are missing, the browser shows a setup message and sign-in/live data stay disabled. Payment, email, upload, AI, and WhatsApp features fail closed when their server configuration is missing.

## Environment variables

| Variable | Purpose | Public in browser? |
|---|---|---:|
| `NEXT_PUBLIC_FIREBASE_API_KEY` | Firebase web project configuration | Yes, Firebase web config is an identifier, not an admin secret |
| `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` | Firebase Authentication domain | Yes |
| `NEXT_PUBLIC_FIREBASE_PROJECT_ID` | Firebase project ID | Yes |
| `NEXT_PUBLIC_FIREBASE_APP_ID` | Firebase web app ID | Yes |
| `FIREBASE_ADMIN_JSON` | Firebase Admin service account JSON | No |
| `ADMIN_UIDS` | Authorized admin Firebase UIDs | No |
| `ADMIN_EMAILS` | Comma-separated verified Firebase admin emails | No |
| `RAZORPAY_KEY_ID` | Existing merchant public checkout key | No, returned only for checkout when configured |
| `RAZORPAY_KEY_SECRET` | Razorpay API and payment-signature secret | No |
| `RAZORPAY_WEBHOOK_SECRET` | Razorpay webhook verification secret | No |
| `CLOUDINARY_CLOUD_NAME` | Cloudinary account | Server route response only |
| `CLOUDINARY_API_KEY` | Signed upload identifier | Returned with signed upload parameters |
| `CLOUDINARY_API_SECRET` | Cloudinary signature secret | No |
| `CLOUDINARY_UPLOAD_PRESET` | Optional signed upload preset | No |
| `EMAILJS_SERVICE_ID` | EmailJS service | No |
| `EMAILJS_TEMPLATE_ID` | EmailJS operational event template | No |
| `EMAILJS_PUBLIC_KEY` | EmailJS API user ID | No; this app calls EmailJS from the server |
| `EMAILJS_PRIVATE_KEY` | EmailJS private access token | No |
| `ADMIN_NOTIFY_EMAIL` | Destination for admin event notices | No |
| `WHATSAPP_ACCESS_TOKEN` | WhatsApp Cloud API token | No |
| `WHATSAPP_PHONE_NUMBER_ID` | Approved sending number ID | No |
| `WHATSAPP_GRAPH_VERSION` | Graph API version currently enabled for the Meta app | No |
| `WHATSAPP_ORDER_TEMPLATE` | Approved template name, default `marketplace_order_alert` | No |
| `APP_PUBLIC_URL` | App URL placed in the approved seller alert template | No |
| `VELONA_API_KEY` | Existing compatible AI endpoint key | No |
| `VELONA_BASE_URL` | Defaults to `https://velona.in/v1` | No |
| `VELONA_MODEL` | Defaults to `openai/gpt-6-luna` | No |

Keep secrets in the host's secret environment settings. Never commit `.env.local` or service account JSON.

## EmailJS template

Create one operational template addressed to `{{to_email}}`. Use `{{event_name}}` and the event fields supplied by the API. The server sends registration, listing submission/decision, promotion and membership payment, order, delivery acceptance, report, block, suspension, completion, cancellation, and account-deletion-request events. The app records sent, failed, and unconfigured results in `emailLogs`.

## WhatsApp template

Create and approve the template named in `WHATSAPP_ORDER_TEMPLATE` with two body parameters. The copy should say that an order was placed for the item in parameter 1, and tell the seller to open the app and chat there using parameter 2. Do not include a buyer name or phone number. The API sends only to the seller's private saved phone number; if WhatsApp is not configured, the app notification and EmailJS event still occur.

## Razorpay setup

Use the existing merchant account credentials in the new server environment, but keep this app's webhook URL and secret separate from the existing chat service. Use Razorpay test mode and a staging Firebase project first. Subscribe the webhook to:

- `payment.captured`
- `payment.failed`
- `subscription.authenticated`
- `subscription.activated`
- `subscription.charged`
- `subscription.pending`
- `subscription.halted`
- `subscription.paused`
- `subscription.resumed`
- `subscription.cancelled`
- `subscription.completed`

The ?40 promotion is a server-created INR order for 4,000 paise. The ?137 membership uses a server-created monthly plan for 13,700 paise. A frontend callback alone never activates either item. The server verifies the callback signature, fetches payment/subscription state from Razorpay, checks amount/currency/capture/refund state, and uses idempotent Firestore records. Webhooks are HMAC checked and deduplicated. A pending or failed payment does not activate a badge or ad boost.

Cancellation stops the membership's next renewal and retains verified access through its provider expiry. The Terms page explains that promotion runs for two days after verification, a captured but unactivated promotion should be reported to support, and elapsed promoted time is not refundable. Membership cancellation does not automatically refund the current paid period. Payment-provider disputes and failed activation are handled through support.

## Data model and access

See [`docs/data-model.md`](docs/data-model.md). All marketplace records are accessed through server routes with verified Firebase ID tokens. `firestore.rules` denies browser reads and writes. Admin routes require a Firebase admin custom claim, a UID in `ADMIN_UIDS`, or an exact verified Firebase email in `ADMIN_EMAILS` or `ADMIN_NOTIFY_EMAIL`.

## Verification

Run:

```sh
npm test
npm run lint
npm run build
```

The unit suite covers Indian-number redaction, number words, safety blocking, image limits, Razorpay signature validation, captured-payment matching, provider readiness, optional signed presets, and verified admin-email authorization. The review branch has not been deployed. See [`docs/test-report.md`](docs/test-report.md) for the live status and unverified flows.

See [`docs/test-report.md`](docs/test-report.md) for the latest deployment checks and blocked flows.

## Staging and deployment

`render.yaml` describes a standalone Node web service. The marketplace service is deployed separately from the existing chat service and auto-deploys from this repository's `main` branch. Add provider values only in Render's secret settings. Test email delivery, signed uploads, failed and captured promotion payments, subscription cancellation/expiry, chat phone filters, a reported-chat admin review, pickup OTP, and accepted/declined delivery jobs before enabling live payment credentials.

## Live configuration status

The public app is deployed at `https://shop.mpoxel.in`. Firebase email/password authentication, Firebase Admin access, Firestore in Mumbai, and the required composite indexes are configured. The browser rules deny direct Firestore access.

A Render variable-name audit on 28 December 2026 found Firebase, Razorpay key/secret, Cloudinary credentials, EmailJS settings, the admin notification email, and the GPT-6 Luna key present. It did not expose or validate secret values. The marketplace-specific `RAZORPAY_WEBHOOK_SECRET` and the WhatsApp Cloud API token, phone number ID, and Graph API version are absent. The signed Cloudinary preset is optional on the review branch. The current main branch's Render Blueprint pins Node 20.9.0, which reached end of life; the review branch targets Node 24.24.0. The live Render `NODE_VERSION` value is not exposed by the name-only audit and must be checked during an approved deployment. See the readiness report for which checks ran and which provider flows remain unverified.

No account signup, provider payment, file upload, email, WhatsApp delivery, delivery job, admin action, or account deletion was executed as part of this verification. See [`docs/test-report.md`](docs/test-report.md) for what was checked and what remains unverified.

