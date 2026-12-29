import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { NextRequest } from "next/server";
import {
  ApiError, FieldValue, assertAdmin, cloudinaryClient, db, fail, identity, razorpay,
  rateLimit, reply, requiredString, safeListing, secondsNow, sendEmail, serverTimestamp,
  verifyCloudinaryImages,
} from "@/lib/server";
import { inspectMessage } from "@/lib/moderation";
import { cloudinaryUploadParams, getProviderReadiness } from "@/lib/config-readiness";
import { isCapturedPayment, verifyRazorpaySignature } from "@/lib/payment-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Data = Record<string, unknown>;
const appDb = () => db();

function numberIn(value: unknown, label: string, low: number, high: number) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < low || num > high) throw new ApiError(400, `${label} is out of range.`);
  return Math.round(num);
}

function safeProfile(row: FirebaseFirestore.DocumentData, uid: string) {
  return { uid, name: row.name, role: row.role, photo: row.photo || null, status: row.status || "active" };
}

async function userProfile(uid: string) {
  const snap = await appDb().collection("profiles").doc(uid).get();
  if (!snap.exists) throw new ApiError(409, "Finish your profile before continuing.");
  if (snap.get("status") === "suspended") throw new ApiError(403, "This account is suspended. Contact support for help.");
  return snap.data()!;
}

async function auditAdmin(uid: string, action: string, targetType: string, targetId: string, detail: Record<string, unknown> = {}) {
  await appDb().collection("auditLogs").add({
    adminUid: uid, action, targetType, targetId, detail, createdAt: serverTimestamp(),
  });
}

async function checkPhotos(uid: string, ids: unknown[], folder: string) {
  return verifyCloudinaryImages(uid, ids, folder);
}

async function createMembership(uid: string) {
  const store = appDb();
  const existing = await store.collection("memberships").doc(uid).get();
  if (existing.exists && Number(existing.get("expiresAt") || 0) > secondsNow()) {
    throw new ApiError(409, "A membership is already active or being checked. Refresh its status first.");
  }
  const cacheId = createHash("sha256").update(process.env.RAZORPAY_KEY_ID || "unset").digest("hex").slice(0, 16);
  const cacheRef = store.collection("privatePaymentConfig").doc(`trusted-${cacheId}-13700`);
  let planId = (await cacheRef.get()).get("planId") as string | undefined;
  if (!planId) {
    const plan = await razorpay("plans", {
      period: "monthly", interval: 1,
      item: { name: "Trusted membership", amount: 13700, currency: "INR" },
    });
    if (typeof plan.id !== "string" || !/^plan_[A-Za-z0-9]+$/.test(plan.id)) throw new ApiError(502, "Razorpay returned an invalid plan.");
    planId = plan.id;
    await cacheRef.set({ planId, amountPaise: 13700, updatedAt: serverTimestamp() });
  }
  const now = secondsNow();
  const subscription = await razorpay("subscriptions", {
    plan_id: planId, total_count: 60, quantity: 1, customer_notify: 1, expire_by: now + 1800,
  });
  if (typeof subscription.id !== "string" || !/^sub_[A-Za-z0-9]+$/.test(subscription.id)
    || subscription.plan_id !== planId || Number(subscription.quantity || 1) !== 1) {
    throw new ApiError(502, "Razorpay returned an invalid subscription.");
  }
  await store.collection("subscriptions").doc(subscription.id).create({
    uid, planId, amountPaise: 13700, status: "created", paidCount: 0, createdAt: serverTimestamp(),
  });
  await store.collection("memberships").doc(uid).set({
    uid, subscriptionId: subscription.id, status: "created", amountPaise: 13700,
    expiresAt: 0, cancelAtPeriodEnd: false, updatedAt: serverTimestamp(),
  });
  return { key: process.env.RAZORPAY_KEY_ID, subscription_id: subscription.id, amount: 13700, currency: "INR" };
}

async function syncMembership(uid: string, subscriptionId: string) {
  if (!/^sub_[A-Za-z0-9]+$/.test(subscriptionId)) throw new ApiError(400, "Membership reference is invalid.");
  const store = appDb();
  const subRef = store.collection("subscriptions").doc(subscriptionId);
  const subSnap = await subRef.get();
  if (!subSnap.exists || subSnap.get("uid") !== uid) throw new ApiError(404, "Membership was not found.");
  const remote = await razorpay(`subscriptions/${subscriptionId}`);
  if (remote.id !== subscriptionId || remote.plan_id !== subSnap.get("planId") || Number(remote.quantity || 1) !== 1) {
    throw new ApiError(502, "Membership details did not match the saved payment.");
  }
  const status = String(remote.status || "unknown");
  const paidCount = Number(remote.paid_count || 0);
  const expiry = Number(remote.current_end || 0);
  const active = paidCount > 0 && expiry > secondsNow() && ["active", "authenticated", "completed", "cancelled"].includes(status);
  let expiryToUse = expiry;
  let featureExpiryToUse = 0;
  await store.runTransaction(async (tx) => {
    const membershipRef = store.collection("memberships").doc(uid);
    const [latest, existingMembership] = await Promise.all([tx.get(subRef), tx.get(membershipRef)]);
    if (!latest.exists || latest.get("uid") !== uid) throw new ApiError(404, "Membership was not found.");
    const existingPaid = Number(latest.get("paidCount") || 0);
    const updatedExpiry = paidCount > existingPaid ? expiry : Math.max(Number(latest.get("expiresAt") || 0), expiry);
    const featureExpiry = paidCount > existingPaid && active ? Math.min(expiry, secondsNow() + 30 * 86400) : Number(existingMembership.get("featureExpiresAt") || 0);
    expiryToUse = updatedExpiry;
    featureExpiryToUse = featureExpiry;
    tx.update(subRef, { status, paidCount: Math.max(existingPaid, paidCount), expiresAt: updatedExpiry, checkedAt: serverTimestamp() });
    tx.set(membershipRef, {
      uid, subscriptionId, status: active ? status : status === "halted" ? "payment-failed" : status,
      amountPaise: 13700, paidCount: Math.max(existingPaid, paidCount), expiresAt: updatedExpiry,
      featureExpiresAt: featureExpiry,
      cancelAtPeriodEnd: status === "cancelled", verifiedAt: active ? serverTimestamp() : null,
      updatedAt: serverTimestamp(),
    }, { merge: true });
  });
  if (active && featureExpiryToUse > secondsNow()) {
    const listings = await store.collection("listings").where("sellerUid", "==", uid).where("status", "==", "active").get();
    const batch = store.batch();
    for (const listing of listings.docs) batch.update(listing.ref, { memberPromotedUntil: featureExpiryToUse });
    if (!listings.empty) await batch.commit();
  }
  return { status: active ? status : status === "halted" ? "payment-failed" : status, expiresAt: expiryToUse, featureExpiresAt: featureExpiryToUse, paidCount };
}

async function providerPayment(paymentId: string, orderId: string, amount: number) {
  if (!/^pay_[A-Za-z0-9]+$/.test(paymentId) || !/^order_[A-Za-z0-9]+$/.test(orderId)) return false;
  const pay = await razorpay(`payments/${paymentId}`);
  return isCapturedPayment(pay, { paymentId, orderId, amountPaise: amount });
}

