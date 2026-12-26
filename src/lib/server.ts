import { createHash } from "node:crypto";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth, type DecodedIdToken } from "firebase-admin/auth";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { v2 as cloudinary } from "cloudinary";
import { NextRequest, NextResponse } from "next/server";

function adminApp() {
  if (getApps().length) return getApps()[0];
  const raw = process.env.FIREBASE_ADMIN_JSON;
  if (!raw) throw new Error("Firebase server credentials are not configured.");
  const account = JSON.parse(raw) as {
    project_id?: string; client_email?: string; private_key?: string;
    projectId?: string; clientEmail?: string; privateKey?: string;
  };
  const projectId = account.project_id || account.projectId;
  const clientEmail = account.client_email || account.clientEmail;
  const privateKey = (account.private_key || account.privateKey || "").replace(/\\n/g, "\n");
  if (!projectId || !clientEmail || !privateKey) throw new Error("Firebase Admin credentials are invalid.");
  return initializeApp({ credential: cert({ projectId, clientEmail, privateKey }) });
}

export function db() {
  return getFirestore(adminApp());
}

export async function identity(request: NextRequest): Promise<DecodedIdToken> {
  const value = request.headers.get("authorization") || "";
  const match = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(value);
  if (!match) throw new ApiError(401, "Please sign in again.");
  try {
    return await getAuth(adminApp()).verifyIdToken(match[1], true);
  } catch {
    throw new ApiError(401, "Your session expired. Please sign in again.");
  }
}

