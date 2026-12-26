import { createHmac, timingSafeEqual } from "node:crypto";

export function razorpaySignature(payload: string, secret: string) {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

export function verifyRazorpaySignature(payload: string, signature: unknown, secret: string) {
  if (!secret || typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(razorpaySignature(payload, secret), "hex");
  const received = Buffer.from(signature, "hex");
  return expected.length === received.length && timingSafeEqual(expected, received);
}

export function isCapturedPayment(value: Record<string, unknown>, expected: { paymentId: string; orderId: string; amountPaise: number; subscriptionId?: string }) {
  return value.id === expected.paymentId
    && (expected.subscriptionId ? value.subscription_id === expected.subscriptionId : value.order_id === expected.orderId)
    && Number(value.amount) === expected.amountPaise
    && value.currency === "INR"
    && value.status === "captured"
    && value.captured === true
    && Number(value.amount_refunded || 0) === 0;
}