async function fulfillPromotion(orderId: string, paymentId: string, amount: number) {
  const store = appDb();
  const orderRef = store.collection("payments").doc(orderId);
  const receiptRef = store.collection("paymentReceipts").doc(paymentId);
  const result = await store.runTransaction(async (tx) => {
    const [orderSnap, receiptSnap] = await Promise.all([tx.get(orderRef), tx.get(receiptRef)]);
    if (!orderSnap.exists) return { state: "unmatched" as const };
    if (orderSnap.get("status") === "paid" || receiptSnap.exists) return { state: "duplicate" as const };
    const row = orderSnap.data()!;
    if (row.kind !== "promotion" || row.amountPaise !== amount || amount !== 4000) return { state: "review" as const };
    const listingRef = store.collection("listings").doc(String(row.listingId));
    const listingSnap = await tx.get(listingRef);
    if (!listingSnap.exists || listingSnap.get("sellerUid") !== row.uid || listingSnap.get("status") !== "active") return { state: "review" as const };
    const now = secondsNow();
    const existingUntil = Number(listingSnap.get("promotedUntil") || 0);
    tx.create(receiptRef, { uid: row.uid, orderId, kind: "promotion", amountPaise: amount, listingId: row.listingId, paidAt: serverTimestamp() });
    tx.update(orderRef, { status: "paid", paymentId, verifiedAt: serverTimestamp() });
    tx.update(listingRef, { promotedUntil: Math.max(now, existingUntil) + 2 * 86400, promotionStatus: "active", promotionPaymentId: paymentId });
    return { state: "paid" as const, uid: String(row.uid), listingId: String(row.listingId) };
  });
  if (result.state === "paid") await sendEmail("promotion-payment-succeeded", { listing_id: result.listingId, payment_id: paymentId, amount: "₹40" });
  return result;
}

async function makeChatId(listingId: string, a: string, b: string) {
  const participants = [a, b].sort();
  return createHash("sha256").update(`${listingId}:${participants.join(":")}`).digest("hex");
}

async function orderDto(orderId: string, row: FirebaseFirestore.DocumentData, viewer: string) {
  const store = appDb();
  const listing = await store.collection("listings").doc(row.listingId).get();
  const safe = {
    id: orderId, listingId: row.listingId, listingTitle: listing.get("title") || "Item",
    buyerUid: row.buyerUid, sellerUid: row.sellerUid, status: row.status,
    deliveryPartnerUid: row.deliveryPartnerUid || "",
    deliveryStatus: row.deliveryStatus || "pickup", createdAt: row.createdAt,
    deliveryFeePaise: row.deliveryFeePaise || 0,
    pickupBlock: viewer === row.buyerUid || viewer === row.sellerUid || viewer === row.deliveryPartnerUid ? row.pickupBlock || "" : "",
    deliveryDropBlock: viewer === row.buyerUid || viewer === row.deliveryPartnerUid ? row.deliveryDropBlock || "" : "",
    buyerOtp: viewer === row.buyerUid && row.status !== "completed" ? row.buyerOtp || "" : "",
    chatId: row.chatId || "",
  };
  return safe;
}

async function createOrder(uid: string, data: Data) {
  const store = appDb();
  const listingId = requiredString(data.listingId, "Listing", 100);
  const listingRef = store.collection("listings").doc(listingId);
  const listingSnap = await listingRef.get();
  if (!listingSnap.exists || listingSnap.get("status") !== "active") throw new ApiError(404, "This listing is no longer available.");
  const listing = listingSnap.data()!;
  if (listing.sellerUid === uid) throw new ApiError(400, "You cannot order your own item.");
  if (Number(listing.startAt) > secondsNow() || Number(listing.endAt) < secondsNow()) throw new ApiError(410, "This listing has expired.");
  const seller = await store.collection("profiles").doc(listing.sellerUid).get();
  const buyerPrivate = await store.collection("privateProfiles").doc(uid).get();
  const sellerPrivate = await store.collection("privateProfiles").doc(String(listing.sellerUid)).get();
  if (!seller.exists || seller.get("status") === "suspended") throw new ApiError(409, "The seller is unavailable.");
  const orderRef = store.collection("orders").doc();
  const chatId = await makeChatId(listingId, uid, listing.sellerUid);
  const orderMessageRef = store.collection("chats").doc(chatId).collection("messages").doc();
  const otp = String(randomBytes(4).readUInt32BE(0) % 1000000).padStart(6, "0");
  const salt = randomBytes(16).toString("hex");
  const otpHash = createHash("sha256").update(`${salt}:${otp}`).digest("hex");
  const wantsDelivery = data.deliveryRequested === true;
  const partnerId = wantsDelivery && typeof data.deliveryPartnerUid === "string" ? data.deliveryPartnerUid : "";
  let partnerFeePaise = 0;
  if (wantsDelivery && partnerId) {
    const partner = await store.collection("profiles").doc(partnerId).get();
    if (!partner.exists || partner.get("role") !== "delivery-partner" || partner.get("deliveryApproved") !== true) {
      throw new ApiError(400, "That delivery partner is not approved or available.");
    }
    const p = await store.collection("privateProfiles").doc(partnerId).get();
    partnerFeePaise = numberIn(p.get("preferredFeePaise") || 0, "Delivery fee", 0, 10000000);
  }
  if (wantsDelivery && !partnerId) throw new ApiError(400, "Choose an approved delivery partner or select pickup.");
  const orderRow = {
    buyerUid: uid, sellerUid: listing.sellerUid, listingId,
    status: "placed", deliveryStatus: wantsDelivery ? "awaiting-seller" : "pickup",
    deliveryRequested: wantsDelivery, deliveryPartnerUid: partnerId || "",
    deliveryFeePaise: partnerFeePaise,
    pickupBlock: String(listing.pickupBlock || "Seller will share pickup details in the app"),
    deliveryDropBlock: wantsDelivery ? String(buyerPrivate.get("blockHome") || data.deliveryDropBlock || "") : "",
    buyerOtp: otp, buyerOtpSalt: salt, buyerOtpHash: otpHash,
    chatId, createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
  };
  await store.runTransaction(async (tx) => {
    const [freshListing, existing] = await Promise.all([
      tx.get(listingRef), tx.get(store.collection("orders").where("buyerUid", "==", uid).where("listingId", "==", listingId).where("status", "in", ["placed", "accepted", "out-for-delivery"]).limit(1)),
    ]);
    if (!freshListing.exists || freshListing.get("status") !== "active") throw new ApiError(409, "This listing is no longer available.");
    if (!existing.empty) throw new ApiError(409, "You already have an open order for this item.");
    tx.create(orderRef, orderRow);
    tx.set(store.collection("chats").doc(chatId), {
      listingId, participants: [uid, listing.sellerUid].sort(), orderId: orderRef.id,
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(), lastMessage: "Order placed",
      [`unread_${listing.sellerUid}`]: FieldValue.increment(1),
    }, { merge: true });
    tx.create(orderMessageRef, {
      senderUid: "", text: "Order placed", system: true, read: false, createdAt: serverTimestamp(),
    });
    tx.set(store.collection("notifications").doc(), {
      uid: listing.sellerUid, type: "order", title: "A buyer placed an order",
      body: String(listing.title).slice(0, 80), orderId: orderRef.id, read: false, createdAt: serverTimestamp(),
    });
  });
  await sendEmail("order-placed", {
    order_id: orderRef.id,
    listing_title: String(listing.title),
    seller_name: String(listing.sellerName || seller.get("name") || "Seller"),
    seller_phone: String(sellerPrivate.get("phone") || "Not available"),
    delivery_requested: wantsDelivery ? "yes" : "no",
  });
  return { order: await orderDto(orderRef.id, { ...orderRow, pickupBlock: orderRow.pickupBlock }, uid), pickupMessage: "If you buy an item, you must pick it up from the seller’s specified pickup location unless delivery is separately accepted and arranged." };
}

