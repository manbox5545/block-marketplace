# Block Market

A mobile-first marketplace for nearby first-hand and second-hand items, private buyer-seller chat, optional approved delivery, and verified payments.

## Architecture

- **Next.js 16 App Router** serves the browser UI and server-only marketplace API routes.
- **Firebase Authentication** handles email/password, Google sign-in, and optional linked phone verification. The browser does not read or write Firestore directly.
- **Firebase Admin + Firestore** store profiles, listings, private contact/pickup details, payments, orders, chats, delivery jobs, moderation records, and audit logs. Firestore client rules deny all direct access.
- **Cloudinary** receives signed browser uploads through a restricted upload preset. The server verifies ownership folder, image type, byte size, and dimensions before accepting references.
- **Razorpay** uses the same server-side order, signature, payment re-fetch, monthly plan/subscription, and signed-webhook pattern found in `manbox5545/chat`. This app has separate collections and item prices; it does not call or change the production chat API.
- **EmailJS** is called server-side for operational notifications. **WhatsApp Cloud API** sends a seller-only order template without buyer contact information.
- **Velona GPT-6 Luna** is used only when the seller asks for help rewriting a listing description. The prompt says not to invent item facts.

The payment repository inspected before this build uses a Python WSGI API, Firebase Admin/Firestore, server-created Razorpay orders, signed webhook intake, a second server-side Razorpay payment fetch, and separate subscription lifecycle synchronization. This app carries those checks into an isolated Next.js service; no production repository was edited.

## Run locally

1. Use Node.js 20.9 or newer.
2. Copy `.env.example` to `.env.local` and fill the server and Firebase web settings.
3. Enable Email/Password and Google in Firebase Authentication. Enable Phone only if you want the optional phone-verification flow. Add the local and staging app domains to Firebase’s authorized domains.
4. Create Firestore and apply `firestore.rules` and `firestore.indexes.json`.
5. Create a Cloudinary account and configure a signed upload preset limited to JPG, PNG, WebP and AVIF files up to 8 MB. Set the server-only API secret and preset name.
6. Set up the EmailJS service and template using the variables in the table below.
7. Use Razorpay test credentials first. Add the staging webhook URL `/api/razorpay/webhook`, secret, and events listed below.
8. Set `ADMIN_UIDS` to a comma-separated list of Firebase UIDs after those accounts have registered. This is server-only; there is no frontend admin password.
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
| `RAZORPAY_KEY_ID` | Existing merchant public checkout key | No, returned only for checkout when configured |
| `RAZORPAY_KEY_SECRET` | Razorpay API and payment-signature secret | No |
| `RAZORPAY_WEBHOOK_SECRET` | Razorpay webhook verification secret | No |
| `CLOUDINARY_CLOUD_NAME` | Cloudinary account | Server route response only |
| `CLOUDINARY_API_KEY` | Signed upload identifier | Returned with signed upload parameters |
| `CLOUDINARY_API_SECRET` | Cloudinary signature secret | No |
| `CLOUDINARY_UPLOAD_PRESET` | Restricted signed preset (8 MB and supported image formats) | No |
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

Keep secrets in the host’s secret environment settings. Never commit `.env.local` or service account JSON.

## EmailJS template

Create one operational template addressed to `{{to_email}}`. Use `{{event_name}}` and the event fields supplied by the API. The server sends registration, listing submission/decision, promotion and membership payment, order, delivery acceptance, report, block, suspension, completion, cancellation, and account-deletion-request events. The app records sent, failed, and unconfigured results in `emailLogs`.

## WhatsApp template

Create and approve the template named in `WHATSAPP_ORDER_TEMPLATE` with two body parameters. The copy should say that an order was placed for the item in parameter 1, and tell the seller to open the app and chat there using parameter 2. Do not include a buyer name or phone number. The API sends only to the seller’s private saved phone number; if WhatsApp is not configured, the app notification and EmailJS event still occur.

## Razorpay setup

Use the existing merchant account credentials in the new server environment, but keep this app’s webhook URL and secret separate from the existing chat service. Use Razorpay test mode and a staging Firebase project first. Subscribe the webhook to:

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

The ₹40 promotion is a server-created INR order for 4,000 paise. The ₹137 membership uses a server-created monthly plan for 13,700 paise. A frontend callback alone never activates either item. The server verifies the callback signature, fetches payment/subscription state from Razorpay, checks amount/currency/capture/refund state, and uses idempotent Firestore records. Webhooks are HMAC checked and deduplicated. A pending or failed payment does not activate a badge or ad boost.

Cancellation stops the membership’s next renewal and retains verified access through its provider expiry. The Terms page explains that promotion runs for two days after verification, a captured but unactivated promotion should be reported to support, and elapsed promoted time is not refundable. Membership cancellation does not automatically refund the current paid period. Payment-provider disputes and failed activation are handled through support.

## Data model and access

See [`docs/data-model.md`](docs/data-model.md). All marketplace records are accessed through server routes with verified Firebase ID tokens. `firestore.rules` denies browser reads and writes. Admin routes require a Firebase admin custom claim or a UID in `ADMIN_UIDS`.

## Verification

Run:

```sh
npm test
npm run lint
npm run build
```

The unit suite covers Indian-number redaction, number words, safety blocking, image limits, Razorpay signature validation, and captured-payment matching. Full Firebase, Cloudinary, EmailJS, Meta, and Razorpay checkout/webhook flows require staging credentials and an approved test webhook; they cannot be exercised against external accounts from this local build. Do not deploy this project to production until those staging checks and admin configuration are complete.

See [`docs/test-report.md`](docs/test-report.md) for the exact local results and blocked checks.

## Staging and deployment

`render.yaml` describes the separate Node web service deployed from this public repository. The current Render service is live at https://block-marketplace.onrender.com. Git pushes to `main` deploy automatically.

The web service currently has no marketplace provider credentials configured. Its health endpoint and Next.js process are live, but Firebase-backed registration and marketplace data, Cloudinary uploads, EmailJS, Razorpay, WhatsApp, and the AI helper need their provider settings before those flows can work. Add the values from `.env.example` in Render’s Environment page. Configure Firebase Auth authorized domains and deploy `firestore.rules` plus `firestore.indexes.json` to the selected Firebase project. Use Razorpay test credentials and a staging webhook first, then complete the end-to-end checks below before enabling live payments.

The custom domain has been attached to the Render service, and public DNS resolvers report a CNAME from `shop.mpoxel.in` to `block-marketplace.onrender.com`. `APP_PUBLIC_URL` is set to `https://shop.mpoxel.in`. A browser check still showed the previous GitHub Pages 404 even though public DNS points to Render, so end-to-end domain routing and TLS still need a final check after DNS caches update. If it persists, verify `shop.mpoxel.in` in the Render service’s Custom Domains settings.

Test email delivery, signed uploads, failed and captured promotion payments, subscription cancellation/expiry, chat phone filters, a reported-chat admin review, pickup OTP, and accepted/declined delivery jobs before switching any live payment credentials.

## Known integration boundary

This is a deployed application shell, not a fully configured production marketplace yet. Admin approval, phone/SMS delivery, EmailJS delivery, Cloudinary uploads, Razorpay transactions/webhooks, and WhatsApp template delivery stay inactive until credentials and provider settings are supplied. The external service flows have not been exercised with staging accounts.
