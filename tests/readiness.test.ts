import test from "node:test";
import assert from "node:assert/strict";
import { isAdminIdentity } from "../src/lib/admin-auth.ts";
import { cloudinaryUploadParams, getProviderReadiness } from "../src/lib/config-readiness.ts";

test("signed Cloudinary uploads do not require an upload preset", () => {
  assert.deepEqual(cloudinaryUploadParams("marketplace/listings/u1", "image1", 123), {
    folder: "marketplace/listings/u1", public_id: "image1", timestamp: 123,
  });
});

test("signed Cloudinary uploads include a preset when configured", () => {
  assert.deepEqual(cloudinaryUploadParams("marketplace/listings/u1", "image1", 123, "signed-marketplace"), {
    folder: "marketplace/listings/u1", public_id: "image1", timestamp: 123, upload_preset: "signed-marketplace",
  });
});

test("readiness requires webhook and WhatsApp settings but not a Cloudinary preset", () => {
  const env = {
    FIREBASE_ADMIN_JSON: "configured",
    NEXT_PUBLIC_FIREBASE_API_KEY: "configured",
    NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: "configured",
    NEXT_PUBLIC_FIREBASE_PROJECT_ID: "configured",
    NEXT_PUBLIC_FIREBASE_APP_ID: "configured",
    RAZORPAY_KEY_ID: "configured",
    RAZORPAY_KEY_SECRET: "configured",
    CLOUDINARY_CLOUD_NAME: "configured",
    CLOUDINARY_API_KEY: "configured",
    CLOUDINARY_API_SECRET: "configured",
    EMAILJS_SERVICE_ID: "configured",
    EMAILJS_TEMPLATE_ID: "configured",
    EMAILJS_PUBLIC_KEY: "configured",
    EMAILJS_PRIVATE_KEY: "configured",
    ADMIN_NOTIFY_EMAIL: "owner@example.com",
    VELONA_API_KEY: "configured",
  };
  const readiness = getProviderReadiness(env);
  assert.equal(readiness.configured.cloudinary, true);
  assert.equal(readiness.configured.emailjs, true);
  assert.equal(readiness.configured.admin, true);
  assert.equal(readiness.configured.razorpayWebhook, false);
  assert.equal(readiness.configured.whatsapp, false);
  assert.equal(readiness.configurationComplete, false);
});

test("admin email access requires an exact verified Firebase email", () => {
  const env = { ADMIN_NOTIFY_EMAIL: "Owner@example.com" };
  assert.equal(isAdminIdentity({ uid: "u1", email: "owner@example.com", email_verified: true }, env), true);
  assert.equal(isAdminIdentity({ uid: "u1", email: "owner@example.com", email_verified: false }, env), false);
  assert.equal(isAdminIdentity({ uid: "u1", email: "other@example.com", email_verified: true }, env), false);
});

test("admin UID and Firebase admin claims remain supported", () => {
  const env = { ADMIN_UIDS: "u1,u2" };
  assert.equal(isAdminIdentity({ uid: "u2" }, env), true);
  assert.equal(isAdminIdentity({ uid: "u3", admin: true }, {}), true);
});