export function assertAdmin(user: DecodedIdToken) {
  const ids = (process.env.ADMIN_UIDS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!(user.admin === true || ids.includes(user.uid))) throw new ApiError(403, "Admin access is required.");
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function reply(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export function fail(error: unknown) {
  if (error instanceof ApiError) return reply({ error: error.message }, error.status);
  console.error("Marketplace request failed", error instanceof Error ? error.name : "unknown");
  return reply({ error: "Something went wrong. Please try again." }, 500);
}

export function requiredString(value: unknown, label: string, max = 500) {
  if (typeof value !== "string") throw new ApiError(400, `${label} is required.`);
  const cleaned = value.trim();
  if (!cleaned || cleaned.length > max) throw new ApiError(400, `${label} is invalid.`);
  return cleaned;
}

export function safeRole(value: unknown) {
  const roles = ["buyer", "first-hand-seller", "second-hand-seller", "delivery-partner"];
  if (typeof value !== "string" || !roles.includes(value)) throw new ApiError(400, "Choose a valid account type.");
  return value;
}

export function secondsNow() {
  return Math.floor(Date.now() / 1000);
}

export async function rateLimit(uid: string, action: string, maximum: number, windowSeconds = 60) {
  const ref = db().collection("rateLimits").doc(createRateKey(uid, action));
  const now = secondsNow();
  await db().runTransaction(async (tx) => {
    const row = await tx.get(ref);
    const start = Number(row.get("windowStart") || 0);
    const count = start + windowSeconds > now ? Number(row.get("count") || 0) : 0;
    if (count >= maximum) throw new ApiError(429, "Please wait a moment before trying again.");
    tx.set(ref, { windowStart: start + windowSeconds > now ? start : now, count: count + 1, expiresAt: now + windowSeconds * 2 });
  });
}

function createRateKey(uid: string, action: string) {
  return createHashForRate(uid + ":" + action);
}

function createHashForRate(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function safeListing(id: string, row: FirebaseFirestore.DocumentData) {
  return {
    id, title: row.title, description: row.description, category: row.category,
    pricePaise: row.pricePaise, condition: row.condition, listingType: row.listingType,
    photos: row.photos, sellerName: row.sellerName, sellerPhoto: row.sellerPhoto || null,
    sellerUid: row.sellerUid, status: row.status, promotedUntil: row.promotedUntil || 0,
    memberPromotedUntil: row.memberPromotedUntil || 0,
    promotionRequested: row.promotionRequested === true, promotionStatus: row.promotionStatus || "none",
    startAt: row.startAt, endAt: row.endAt, createdAt: row.createdAt,
  };
}

export function cloudinaryClient() {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;
  const uploadPreset = process.env.CLOUDINARY_UPLOAD_PRESET;
  if (!cloudName || !apiKey || !apiSecret || !uploadPreset) throw new ApiError(503, "Photo uploads are not configured yet.");
  cloudinary.config({ cloud_name: cloudName, api_key: apiKey, api_secret: apiSecret, secure: true });
  return { client: cloudinary, cloudName, apiKey, apiSecret, uploadPreset };
}

export async function verifyCloudinaryImages(uid: string, ids: unknown[], expectedFolder: string) {
  const { client } = cloudinaryClient();
  if (!Array.isArray(ids) || ids.length < 2 || ids.length > 5 || new Set(ids).size !== ids.length) throw new ApiError(400, "Add 2 to 5 different product photos.");
  const resources = await Promise.all(ids.map(async (entry) => {
    if (typeof entry !== "string" || entry.length > 220) throw new ApiError(400, "A photo reference is invalid.");
    const value = await client.api.resource(entry, { resource_type: "image", type: "upload" }) as Record<string, unknown>;
    const publicId = String(value.public_id || "");
    const format = String(value.format || "").toLowerCase();
    const allowed = ["jpg", "jpeg", "png", "webp", "avif"];
    if (value.resource_type !== "image" || !publicId.startsWith(`${expectedFolder}/`) || !allowed.includes(format)
      || Number(value.bytes) > 8 * 1024 * 1024 || Number(value.width) < 320 || Number(value.height) < 240
      || Number(value.width) > 6000 || Number(value.height) > 6000 || typeof value.secure_url !== "string") {
      throw new ApiError(400, "A photo did not pass the image checks. Please upload a smaller, clear image.");
    }
    return { publicId, url: value.secure_url, width: Number(value.width), height: Number(value.height), bytes: Number(value.bytes), format };
  }));
  return resources;
}

export async function sendEmail(event: string, params: Record<string, unknown>) {
  const required = ["EMAILJS_SERVICE_ID", "EMAILJS_TEMPLATE_ID", "EMAILJS_PUBLIC_KEY", "EMAILJS_PRIVATE_KEY", "ADMIN_NOTIFY_EMAIL"];
  const missing = required.some((key) => !process.env[key]);
  let status = "sent";
  let detail = "";
  if (missing) {
    status = "not-configured";
    detail = "EmailJS configuration is incomplete.";
  } else {
    try {
      const response = await fetch("https://api.emailjs.com/api/v1.0/email/send", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          service_id: process.env.EMAILJS_SERVICE_ID,
          template_id: process.env.EMAILJS_TEMPLATE_ID,
          user_id: process.env.EMAILJS_PUBLIC_KEY,
          accessToken: process.env.EMAILJS_PRIVATE_KEY,
          template_params: { to_email: process.env.ADMIN_NOTIFY_EMAIL, event_name: event, ...params },
        }), signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) {
        status = "failed";
        detail = `EmailJS returned ${response.status}.`;
      }
    } catch (error) {
      status = "failed";
      detail = error instanceof Error ? error.name : "NetworkError";
    }
  }
  try {
    await db().collection("emailLogs").add({ event, status, detail, createdAt: FieldValue.serverTimestamp() });
  } catch (error) {
    console.error("Email event log failed", error instanceof Error ? error.name : "unknown");
  }
}

export async function razorpay(path: string, data?: Record<string, unknown>) {
  const key = process.env.RAZORPAY_KEY_ID?.trim();
  const secret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!key || !secret) throw new ApiError(503, "Payments are not configured yet.");
  const response = await fetch(`https://api.razorpay.com/v1/${path}`, {
    method: data ? "POST" : "GET",
    headers: {
      authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}`,
      "content-type": "application/json",
    },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new ApiError(502, "Razorpay could not confirm that request. Please refresh and check the status.");
  return await response.json() as Record<string, unknown>;
}

export async function whatsappOrderAlert(phone: string, title: string) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const version = process.env.WHATSAPP_GRAPH_VERSION;
  const template = process.env.WHATSAPP_ORDER_TEMPLATE || "marketplace_order_alert";
  if (!token || !phoneNumberId || !version) return "not-configured";
  const digits = phone.replace(/\D/g, "");
  const to = digits.startsWith("91") ? digits : digits.length === 10 ? `91${digits}` : "";
  if (!/^91[6-9]\d{9}$/.test(to)) return "invalid-seller-number";
  try {
    const response = await fetch(`https://graph.facebook.com/${version}/${phoneNumberId}/messages`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp", recipient_type: "individual", to,
        type: "template", template: {
          name: template, language: { code: "en" },
          components: [{ type: "body", parameters: [
            { type: "text", text: title.slice(0, 80) },
            { type: "text", text: process.env.APP_PUBLIC_URL || "" },
          ] }],
        },
      }), signal: AbortSignal.timeout(8000),
    });
    return response.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}

export const serverTimestamp = FieldValue.serverTimestamp;
export { FieldValue, Timestamp };
