import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { FieldValue, db, sendEmail, secondsNow } from "@/lib/server";
import { isCapturedPayment, verifyRazorpaySignature } from "@/lib/payment-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function verified(raw: Buffer, signature: string, secret: string) {
  return verifyRazorpaySignature(raw.toString("utf8"), signature, secret);
}

async function razorpay(path: string) {
  const key = process.env.RAZORPAY_KEY_ID?.trim();
  const secret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!key || !secret) throw new Error("Payment credentials are unavailable.");
  const response = await fetch(`https://api.razorpay.com/v1/${path}`, {
    headers: { authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}` },
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`Payment provider returned ${response.status}.`);
  return await response.json() as Record<string, unknown>;
}

async function grantPromotion(orderId: string, paymentId: string, amount: number) {
  const store = db();
  const orderRef = store.collection("payments").doc(orderId);
  const receiptRef = store.collection("paymentReceipts").doc(paymentId);
  const result = await store.runTransaction(async (tx) => {
    const [order, receipt] = await Promise.all([tx.get(orderRef), tx.get(receiptRef)]);
    if (!order.exists) return { state: "unmatched" as const };
    if (order.get("status") === "paid" || receipt.exists) return { state: "duplicate" as const };
    const row = order.data()!;
    if (row.kind !== "promotion" || Number(row.amountPaise) !== amount || amount !== 4000) return { state: "review" as const };
    const listingRef = store.collection("listings").doc(String(row.listingId));
    const listing = await tx.get(listingRef);
    if (!listing.exists || listing.get("sellerUid") !== row.uid || listing.get("status") !== "active") return { state: "review" as const };
    tx.create(receiptRef, { uid: row.uid, orderId, kind: "promotion", listingId: row.listingId, amountPaise: amount, paidAt: FieldValue.serverTimestamp() });
    tx.update(orderRef, { status: "paid", paymentId, verifiedAt: FieldValue.serverTimestamp() });
    tx.update(listingRef, { promotedUntil: Math.max(secondsNow(), Number(listing.get("promotedUntil") || 0)) + 172800, promotionStatus: "active", promotionPaymentId: paymentId });
    return { state: "paid" as const, listingId: String(row.listingId) };
  });
  if (result.state === "paid") await sendEmail("promotion-payment-succeeded", { listing_id: result.listingId, payment_id: paymentId, amount: "₹40" });
  return result.state;
}

async function syncSub(subscriptionId: string, paymentId?: string) {
  const store = db();
  const subRef = store.collection("subscriptions").doc(subscriptionId);
  const saved = await subRef.get();
  if (!saved.exists || typeof saved.get("uid") !== "string") return "unmatched";
  const uid = String(saved.get("uid"));
  const remote = await razorpay(`subscriptions/${subscriptionId}`);
  if (remote.id !== subscriptionId || remote.plan_id !== saved.get("planId") || Number(remote.quantity || 1) !== 1) return "review";
  const status = String(remote.status || "unknown");
  const paidCount = Number(remote.paid_count || 0);
  const expiry = Number(remote.current_end || 0);
  const validPaidPeriod = paidCount > 0 && expiry > secondsNow() && ["active", "authenticated", "completed", "cancelled"].includes(status);
  let savedExpiry = expiry;
  let savedFeatureExpiry = 0;
  let newPaidPeriod = false;
  await store.runTransaction(async (tx) => {
    const current = await tx.get(subRef);
    if (!current.exists || current.get("uid") !== uid) return;
    const membershipRef = store.collection("memberships").doc(uid);
    const membershipSnap = await tx.get(membershipRef);
    const receipt = paymentId ? store.collection("paymentReceipts").doc(paymentId) : null;
    const receiptSnap = receipt ? await tx.get(receipt) : null;
    const previousPaid = Number(current.get("paidCount") || 0);
    newPaidPeriod = paidCount > previousPaid;
    savedExpiry = Math.max(Number(current.get("expiresAt") || 0), paidCount > Number(current.get("paidCount") || 0) ? expiry : 0);
    savedFeatureExpiry = newPaidPeriod && validPaidPeriod
      ? Math.min(expiry, secondsNow() + 30 * 86400)
      : Number(membershipSnap.get("featureExpiresAt") || 0);
    tx.update(subRef, { status, paidCount: Math.max(Number(current.get("paidCount") || 0), paidCount), expiresAt: savedExpiry, checkedAt: FieldValue.serverTimestamp() });
    tx.set(membershipRef, {
      uid, subscriptionId, amountPaise: 13700,
      status: validPaidPeriod ? status : status === "halted" ? "payment-failed" : status,
      paidCount: Math.max(Number(current.get("paidCount") || 0), paidCount),
      expiresAt: savedExpiry, featureExpiresAt: savedFeatureExpiry,
      cancelAtPeriodEnd: Boolean(remote.cancel_at_cycle_end) || status === "cancelled",
      updatedAt: FieldValue.serverTimestamp(), verifiedAt: validPaidPeriod ? FieldValue.serverTimestamp() : null,
    }, { merge: true });
    if (receipt && receiptSnap && !receiptSnap.exists) {
      tx.create(receipt, { uid, subscriptionId, kind: "membership", paymentId, amountPaise: 13700, paidAt: FieldValue.serverTimestamp() });
    }
  });
  if (validPaidPeriod && savedFeatureExpiry > secondsNow()) {
    const activeListings = await store.collection("listings").where("sellerUid", "==", uid).where("status", "==", "active").get();
    const batch = store.batch();
    activeListings.docs.forEach((doc) => batch.update(doc.ref, { memberPromotedUntil: savedFeatureExpiry }));
    if (!activeListings.empty) await batch.commit();
  }
  if (validPaidPeriod && newPaidPeriod) {
    await sendEmail("membership-payment-succeeded", { user_uid: uid, payment_id: paymentId || "verified subscription", amount: "₹137", expires_at: new Date(savedExpiry * 1000).toISOString() });
    return "paid";
  }
  if (["halted", "pending"].includes(status)) await sendEmail("membership-payment-failed", { user_uid: uid, subscription_id: subscriptionId, amount: "₹137", provider_status: status });
  return status;
}

async function handleEvent(event: Record<string, unknown>) {
  const store = db();
  const type = String(event.event || "");
  const payload = event.payload as Record<string, unknown> | undefined;
  if (!payload) return "ignored";
  if (type === "payment.captured" || type === "payment.failed") {
    const payment = (payload.payment as { entity?: Record<string, unknown> } | undefined)?.entity;
    if (!payment) throw new Error("Payment event is missing its record.");
    const pid = String(payment.id || "");
    const oid = String(payment.order_id || "");
    if (!/^pay_[A-Za-z0-9]+$/.test(pid)) return "ignored";
    if (payment.subscription_id && typeof payment.subscription_id === "string") {
      if (type === "payment.failed") {
        const subscription = await store.collection("subscriptions").doc(payment.subscription_id).get();
        if (subscription.exists) {
          const uid = String(subscription.get("uid"));
          await store.collection("memberships").doc(uid).set({ status: "payment-failed", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
          await sendEmail("membership-payment-failed", { user_uid: uid, payment_id: pid, amount: "₹137", provider_status: String(payment.status || "failed") });
        }
        return "failed";
      }
      const fresh = await razorpay(`payments/${pid}`);
      if (!isCapturedPayment(fresh, { paymentId: pid, orderId: "", amountPaise: 13700, subscriptionId: payment.subscription_id })) return "review";
      return await syncSub(payment.subscription_id, pid);
    }
    if (!/^order_[A-Za-z0-9]+$/.test(oid)) return "ignored";
    const saved = await store.collection("payments").doc(oid).get();
    if (!saved.exists) return "unmatched";
    if (type === "payment.failed") {
      if (saved.get("status") === "created") {
        await saved.ref.update({ status: "failed", paymentId: pid, failedAt: FieldValue.serverTimestamp() });
        await sendEmail("promotion-payment-failed", { listing_id: saved.get("listingId"), payment_id: pid, amount: "₹40", provider_status: String(payment.status || "failed") });
      }
      return "failed";
    }
    const fresh = await razorpay(`payments/${pid}`);
    const amount = Number(saved.get("amountPaise"));
    if (!isCapturedPayment(fresh, { paymentId: pid, orderId: oid, amountPaise: amount })) return "review";
    return await grantPromotion(oid, pid, amount);
  }
  if (type.startsWith("subscription.")) {
    const subscription = (payload.subscription as { entity?: Record<string, unknown> } | undefined)?.entity;
    const id = String(subscription?.id || "");
    if (!/^sub_[A-Za-z0-9]+$/.test(id)) return "ignored";
    const result = await syncSub(id);
    return result;
  }
  return "ignored";
}

export async function POST(request: NextRequest) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET || "";
  if (!secret) return NextResponse.json({ status: "disabled" }, { status: 503 });
  const raw = Buffer.from(await request.arrayBuffer());
  if (!raw.length || raw.length > 128 * 1024) return NextResponse.json({ status: "invalid-length" }, { status: 400 });
  const signature = request.headers.get("x-razorpay-signature") || "";
  if (!verified(raw, signature, secret)) return NextResponse.json({ status: "invalid-signature" }, { status: 401 });
  let event: Record<string, unknown>;
  try { event = JSON.parse(raw.toString("utf8")) as Record<string, unknown>; }
  catch { return NextResponse.json({ status: "invalid-json" }, { status: 400 }); }
  const eventId = request.headers.get("x-razorpay-event-id") || createHash("sha256").update(raw).digest("hex");
  if (eventId.length > 250) return NextResponse.json({ status: "invalid-event-id" }, { status: 400 });
  const eventKey = createHash("sha256").update(eventId).digest("hex");
  const eventRef = db().collection("webhookEvents").doc(eventKey);
  const token = createHash("sha256").update(`${Date.now()}:${Math.random()}`).digest("hex");
  const claim = await db().runTransaction(async (tx) => {
    const existing = await tx.get(eventRef);
    const now = secondsNow();
    if (existing.exists && existing.get("status") === "done") return "duplicate";
    if (existing.exists && existing.get("status") === "processing" && Number(existing.get("leaseUntil") || 0) > now) return "busy";
    tx.set(eventRef, { status: "processing", lease: token, leaseUntil: now + 90, receivedAt: existing.get("receivedAt") || FieldValue.serverTimestamp(), type: String(event.event || "unknown") }, { merge: true });
    return "claimed";
  });
  if (claim === "duplicate") return NextResponse.json({ status: "duplicate" });
  if (claim === "busy") return NextResponse.json({ status: "processing" }, { status: 503 });
  try {
    const outcome = await handleEvent(event);
    await db().runTransaction(async (tx) => {
      const current = await tx.get(eventRef);
      if (current.get("lease") === token) tx.update(eventRef, { status: "done", outcome, finishedAt: FieldValue.serverTimestamp(), leaseUntil: FieldValue.delete() });
    });
    return NextResponse.json({ status: outcome });
  } catch (error) {
    await eventRef.set({ status: "pending", lastError: error instanceof Error ? error.name : "UnknownError", nextAttemptAt: secondsNow() + 30 }, { merge: true });
    console.error("Razorpay webhook processing failed", error instanceof Error ? error.name : "unknown");
    return NextResponse.json({ status: "retry" }, { status: 503 });
  }
}