async function action(user: Awaited<ReturnType<typeof identity>>, data: Data) {
  const store = appDb();
  const uid = user.uid;
  const op = requiredString(data.action, "Action", 80);
  const limits: Record<string, [number, number]> = {
    "listing.create": [5, 3600], "order.create": [8, 60], "chat.send": [30, 60],
    "listing.improve": [10, 60], "report.create": [10, 3600], "promotion.create": [3, 60], "membership.create": [3, 3600],
    "uploads.sign": [30, 60], "profile.save": [5, 3600], "delivery.partner.apply": [3, 3600],
  };
  if (limits[op]) await rateLimit(uid, op, limits[op][0], limits[op][1]);
  if (!op.startsWith("admin.") && !["profile.me", "profile.save", "profile.delete.request"].includes(op)) {
    const existing = await store.collection("profiles").doc(uid).get();
    if (existing.exists && existing.get("status") === "suspended") throw new ApiError(403, "This account is suspended. Contact support for help.");
  }

  if (op === "profile.save") {
    if (data.termsAccepted !== true) throw new ApiError(400, "Accept the Terms and Privacy Policy to create your profile.");
    const name = requiredString(data.name, "Full name", 100);
    const phone = requiredString(data.phone, "Phone number", 32).replace(/[^\d+]/g, "");
    if (!/^(?:\+?91)?[6-9]\d{9}$/.test(phone)) throw new ApiError(400, "Enter a valid Indian phone number.");
    let photo: { publicId: string; url: string } | null = null;
    if (typeof data.photoPublicId === "string" && data.photoPublicId) {
      const { client } = cloudinaryClient();
      const image = await client.api.resource(data.photoPublicId, { resource_type: "image" }) as Record<string, unknown>;
      if (!String(image.public_id || "").startsWith(`marketplace/profiles/${uid}/`) || !["jpg", "jpeg", "png", "webp", "avif"].includes(String(image.format || "").toLowerCase()) || Number(image.bytes) > 8 * 1024 * 1024
        || Number(image.width) < 200 || Number(image.height) < 200 || Number(image.width) > 6000 || Number(image.height) > 6000 || typeof image.secure_url !== "string") {
        throw new ApiError(400, "The profile photo did not pass the image checks.");
      }
      photo = { publicId: String(image.public_id), url: String(image.secure_url) };
    }
    const now = serverTimestamp();
    const existing = await store.collection("profiles").doc(uid).get();
    if (existing.exists && existing.get("status") === "suspended") throw new ApiError(403, "This account is suspended. Contact support for help.");
    const role = existing.exists ? String(existing.get("role") || "buyer") : "buyer";
    const oldPrivate = await store.collection("privateProfiles").doc(uid).get();
    const profile = { uid, name, role, photo: photo || existing.get("photo") || null, status: existing.get("status") || "active", createdAt: existing.get("createdAt") || now, updatedAt: now };
    await store.collection("profiles").doc(uid).set(profile, { merge: true });
    await store.collection("privateProfiles").doc(uid).set({
      email: String(user.email || ""), phone,
      phoneVerified: Boolean(user.phone_number && String(user.phone_number).replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "") === phone.replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "")),
      blockHome: role === "delivery-partner" ? String(oldPrivate.get("blockHome") || "") : "",
      preferredFeePaise: role === "delivery-partner" ? Number(oldPrivate.get("preferredFeePaise") || 0) : 0,
      availability: role === "delivery-partner" ? String(oldPrivate.get("availability") || "Available on request") : "",
      updatedAt: now,
    }, { merge: true });
    if (role === "delivery-partner" && !existing.get("deliveryApproved")) await store.collection("profiles").doc(uid).set({ deliveryApproved: false }, { merge: true });
    await sendEmail("new-registration", { user_name: name, user_email: String(user.email || ""), user_type: role });
    return { profile: safeProfile(profile, uid), deliveryApproval: role === "delivery-partner" ? "pending" : "not-required" };
  }

  if (op === "delivery.partner.apply") {
    const profile = await userProfile(uid);
    const privateRef = store.collection("privateProfiles").doc(uid);
    const privateProfile = await privateRef.get();
    if (!privateProfile.exists || !privateProfile.get("phone")) throw new ApiError(409, "Save your phone number in your account before applying.");
    if (profile.deliveryApproved === true) throw new ApiError(409, "This account is already approved for delivery work.");
    const blockHome = requiredString(data.blockHome, "Block or home", 160);
    const preferredFeePaise = numberIn(data.deliveryFeePaise ?? 0, "Preferred delivery fee", 0, 10000000);
    const availability = requiredString(data.availability, "Availability", 120);
    await privateRef.set({ blockHome, preferredFeePaise, availability, updatedAt: serverTimestamp() }, { merge: true });
    await store.collection("profiles").doc(uid).set({ role: "delivery-partner", deliveryApproved: false, updatedAt: serverTimestamp() }, { merge: true });
    await sendEmail("delivery-application", {
      user_name: String(profile.name || "Member"),
      user_email: String(privateProfile.get("email") || user.email || ""),
      user_type: "delivery-partner application",
      preferred_fee: String(Math.round(preferredFeePaise / 100)),
    });
    return { status: "pending", message: "Application sent. Admin approval is needed before you can accept delivery jobs." };
  }

  if (op === "profile.me") {
    const profile = await store.collection("profiles").doc(uid).get();
    const privateRow = await store.collection("privateProfiles").doc(uid).get();
    if (!profile.exists) return { profile: null };
    const membership = await store.collection("memberships").doc(uid).get();
    return {
      profile: { ...safeProfile(profile.data()!, uid), deliveryApproved: profile.get("deliveryApproved") === true },
      email: String(privateRow.get("email") || user.email || ""),
      phone: String(privateRow.get("phone") || ""), phoneVerified: privateRow.get("phoneVerified") === true,
      member: membership.exists ? { status: membership.get("status"), expiresAt: membership.get("expiresAt"), featureExpiresAt: membership.get("featureExpiresAt"), cancelAtPeriodEnd: membership.get("cancelAtPeriodEnd"), subscriptionId: membership.get("subscriptionId") } : null,
    };
  }

  if (op === "uploads.sign") {
    const purpose = requiredString(data.purpose, "Upload type", 20);
    if (!["profile", "listing", "chat"].includes(purpose)) throw new ApiError(400, "This upload type is not supported.");
    const scope = requiredString(data.scopeId || randomBytes(12).toString("hex"), "Upload scope", 100).replace(/[^A-Za-z0-9_-]/g, "");
    if (!scope) throw new ApiError(400, "Upload scope is invalid.");
    const { client, cloudName, apiKey, apiSecret, uploadPreset } = cloudinaryClient();
    const folder = `marketplace/${purpose === "profile" ? "profiles" : purpose === "listing" ? "listings" : "chats"}/${uid}/${scope}`;
    const publicId = randomBytes(18).toString("hex");
    const timestamp = secondsNow();
    const params = cloudinaryUploadParams(folder, publicId, timestamp, uploadPreset);
    return { cloudName, apiKey, folder, publicId: `${folder}/${publicId}`, timestamp, uploadPreset, signature: client.utils.api_sign_request(params, apiSecret) };
  }

  if (op === "listing.create") {
    const profile = await userProfile(uid);
    const title = requiredString(data.title, "Product name", 100);
    if (data.termsAccepted !== true) throw new ApiError(400, "Accept the listing terms before submitting.");
    const description = requiredString(data.description, "Description", 2400);
    const listingType = requiredString(data.listingType, "Product type", 20);
    if (!["new", "used"].includes(listingType)) throw new ApiError(400, "Choose new or second-hand.");
    const condition = listingType === "used" ? requiredString(data.condition, "Condition", 80) : "new";
    const category = requiredString(data.category, "Category", 60);
    const pricePaise = numberIn(data.pricePaise, "Price", 100, 100000000);
    const startAt = secondsNow();
    const endAt = numberIn(data.endAt, "End date", startAt + 3600, startAt + 90 * 86400);
    if (data.promote === true && endAt - startAt < 2 * 86400) throw new ApiError(400, "A promoted listing must be scheduled for at least 2 days.");
    const pickupBlock = requiredString(data.pickupBlock, "Pickup block or home details", 180);
    const photos = await checkPhotos(uid, data.photoPublicIds as unknown[], `marketplace/listings/${uid}`);
    const privateSeller = await store.collection("privateProfiles").doc(uid).get();
    if (!privateSeller.exists || !privateSeller.get("phone")) throw new ApiError(409, "Add your phone number to your private profile before listing.");
    const membership = await store.collection("memberships").doc(uid).get();
    const memberUntil = membership.exists && Number(membership.get("featureExpiresAt") || 0) > secondsNow()
      && Number(membership.get("paidCount") || 0) > 0 ? Number(membership.get("featureExpiresAt")) : 0;
    const ref = await store.collection("listings").add({
      sellerUid: uid, sellerName: String(profile.name), sellerPhoto: profile.photo || null,
      title, description, category, pricePaise, listingType, condition, photos, pickupBlock,
      startAt, endAt, promotionRequested: data.promote === true, promotionStatus: data.promote === true ? "requested" : "none",
      promotedUntil: 0, memberPromotedUntil: memberUntil, status: "active", moderationReason: "", createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    });
    await sendEmail("listing-published", { listing_id: ref.id, listing_title: title, seller_name: String(profile.name), listing_status: "live", promotion_requested: data.promote === true ? "₹40 for 2 days — payment needed" : "no" });
    return { listingId: ref.id, status: "active", message: data.promote === true
      ? "Your listing is live now. To activate the ₹40 promotion for 2 days, open My account and complete the payment."
      : "Your listing is live now and visible in search until its end date." };
  }

  if (op === "listing.mine") {
    const rows = await store.collection("listings").where("sellerUid", "==", uid).orderBy("createdAt", "desc").limit(50).get();
    return { listings: rows.docs.map((doc) => safeListing(doc.id, doc.data())) };
  }

  if (op === "listing.improve") {
    const title = requiredString(data.title, "Product name", 100);
    const description = typeof data.description === "string" ? data.description.slice(0, 2000) : "";
    const key = process.env.VELONA_API_KEY;
    if (!key) throw new ApiError(503, "AI description help is not configured yet.");
    const response = await fetch(`${(process.env.VELONA_BASE_URL || "https://velona.in/v1").replace(/\/$/, "")}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: process.env.VELONA_MODEL || "openai/gpt-6-luna", temperature: 0.3, max_tokens: 220,
        messages: [
          { role: "system", content: "Rewrite marketplace listing copy in simple, honest English. Keep only supplied facts. Never invent condition, warranty, delivery, ownership, authenticity, or product performance. Return only the description." },
          { role: "user", content: `Product: ${title}\nCurrent details: ${description}` },
        ] }), signal: AbortSignal.timeout(18000),
    });
    if (!response.ok) throw new ApiError(502, "AI description help is unavailable. Please try again later.");
    const result = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
    const improved = result.choices?.[0]?.message?.content?.trim();
    if (!improved || improved.length > 2400) throw new ApiError(502, "AI could not return a usable description.");
    return { description: improved };
  }

  if (op === "promotion.create") {
    const listingId = requiredString(data.listingId, "Listing", 100);
    const listing = await store.collection("listings").doc(listingId).get();
    if (!listing.exists || listing.get("sellerUid") !== uid || listing.get("status") !== "active" || listing.get("promotionRequested") !== true
      || Number(listing.get("startAt") || 0) > secondsNow() || Number(listing.get("endAt") || 0) < secondsNow()) throw new ApiError(403, "This listing is not ready for promotion.");
    if (Number(listing.get("endAt") || 0) < secondsNow() + 2 * 86400) throw new ApiError(409, "This listing needs at least 2 days left to receive the full promotion.");
    if (Number(listing.get("promotedUntil") || 0) > secondsNow()) throw new ApiError(409, "This listing already has an active promotion.");
    const order = await razorpay("orders", { amount: 4000, currency: "INR", receipt: randomBytes(12).toString("hex") });
    if (typeof order.id !== "string" || !/^order_[A-Za-z0-9]+$/.test(order.id) || order.amount !== 4000 || order.currency !== "INR") throw new ApiError(502, "Razorpay returned an invalid order.");
    await store.collection("payments").doc(order.id).create({ uid, kind: "promotion", listingId, amountPaise: 4000, currency: "INR", status: "created", createdAt: serverTimestamp() });
    return { key: process.env.RAZORPAY_KEY_ID, order_id: order.id, amount: 4000, currency: "INR" };
  }

  if (op === "promotion.verify") {
    const orderId = requiredString(data.orderId, "Payment order", 100);
    const paymentId = requiredString(data.paymentId, "Payment reference", 100);
    const secret = process.env.RAZORPAY_KEY_SECRET || "";
    if (!verifyRazorpaySignature(`${orderId}|${paymentId}`, data.signature, secret)) throw new ApiError(400, "Payment signature could not be verified.");
    const payment = await store.collection("payments").doc(orderId).get();
    if (!payment.exists || payment.get("uid") !== uid || payment.get("kind") !== "promotion") throw new ApiError(404, "Payment order was not found.");
    const valid = await providerPayment(paymentId, orderId, Number(payment.get("amountPaise")));
    if (!valid) {
      const remote = await razorpay(`payments/${paymentId}`);
      if (String(remote.status) === "failed") {
        await store.collection("payments").doc(orderId).update({ status: "failed", paymentId, failureCheckedAt: serverTimestamp() });
        await sendEmail("promotion-payment-failed", { listing_id: payment.get("listingId"), payment_id: paymentId, amount: "₹40", provider_status: String(remote.status) });
      }
      return { status: "pending", message: "Payment is not confirmed yet. Refresh status before trying again." };
    }
    const result = await fulfillPromotion(orderId, paymentId, Number(payment.get("amountPaise")));
    return { status: result.state, message: result.state === "paid" ? "Payment verified. Your promotion is active for 2 days." : "Payment is being reviewed. Please contact support before paying again." };
  }

  if (op === "membership.create") return await createMembership(uid);

  if (op === "membership.status" || op === "membership.cancel") {
    const membership = await store.collection("memberships").doc(uid).get();
    if (!membership.exists) return { status: "none", expiresAt: 0 };
    const sid = String(membership.get("subscriptionId") || "");
    if (op === "membership.cancel") {
      const saved = await store.collection("subscriptions").doc(sid).get();
      if (!saved.exists || saved.get("uid") !== uid) throw new ApiError(404, "Membership payment was not found.");
      const remote = await razorpay(`subscriptions/${sid}`);
      if (!remote.id || remote.id !== sid) throw new ApiError(502, "Could not confirm the membership.");
      if (!["cancelled", "completed", "expired"].includes(String(remote.status))) {
        await razorpay(`subscriptions/${sid}/cancel`, { cancel_at_cycle_end: 1 });
      }
    }
    const result = await syncMembership(uid, sid);
    if (op === "membership.cancel") await store.collection("memberships").doc(uid).set({ cancelAtPeriodEnd: true, updatedAt: serverTimestamp() }, { merge: true });
    const latest = await store.collection("memberships").doc(uid).get();
    return { ...result, cancelAtPeriodEnd: latest.get("cancelAtPeriodEnd") === true };
  }

  if (op === "order.create") return await createOrder(uid, data);

  if (op === "order.list") {
    const [buyers, sellers] = await Promise.all([
      store.collection("orders").where("buyerUid", "==", uid).orderBy("createdAt", "desc").limit(30).get(),
      store.collection("orders").where("sellerUid", "==", uid).orderBy("createdAt", "desc").limit(30).get(),
    ]);
    const docs = [...new Map([...buyers.docs, ...sellers.docs].map((doc) => [doc.id, doc])).values()];
    const items = await Promise.all(docs.map((doc) => orderDto(doc.id, doc.data(), uid)));
    return { orders: items.sort((a, b) => Number(b.createdAt?.seconds || 0) - Number(a.createdAt?.seconds || 0)) };
  }

  if (op === "order.delivery-agree") {
    const orderId = requiredString(data.orderId, "Order", 100);
    const ref = store.collection("orders").doc(orderId);
    const snap = await ref.get();
    if (!snap.exists || snap.get("sellerUid") !== uid || snap.get("deliveryRequested") !== true) throw new ApiError(403, "This delivery request cannot be approved.");
    const partnerUid = String(snap.get("deliveryPartnerUid") || "");
    if (!partnerUid) throw new ApiError(409, "No delivery partner was selected.");
    await ref.update({ deliveryStatus: "offered", sellerAgreed: true, updatedAt: serverTimestamp() });
    const jobRef = store.collection("deliveryJobs").doc(orderId);
    await jobRef.set({ orderId, partnerUid, sellerUid: uid, buyerUid: snap.get("buyerUid"), status: "offered", createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
    await Promise.all([
      store.collection("notifications").add({ uid: partnerUid, type: "delivery-job", title: "A delivery request is waiting", body: "Open the app to accept or decline.", orderId, read: false, createdAt: serverTimestamp() }),
      store.collection("notifications").add({ uid: snap.get("buyerUid"), type: "delivery", title: "Seller accepted your delivery request", body: "An approved delivery partner has been invited. Pickup is still available if the partner declines.", orderId, read: false, createdAt: serverTimestamp() }),
    ]);
    return { status: "offered" };
  }

  if (op === "delivery.respond") {
    const orderId = requiredString(data.orderId, "Order", 100);
    const accepted = data.accepted === true;
    const jobRef = store.collection("deliveryJobs").doc(orderId);
    const job = await jobRef.get();
    if (!job.exists || job.get("partnerUid") !== uid || job.get("status") !== "offered") throw new ApiError(403, "This delivery job is not assigned to you.");
    const orderRef = store.collection("orders").doc(orderId);
    const status = accepted ? "accepted" : "declined";
    await store.runTransaction(async (tx) => {
      const fresh = await tx.get(jobRef);
      if (!fresh.exists || fresh.get("status") !== "offered") throw new ApiError(409, "This delivery request has changed.");
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists || orderSnap.get("deliveryPartnerUid") !== uid) throw new ApiError(409, "This delivery request has changed.");
      tx.update(jobRef, { status, respondedAt: serverTimestamp(), updatedAt: serverTimestamp() });
      tx.update(orderRef, { deliveryStatus: accepted ? "accepted" : "declined", status: accepted ? "accepted" : "placed", updatedAt: serverTimestamp() });
      if (accepted && typeof orderSnap.get("chatId") === "string") {
        tx.update(store.collection("chats").doc(String(orderSnap.get("chatId"))), { participants: FieldValue.arrayUnion(uid), updatedAt: serverTimestamp() });
      }
    });
    if (accepted) {
      const orderSnap = await orderRef.get();
      await Promise.all([
        store.collection("notifications").add({ uid: orderSnap.get("sellerUid"), type: "delivery", title: "Delivery partner accepted", body: "Open the app to coordinate the handover.", orderId, read: false, createdAt: serverTimestamp() }),
        store.collection("notifications").add({ uid: orderSnap.get("buyerUid"), type: "delivery", title: "Delivery partner accepted", body: "Open the app to coordinate the handover.", orderId, read: false, createdAt: serverTimestamp() }),
        sendEmail("delivery-partner-accepted", { order_id: orderId, delivery_partner_uid: uid }),
      ]);
    }
    return { status };
  }

  if (op === "delivery.jobs") {
    const rows = await store.collection("deliveryJobs").where("partnerUid", "==", uid).orderBy("createdAt", "desc").limit(30).get();
    const jobs = await Promise.all(rows.docs.map(async (doc) => {
      const order = await store.collection("orders").doc(String(doc.get("orderId"))).get();
      if (!order.exists) return null;
      const safe = await orderDto(order.id, order.data()!, uid);
      const status = String(doc.get("status"));
      const canAccessLocations = ["accepted", "out-for-delivery"].includes(status);
      return { ...safe, pickupBlock: canAccessLocations ? safe.pickupBlock : "", deliveryDropBlock: canAccessLocations ? safe.deliveryDropBlock : "", jobStatus: status };
    }));
    return { jobs: jobs.filter(Boolean) };
  }

  if (op === "delivery.start") {
    const orderId = requiredString(data.orderId, "Order", 100);
    const jobRef = store.collection("deliveryJobs").doc(orderId);
    const orderRef = store.collection("orders").doc(orderId);
    await store.runTransaction(async (tx) => {
      const [job, order] = await Promise.all([tx.get(jobRef), tx.get(orderRef)]);
      if (!job.exists || job.get("partnerUid") !== uid || job.get("status") !== "accepted" || !order.exists) throw new ApiError(403, "This delivery job is not ready to start.");
      tx.update(jobRef, { status: "out-for-delivery", pickupAt: serverTimestamp(), updatedAt: serverTimestamp() });
      tx.update(orderRef, { status: "out-for-delivery", deliveryStatus: "out-for-delivery", updatedAt: serverTimestamp() });
    });
    const order = await orderRef.get();
    await Promise.all([order.get("buyerUid"), order.get("sellerUid")].map((recipient) => store.collection("notifications").add({ uid: recipient, type: "delivery", title: "Item is on the way", body: "Open the app to follow the order.", orderId, read: false, createdAt: serverTimestamp() })));
    return { status: "out-for-delivery" };
  }

  if (op === "order.complete") {
    const orderId = requiredString(data.orderId, "Order", 100);
    const otp = requiredString(data.otp, "Buyer confirmation code", 10);
    const ref = store.collection("orders").doc(orderId);
    let listingId = "";
    let assignedPartner = false;
    await store.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new ApiError(404, "Order not found.");
      const row = snap.data()!;
      assignedPartner = row.deliveryPartnerUid === uid && ["accepted", "out-for-delivery"].includes(String(row.deliveryStatus));
      if (row.sellerUid !== uid && !assignedPartner) throw new ApiError(403, "Only the seller or assigned delivery partner can confirm handover.");
      if (row.deliveryPartnerUid && ["accepted", "out-for-delivery"].includes(String(row.deliveryStatus)) && row.sellerUid === uid) throw new ApiError(403, "The assigned delivery partner must confirm the handover.");
      if (["completed", "cancelled"].includes(String(row.status))) throw new ApiError(409, "This order is already closed.");
      const hash = createHash("sha256").update(`${row.buyerOtpSalt}:${otp}`).digest("hex");
      const a = Buffer.from(String(row.buyerOtpHash));
      const b = Buffer.from(hash);
      if (a.length !== b.length || !timingSafeEqual(a, b)) throw new ApiError(400, "That confirmation code does not match.");
      listingId = String(row.listingId);
      tx.update(ref, { status: "completed", deliveryStatus: assignedPartner ? "delivered" : "picked-up", completedAt: serverTimestamp(), updatedAt: serverTimestamp(), buyerOtp: FieldValue.delete(), buyerOtpHash: FieldValue.delete(), buyerOtpSalt: FieldValue.delete() });
      if (assignedPartner) tx.update(store.collection("deliveryJobs").doc(orderId), { status: "delivered", deliveredAt: serverTimestamp(), updatedAt: serverTimestamp() });
    });
    await sendEmail("order-completed", { order_id: orderId, listing_title: listingId });
    return { status: "completed" };
  }

  if (op === "order.cancel") {
    const orderId = requiredString(data.orderId, "Order", 100);
    const ref = store.collection("orders").doc(orderId);
    const snap = await ref.get();
    if (!snap.exists || (snap.get("buyerUid") !== uid && snap.get("sellerUid") !== uid)) throw new ApiError(404, "Order not found.");
    if (["out-for-delivery", "completed", "cancelled"].includes(String(snap.get("status")))) throw new ApiError(409, "This order can no longer be cancelled here.");
    await ref.update({ status: "cancelled", deliveryStatus: "cancelled", cancelledBy: uid, updatedAt: serverTimestamp() });
    await sendEmail("order-cancelled", { order_id: orderId, cancelled_by: uid });
    return { status: "cancelled" };
  }

  if (op === "delivery.partners") {
    const rows = await store.collection("profiles").where("role", "==", "delivery-partner").where("deliveryApproved", "==", true).where("status", "==", "active").limit(50).get();
    const partners = await Promise.all(rows.docs.map(async (doc) => {
      const privateRow = await store.collection("privateProfiles").doc(doc.id).get();
      return { ...safeProfile(doc.data(), doc.id), preferredFeePaise: privateRow.get("preferredFeePaise") || 0, availability: privateRow.get("availability") || "Available on request" };
    }));
    return { partners };
  }

  if (op === "chat.start") {
    const profile = await userProfile(uid);
    if (profile.role === "delivery-partner") throw new ApiError(403, "Delivery partners can chat only through an assigned order.");
    const listingId = requiredString(data.listingId, "Listing", 100);
    const listing = await store.collection("listings").doc(listingId).get();
    if (!listing.exists || listing.get("status") !== "active") throw new ApiError(404, "Listing not found.");
    const sellerUid = String(listing.get("sellerUid"));
    if (sellerUid === uid) throw new ApiError(400, "You cannot chat with yourself.");
    const blocked = await Promise.all([
      store.collection("blocks").doc(`${uid}_${sellerUid}`).get(),
      store.collection("blocks").doc(`${sellerUid}_${uid}`).get(),
    ]);
    if (blocked.some((x) => x.exists)) throw new ApiError(403, "Chat is unavailable because one user has blocked the other.");
    const chatId = await makeChatId(listingId, uid, sellerUid);
    await store.collection("chats").doc(chatId).set({ listingId, participants: [uid, sellerUid].sort(), updatedAt: serverTimestamp(), createdAt: serverTimestamp(), lastMessage: "" }, { merge: true });
    return { chatId };
  }

  if (op === "chat.list") {
    const rows = await store.collection("chats").where("participants", "array-contains", uid).orderBy("updatedAt", "desc").limit(40).get();
    const chats = await Promise.all(rows.docs.map(async (doc) => {
      const participants = (doc.get("participants") || []) as string[];
      const peerUid = participants.find((participant) => participant !== uid);
      const peer = peerUid ? await store.collection("profiles").doc(peerUid).get() : null;
      const photo = peer?.get("photo");
      return {
        id: doc.id, listingId: doc.get("listingId"), orderId: doc.get("orderId") || "",
        lastMessage: doc.get("lastMessage") || "", updatedAt: doc.get("updatedAt"),
        unread: Number(doc.get(`unread_${uid}`) || 0), peerName: String(peer?.get("name") || "Member"),
        peerPhoto: photo && typeof photo.url === "string" ? photo.url : null,
      };
    }));
    return { chats };
  }

  if (op === "chat.messages") {
    const chatId = requiredString(data.chatId, "Chat", 100);
    const chat = await store.collection("chats").doc(chatId).get();
    if (!chat.exists || !(chat.get("participants") as string[]).includes(uid)) throw new ApiError(404, "Chat not found.");
    const peers = (chat.get("participants") as string[]).filter((x) => x !== uid);
    const blocked = await Promise.all(peers.flatMap((peer) => [
      store.collection("blocks").doc(`${uid}_${peer}`).get(), store.collection("blocks").doc(`${peer}_${uid}`).get(),
    ]));
    if (blocked.some((x) => x.exists)) throw new ApiError(403, "Chat is unavailable because one user has blocked the other.");
    const msgs = await store.collection("chats").doc(chatId).collection("messages").orderBy("createdAt", "desc").limit(60).get();
    return { messages: msgs.docs.reverse().map((doc) => ({ id: doc.id, senderUid: doc.get("senderUid"), text: doc.get("text") || "", imageUrl: doc.get("imageUrl") || "", system: doc.get("system") === true, createdAt: doc.get("createdAt"), read: doc.get("read") === true })) };
  }

  if (op === "chat.send") {
    const chatId = requiredString(data.chatId, "Chat", 100);
    const text = typeof data.text === "string" ? data.text.slice(0, 1800) : "";
    const imagePublicId = typeof data.imagePublicId === "string" ? data.imagePublicId : "";
    if (!text.trim() && !imagePublicId) throw new ApiError(400, "Write a message or add an image.");
    const chatRef = store.collection("chats").doc(chatId);
    const chat = await chatRef.get();
    if (!chat.exists || !(chat.get("participants") as string[]).includes(uid)) throw new ApiError(404, "Chat not found.");
    const peers = (chat.get("participants") as string[]).filter((x) => x !== uid);
    const blocked = await Promise.all(peers.flatMap((peer) => [
      store.collection("blocks").doc(`${uid}_${peer}`).get(), store.collection("blocks").doc(`${peer}_${uid}`).get(),
    ]));
    if (blocked.some((x) => x.exists)) throw new ApiError(403, "This chat is blocked.");
    const scanned = inspectMessage(text);
    if (scanned.signals.length) {
      await store.collection("moderationEvents").add({ chatId, senderUid: uid, recipientUids: peers, signals: scanned.signals, messageHash: createHash("sha256").update(text).digest("hex"), createdAt: serverTimestamp(), reviewed: false });
    }
    if (scanned.blocked) return { blocked: true, notice: scanned.notice, text: "" };
    let image: { publicId: string; url: string } | null = null;
    if (imagePublicId) {
      const { client } = cloudinaryClient();
      const meta = await client.api.resource(imagePublicId, { resource_type: "image" }) as Record<string, unknown>;
      if (!String(meta.public_id || "").startsWith(`marketplace/chats/${uid}/`) || !["jpg", "jpeg", "png", "webp", "avif"].includes(String(meta.format || "").toLowerCase()) || Number(meta.bytes) > 8 * 1024 * 1024
        || Number(meta.width) < 320 || Number(meta.height) < 240 || typeof meta.secure_url !== "string") throw new ApiError(400, "This chat image did not pass the image checks.");
      image = { publicId: String(meta.public_id), url: String(meta.secure_url) };
    }
    const messageText = scanned.text;
    await store.runTransaction(async (tx) => {
      const fresh = await tx.get(chatRef);
      if (!fresh.exists || !(fresh.get("participants") as string[]).includes(uid)) throw new ApiError(404, "Chat not found.");
      const msgRef = chatRef.collection("messages").doc();
      tx.create(msgRef, { senderUid: uid, text: messageText, imageUrl: image?.url || "", createdAt: serverTimestamp(), read: false, phoneRedacted: scanned.phoneRedacted });
      if (scanned.phoneRedacted) {
        const warningRef = chatRef.collection("messages").doc();
        tx.create(warningRef, { senderUid: "system", text: "Phone-number sharing is not allowed in this chat.", imageUrl: "", createdAt: serverTimestamp(), read: false, system: true });
      }
      const unread = Object.fromEntries(peers.map((peer) => [`unread_${peer}`, FieldValue.increment(1)]));
      tx.update(chatRef, { ...unread, lastMessage: image ? "Photo" : messageText.slice(0, 120), updatedAt: serverTimestamp(), [`unread_${uid}`]: 0 });
    });
    if (scanned.phoneRedacted) {
      await Promise.all([uid, ...peers].map((recipient) => store.collection("notifications").add({ uid: recipient, type: "chat-safety", title: "Phone-number sharing was blocked", body: "Phone-number sharing is not allowed in this chat.", chatId, read: false, createdAt: serverTimestamp() })));
    }
    return { sent: true, notice: scanned.notice, text: messageText };
  }

  if (op === "chat.read") {
    const chatId = requiredString(data.chatId, "Chat", 100);
    const ref = store.collection("chats").doc(chatId);
    const chat = await ref.get();
    if (!chat.exists || !(chat.get("participants") as string[]).includes(uid)) throw new ApiError(404, "Chat not found.");
    const recent = await ref.collection("messages").orderBy("createdAt", "desc").limit(60).get();
    const unreadMessages = recent.docs.filter((message) => message.get("senderUid") !== uid && message.get("read") !== true);
    const batch = store.batch();
    unreadMessages.forEach((message) => batch.update(message.ref, { read: true, readAt: serverTimestamp() }));
    batch.update(ref, { [`unread_${uid}`]: 0, [`readAt_${uid}`]: serverTimestamp() });
    await batch.commit();
    return { read: true };
  }

  if (op === "profile.phone-verified") {
    const saved = await store.collection("privateProfiles").doc(uid).get();
    const tokenPhone = String(user.phone_number || "").replace(/\D/g, "");
    const savedPhone = String(saved.get("phone") || "").replace(/\D/g, "");
    const normalize = (value: string) => value.startsWith("91") && value.length === 12 ? value.slice(2) : value;
    if (!saved.exists || !tokenPhone || normalize(tokenPhone) !== normalize(savedPhone)) throw new ApiError(400, "Verify the same phone number saved in your profile first.");
    await saved.ref.set({ phoneVerified: true, phoneVerifiedAt: serverTimestamp() }, { merge: true });
    return { verified: true };
  }

  if (op === "profile.delete.request") {
    const ref = await store.collection("deletionRequests").add({ uid, email: String(user.email || ""), status: "open", createdAt: serverTimestamp() });
    await sendEmail("account-deletion-request", { request_id: ref.id, user_uid: uid, user_email: String(user.email || "") });
    return { requestId: ref.id, status: "open", message: "Your deletion request was sent to support. Payment, order and safety records may be retained where required." };
  }

  if (op === "user.block") {
    const otherUids = typeof data.userUid === "string" ? [data.userUid] : [];
    if (!otherUids.length && typeof data.chatId === "string") {
      const chat = await store.collection("chats").doc(data.chatId).get();
      const participants = (chat.get("participants") || []) as string[];
      if (!chat.exists || !participants.includes(uid)) throw new ApiError(404, "Chat not found.");
      otherUids.push(...participants.filter((value) => value !== uid));
    }
    if (!otherUids.length) throw new ApiError(400, "Choose a user to block.");
    if (otherUids.some((otherUid) => !otherUid || otherUid === uid)) throw new ApiError(400, "You cannot block your own account.");
    await Promise.all([...new Set(otherUids)].map(async (otherUid) => {
      requiredString(otherUid, "User", 128);
      await store.collection("blocks").doc(`${uid}_${otherUid}`).set({ byUid: uid, userUid: otherUid, createdAt: serverTimestamp() });
    }));
    await sendEmail("user-blocked", { blocked_user_uids: [...new Set(otherUids)].join(","), by_user_uid: uid });
    return { blocked: true };
  }

  if (op === "report.create") {
    const targetType = requiredString(data.targetType, "Report type", 30);
    const targetId = requiredString(data.targetId, "Report reference", 160);
    const reason = requiredString(data.reason, "Report reason", 800);
    if (!["user", "listing", "chat", "order", "delivery"].includes(targetType)) throw new ApiError(400, "Report type is invalid.");
    if (targetType === "chat") {
      const chat = await store.collection("chats").doc(targetId).get();
      if (!chat.exists || !(chat.get("participants") as string[]).includes(uid)) throw new ApiError(404, "Chat not found.");
    } else if (targetType === "listing") {
      if (!(await store.collection("listings").doc(targetId).get()).exists) throw new ApiError(404, "Listing not found.");
    } else if (targetType === "user") {
      if (targetId === uid || !(await store.collection("profiles").doc(targetId).get()).exists) throw new ApiError(404, "User not found.");
    } else {
      const order = await store.collection("orders").doc(targetId).get();
      if (!order.exists || ![order.get("buyerUid"), order.get("sellerUid"), order.get("deliveryPartnerUid")].includes(uid)) throw new ApiError(404, "Order not found.");
    }
    const ref = await store.collection("reports").add({ reporterUid: uid, targetType, targetId, reason, status: "open", createdAt: serverTimestamp() });
    await sendEmail("user-report", { report_id: ref.id, target_type: targetType, target_id: targetId, reason });
    return { reportId: ref.id, status: "open" };
  }

  if (op === "review.create") {
    const orderId = requiredString(data.orderId, "Order", 100);
    const rating = numberIn(data.rating, "Rating", 1, 5);
    const text = typeof data.text === "string" ? data.text.trim().slice(0, 800) : "";
    const order = await store.collection("orders").doc(orderId).get();
    if (!order.exists || order.get("buyerUid") !== uid || order.get("status") !== "completed") throw new ApiError(403, "A review is available after a completed order.");
    const targetType = data.targetType === "delivery" ? "delivery" : "seller";
    const targetUid = targetType === "delivery" ? String(order.get("deliveryPartnerUid") || "") : String(order.get("sellerUid"));
    if (targetType === "delivery" && (order.get("deliveryStatus") !== "delivered" || !targetUid)) throw new ApiError(403, "A delivery review is available after completed delivery.");
    const ref = store.collection("reviews").doc(`${orderId}_${targetType}`);
    await ref.create({ orderId, buyerUid: uid, sellerUid: order.get("sellerUid"), targetUid, targetType, listingId: order.get("listingId"), rating, text, createdAt: serverTimestamp() });
    return { saved: true };
  }

  if (op === "notifications.list") {
    const rows = await store.collection("notifications").where("uid", "==", uid).orderBy("createdAt", "desc").limit(40).get();
    return { notifications: rows.docs.map((doc) => ({ id: doc.id, type: doc.get("type"), title: doc.get("title"), body: doc.get("body"), orderId: doc.get("orderId") || "", read: doc.get("read") === true, createdAt: doc.get("createdAt") })) };
  }

  if (op.startsWith("admin.")) {
    assertAdmin(user);
    if (op === "admin.dashboard") {
      const [listings, reports, orders, profiles, jobs, emailLogs, events, memberships, payments, audits, deletionRequests] = await Promise.all([
        store.collection("listings").orderBy("createdAt", "desc").limit(50).get(),
        store.collection("reports").orderBy("createdAt", "desc").limit(50).get(),
        store.collection("orders").orderBy("createdAt", "desc").limit(50).get(),
        store.collection("profiles").orderBy("createdAt", "desc").limit(50).get(),
        store.collection("deliveryJobs").orderBy("createdAt", "desc").limit(30).get(),
        store.collection("emailLogs").orderBy("createdAt", "desc").limit(30).get(),
        store.collection("moderationEvents").orderBy("createdAt", "desc").limit(40).get(),
        store.collection("memberships").orderBy("updatedAt", "desc").limit(50).get(),
        store.collection("payments").orderBy("createdAt", "desc").limit(50).get(),
        store.collection("auditLogs").orderBy("createdAt", "desc").limit(50).get(),
        store.collection("deletionRequests").orderBy("createdAt", "desc").limit(30).get(),
      ]);
      return {
        listings: listings.docs.map((doc) => safeListing(doc.id, doc.data())),
        reports: reports.docs.map((doc) => ({ id: doc.id, ...doc.data() })),
        orders: orders.docs.map((doc) => ({ id: doc.id, ...doc.data(), buyerOtp: undefined, buyerOtpHash: undefined, buyerOtpSalt: undefined })),
        users: profiles.docs.map((doc) => ({ ...safeProfile(doc.data(), doc.id), deliveryApproved: doc.get("deliveryApproved") === true })),
        deliveries: jobs.docs.map((doc) => ({ id: doc.id, ...doc.data() })),
        emailLogs: emailLogs.docs.map((doc) => ({ id: doc.id, ...doc.data() })),
        chatFlags: events.docs.map((doc) => ({ id: doc.id, ...doc.data() })),
        memberships: memberships.docs.map((doc) => ({ id: doc.id, ...doc.data() })),
        payments: payments.docs.map((doc) => ({ id: doc.id, ...doc.data() })),
        audits: audits.docs.map((doc) => ({ id: doc.id, ...doc.data() })),
        deletionRequests: deletionRequests.docs.map((doc) => ({ id: doc.id, uid: doc.get("uid"), email: doc.get("email"), status: doc.get("status"), createdAt: doc.get("createdAt") })),
      };
    }
    if (op === "admin.listing.review") {
      const listingId = requiredString(data.listingId, "Listing", 100);
      const approved = data.approved === true;
      const status = approved ? "active" : "rejected";
      const ref = store.collection("listings").doc(listingId);
      const snap = await ref.get();
      if (!snap.exists) throw new ApiError(404, "Listing not found.");
      await ref.update({ status, moderationReason: approved ? "" : String(data.reason || "Please update this listing and contact support.").slice(0, 500), reviewedAt: serverTimestamp(), reviewedBy: uid, updatedAt: serverTimestamp() });
      await store.collection("notifications").add({ uid: snap.get("sellerUid"), type: "listing-review", title: approved ? "Your listing is approved" : "Your listing needs changes", body: String(snap.get("title") || "Listing"), listingId, read: false, createdAt: serverTimestamp() });
      await sendEmail(approved ? "listing-approved" : "listing-rejected", { listing_id: listingId, listing_title: String(snap.get("title") || ""), reason: String(data.reason || "") });
      await auditAdmin(uid, approved ? "listing-approved" : "listing-rejected", "listing", listingId, { sellerUid: String(snap.get("sellerUid") || "") });
      return { status };
    }
    if (op === "admin.listing.remove" || op === "admin.listing.expire") {
      const listingId = requiredString(data.listingId, "Listing", 100);
      const ref = store.collection("listings").doc(listingId);
      const snap = await ref.get();
      if (!snap.exists) throw new ApiError(404, "Listing not found.");
      const status = op === "admin.listing.expire" ? "expired" : "removed";
      const reason = String(data.reason || "Removed by admin review.").slice(0, 500);
      await ref.update({ status, moderationReason: reason, updatedAt: serverTimestamp(), reviewedBy: uid });
      await sendEmail(status === "expired" ? "listing-expired" : "listing-removed", { listing_id: listingId, listing_title: String(snap.get("title") || ""), reason });
      await auditAdmin(uid, status === "expired" ? "listing-expired" : "listing-removed", "listing", listingId, { reason });
      return { status };
    }
    if (op === "admin.listing.edit") {
      const listingId = requiredString(data.listingId, "Listing", 100);
      const ref = store.collection("listings").doc(listingId);
      if (!(await ref.get()).exists) throw new ApiError(404, "Listing not found.");
      const changes: Record<string, unknown> = { updatedAt: serverTimestamp(), editedBy: uid };
      if (typeof data.title === "string") changes.title = requiredString(data.title, "Product name", 100);
      if (typeof data.description === "string") changes.description = requiredString(data.description, "Description", 2400);
      if (data.pricePaise !== undefined) changes.pricePaise = numberIn(data.pricePaise, "Price", 100, 100000000);
      await ref.update(changes);
      await auditAdmin(uid, "listing-edited", "listing", listingId, { changedFields: Object.keys(changes).filter((key) => key !== "updatedAt" && key !== "editedBy") });
      return { status: "updated" };
    }
    if (op === "admin.user.status") {
      const targetUid = requiredString(data.userUid, "User", 128);
      if (targetUid === uid) throw new ApiError(400, "You cannot suspend your own admin account.");
      const suspended = data.suspended === true;
      const ref = store.collection("profiles").doc(targetUid);
      const snap = await ref.get();
      if (!snap.exists) throw new ApiError(404, "User not found.");
      await ref.update({ status: suspended ? "suspended" : "active", statusUpdatedAt: serverTimestamp(), statusUpdatedBy: uid });
      await sendEmail(suspended ? "user-suspended" : "user-reactivated", { user_uid: targetUid });
      await auditAdmin(uid, suspended ? "user-suspended" : "user-reactivated", "user", targetUid);
      return { status: suspended ? "suspended" : "active" };
    }
    if (op === "admin.delivery.review") {
      const targetUid = requiredString(data.userUid, "Delivery partner", 128);
      const approved = data.approved === true;
      const ref = store.collection("profiles").doc(targetUid);
      const snap = await ref.get();
      if (!snap.exists || snap.get("role") !== "delivery-partner") throw new ApiError(404, "Delivery partner not found.");
      await ref.update({ deliveryApproved: approved, deliveryReviewAt: serverTimestamp(), deliveryReviewedBy: uid });
      await store.collection("notifications").add({ uid: targetUid, type: "delivery-review", title: approved ? "Delivery profile approved" : "Delivery profile not approved", body: "Open your profile for next steps.", read: false, createdAt: serverTimestamp() });
      await auditAdmin(uid, approved ? "delivery-partner-approved" : "delivery-partner-rejected", "user", targetUid);
      return { approved };
    }
    if (op === "admin.chat.review") {
      const reportId = requiredString(data.reportId, "Report", 100);
      const report = await store.collection("reports").doc(reportId).get();
      if (!report.exists || report.get("targetType") !== "chat") throw new ApiError(404, "Reported chat was not found.");
      const chatId = String(report.get("targetId") || "");
      const chatRef = store.collection("chats").doc(chatId);
      if (!(await chatRef.get()).exists) throw new ApiError(404, "Chat was removed or is unavailable.");
      const messages = await chatRef.collection("messages").orderBy("createdAt", "desc").limit(60).get();
      await auditAdmin(uid, "reported-chat-reviewed", "report", reportId, { chatId });
      return { chatReview: messages.docs.reverse().map((doc) => ({ senderUid: doc.get("senderUid"), text: doc.get("text") || "", imageUrl: doc.get("imageUrl") || "", createdAt: doc.get("createdAt") })) };
    }
    if (op === "admin.report.resolve") {
      const reportId = requiredString(data.reportId, "Report", 100);
      const ref = store.collection("reports").doc(reportId);
      const report = await ref.get();
      if (!report.exists) throw new ApiError(404, "Report not found.");
      await ref.update({ status: "reviewed", adminNote: String(data.note || "").slice(0, 500), reviewedAt: serverTimestamp(), reviewedBy: uid });
      await auditAdmin(uid, "report-resolved", "report", reportId, { targetType: report.get("targetType"), targetId: report.get("targetId") });
      return { status: "reviewed" };
    }
    throw new ApiError(404, "Admin action was not found.");
  }

  throw new ApiError(404, "Action was not found.");
}

export async function GET(request: NextRequest) {
  const query = request.nextUrl.searchParams;
  if (query.get("view") === "listings") {
    try {
      const rows = await appDb().collection("listings").where("status", "==", "active").limit(100).get();
      const now = secondsNow();
      const category = query.get("category") || "";
      const search = (query.get("q") || "").trim().toLowerCase();
      const listings = rows.docs.map((doc) => safeListing(doc.id, doc.data()))
        .filter((row) => Number(row.startAt) <= now && Number(row.endAt) >= now)
        .filter((row) => !category || row.category === category)
        .filter((row) => !search || `${row.title} ${row.description} ${row.category}`.toLowerCase().includes(search))
        .sort((a, b) => Number(b.promotedUntil > now) - Number(a.promotedUntil > now)
          || Number(b.memberPromotedUntil > now) - Number(a.memberPromotedUntil > now)
          || Number(b.createdAt?.seconds || 0) - Number(a.createdAt?.seconds || 0));
      return reply({ listings });
    } catch (error) { return fail(error); }
  }
  if (query.get("view") === "health") {
    const readiness = getProviderReadiness(process.env);
    return reply({ status: "ok", configurationComplete: readiness.configurationComplete, configured: readiness.configured });
  }
  return reply({ error: "Choose a supported view." }, 404);
}

export async function POST(request: NextRequest) {
  try {
    const length = Number(request.headers.get("content-length") || 0);
    if (length > 64000) throw new ApiError(413, "Request is too large.");
    let data: Data;
    try { data = await request.json() as Data; } catch { throw new ApiError(400, "Request body must be JSON."); }
    const user = await identity(request);
    return reply(await action(user, data));
  } catch (error) { return fail(error); }
}
