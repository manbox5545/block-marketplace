import test from "node:test";
import assert from "node:assert/strict";
import { inspectMessage, isValidPhotoMeta } from "../src/lib/moderation.ts";
import { isCapturedPayment, razorpaySignature, verifyRazorpaySignature } from "../src/lib/payment-security.ts";

test("redacts common Indian phone number formats", () => {
  for (const value of ["9876543210", "98765 43210", "+91 98765 43210", "+91-98765-43210", "98765,43210"]) {
    const result = inspectMessage(`Please call ${value} now`);
    assert.equal(result.phoneRedacted, true, value);
    assert.match(result.text, /######/);
  }
});

test("redacts English and Hindi digit words", () => {
  for (const value of ["nine eight seven six five four three two one zero", "nau aath saat chhe paanch char teen do ek shunya", "नौ आठ सात छह पांच चार तीन दो एक शून्य"]) {
    const result = inspectMessage(value);
    assert.equal(result.phoneRedacted, true, value);
    assert.match(result.text, /######/);
  }
});

test("holds messages with OTP, PIN, links, and off-platform payment requests", () => {
  for (const value of ["send me the OTP", "my UPI PIN is 1234", "open https://example.com", "pay outside the app", "message me on wa.me", "visit example dot com"]) {
    assert.equal(inspectMessage(value).blocked, true, value);
  }
  assert.equal(inspectMessage("Is the chair available for pickup?" ).blocked, false);
});

test("accepts only supported, small images within dimension limits", () => {
  assert.equal(isValidPhotoMeta({ type: "image/jpeg", size: 1024, width: 640, height: 480 }), true);
  assert.equal(isValidPhotoMeta({ type: "image/svg+xml", size: 1024, width: 640, height: 480 }), false);
  assert.equal(isValidPhotoMeta({ type: "image/png", size: 9 * 1024 * 1024, width: 640, height: 480 }), false);
  assert.equal(isValidPhotoMeta({ type: "image/webp", size: 1024, width: 100, height: 100 }), false);
});

test("verifies Razorpay signatures and rejects tampering", () => {
  const signature = razorpaySignature("order_123|pay_456", "test-secret");
  assert.equal(verifyRazorpaySignature("order_123|pay_456", signature, "test-secret"), true);
  assert.equal(verifyRazorpaySignature("order_123|pay_457", signature, "test-secret"), false);
  assert.equal(verifyRazorpaySignature("order_123|pay_456", "bad", "test-secret"), false);
});

test("fulfills only captured, exact INR payments without refunds", () => {
  const expected = { paymentId: "pay_456", orderId: "order_123", amountPaise: 4000 };
  const captured = { id: "pay_456", order_id: "order_123", amount: 4000, currency: "INR", status: "captured", captured: true, amount_refunded: 0 };
  assert.equal(isCapturedPayment(captured, expected), true);
  assert.equal(isCapturedPayment({ ...captured, amount: 5000 }, expected), false);
  assert.equal(isCapturedPayment({ ...captured, status: "authorized" }, expected), false);
  assert.equal(isCapturedPayment({ ...captured, amount_refunded: 4000 }, expected), false);
});
