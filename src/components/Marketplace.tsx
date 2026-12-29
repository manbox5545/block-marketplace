"use client";

import { ChangeEvent, FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import {
  Auth, GoogleAuthProvider, RecaptchaVerifier, createUserWithEmailAndPassword,
  linkWithCredential, onAuthStateChanged, PhoneAuthProvider, signInWithEmailAndPassword,
  signInWithPopup, signOut, updateProfile,
} from "firebase/auth";
import { auth, firebaseReady } from "@/lib/firebase";
import { isValidPhotoMeta } from "@/lib/moderation";

type Profile = { uid: string; name: string; role: string; photo?: { url: string; publicId: string } | null; status?: string; phone?: string; phoneVerified?: boolean; deliveryApproved?: boolean };
type Listing = {
  id: string; title: string; description: string; category: string; pricePaise: number;
  listingType: string; condition: string; photos: Array<{ publicId: string; url: string }>;
  sellerName: string; sellerUid: string; promotedUntil: number; memberPromotedUntil?: number; startAt: number; endAt: number;
  status?: string; promotionRequested?: boolean; promotionStatus?: string;
};
type Order = { id: string; listingId: string; listingTitle: string; buyerUid: string; sellerUid: string; status: string; deliveryStatus: string; pickupBlock: string; buyerOtp: string; chatId: string; deliveryFeePaise?: number; jobStatus?: string; deliveryDropBlock?: string; deliveryPartnerUid?: string };
type Chat = { id: string; listingId: string; orderId?: string; lastMessage: string; unread: number; peerName?: string; peerPhoto?: string | null };
type Message = { id: string; senderUid: string; text: string; imageUrl?: string; system?: boolean; createdAt?: { seconds?: number }; read: boolean };
type Partner = { uid: string; name: string; photo?: { url: string } | null; preferredFeePaise: number; availability: string };

const categories = ["All", "Home", "Electronics", "Books", "Clothing", "Sports", "Other"];
const money = (paise: number) => `₹${Math.round((paise || 0) / 100).toLocaleString("en-IN")}`;
const localInputDate = (value: Date) => {
  const off = value.getTimezoneOffset() * 60000;
  return new Date(value.getTime() - off).toISOString().slice(0, 16);
};

async function api(action: string, body: Record<string, unknown> = {}, user = auth?.currentUser) {
  if (!user) throw new Error("Please sign in first.");
  const token = await user.getIdToken();
  const response = await fetch("/api/market", {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ action, ...body }), cache: "no-store",
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "Something went wrong. Please retry.");
  return result;
}

async function uploadImage(file: File, purpose: "profile" | "listing" | "chat", scopeId = "upload") {
  const bitmap = await createImageBitmap(file);
  const valid = isValidPhotoMeta({ type: file.type, size: file.size, width: bitmap.width, height: bitmap.height });
  bitmap.close();
  if (!valid) throw new Error("Use a JPG, PNG, WebP or AVIF image under 8 MB, at least 320 × 240 pixels.");
  const signed = await api("uploads.sign", { purpose, scopeId });
  const form = new FormData();
  form.set("file", file);
  form.set("api_key", signed.apiKey);
  form.set("timestamp", String(signed.timestamp));
  form.set("folder", signed.folder);
  form.set("public_id", String(signed.publicId.split("/").pop()));
  if (typeof signed.uploadPreset === "string" && signed.uploadPreset) form.set("upload_preset", signed.uploadPreset);
  form.set("signature", signed.signature);
  const response = await fetch(`https://api.cloudinary.com/v1_1/${signed.cloudName}/image/upload`, { method: "POST", body: form });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.public_id) throw new Error("Photo upload failed. Please try again.");
  return { publicId: result.public_id as string, url: result.secure_url as string };
}

async function loadRazorpay() {
  if ((window as Window & { Razorpay?: unknown }).Razorpay) return;
  await new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Secure checkout did not load. Please retry."));
    document.head.appendChild(script);
  });
}

export default function Marketplace() {
  const [user, setUser] = useState<Auth["currentUser"]>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [listings, setListings] = useState<Listing[]>([]);
  const [mine, setMine] = useState<Listing[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [deliveryJobs, setDeliveryJobs] = useState<Order[]>([]);
  const [chats, setChats] = useState<Chat[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [partners, setPartners] = useState<Partner[]>([]);
  const [activeChat, setActiveChat] = useState<Chat | null>(null);
  const [tab, setTab] = useState("home");
  const [category, setCategory] = useState("All");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [hasLoadedListings, setHasLoadedListings] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [modal, setModal] = useState("");
  const [selected, setSelected] = useState<Listing | null>(null);
  const [photoIndex, setPhotoIndex] = useState(0);
  const [member, setMember] = useState<{ status: string; expiresAt: number; cancelAtPeriodEnd: boolean; subscriptionId?: string } | null>(null);
  const [myPhoto, setMyPhoto] = useState("");
  const [listingFiles, setListingFiles] = useState<File[]>([]);
  const [messageText, setMessageText] = useState("");
  const [chatImage, setChatImage] = useState<File | null>(null);
  const [filterNotice, setFilterNotice] = useState("");
  const [reportTargetType, setReportTargetType] = useState("chat");
  const [reportTargetId, setReportTargetId] = useState("");
  const [pendingOtpOrder, setPendingOtpOrder] = useState<Order | null>(null);
  const [deliveryPartner, setDeliveryPartner] = useState("");
  const [deliveryRequested, setDeliveryRequested] = useState(false);
  const [membershipPaymentBusy, setMembershipPaymentBusy] = useState(false);
  const [authMode, setAuthMode] = useState<"signin" | "register">("signin");
  const [googleNeedsProfile, setGoogleNeedsProfile] = useState(false);
  const [phoneVerificationId, setPhoneVerificationId] = useState("");
  const [phoneWait, setPhoneWait] = useState<unknown>(null);
  const [phoneNumber, setPhoneNumber] = useState("");
  const [phoneCode, setPhoneCode] = useState("");
  const [adminData, setAdminData] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    if (!auth) { setLoading(false); setError("Sign-in and live listings are temporarily unavailable while setup is completed."); return; }
    return onAuthStateChanged(auth, async (nextUser) => {
      setUser(nextUser);
      if (!nextUser) { setProfile(null); setLoading(false); return; }
      try {
        const result = await api("profile.me", {}, nextUser);
        if (!result.profile) { setGoogleNeedsProfile(true); setModal("auth"); }
        else { setProfile({ ...result.profile, phone: result.phone, phoneVerified: result.phoneVerified }); setPhoneNumber(result.phone || ""); setMember(result.member); }
      } catch (e) { setError(e instanceof Error ? e.message : "Could not load your profile."); }
      setLoading(false);
    });
  }, []);

  useEffect(() => {
    const savedTheme = window.localStorage.getItem("block-market-theme");
    const nextTheme = savedTheme === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = nextTheme;
    setTheme(nextTheme);
  }, []);

  function toggleTheme() {
    const nextTheme = theme === "light" ? "dark" : "light";
    setTheme(nextTheme);
    document.documentElement.dataset.theme = nextTheme;
    window.localStorage.setItem("block-market-theme", nextTheme);
  }

  const reloadListings = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ view: "listings" });
      if (search.trim()) params.set("q", search.trim());
      if (category !== "All") params.set("category", category);
      const response = await fetch(`/api/market?${params.toString()}`, { cache: "no-store" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Listings could not load.");
      setListings(result.listings || []);
    } catch (e) { setError(e instanceof Error ? e.message : "Listings could not load."); }
    setHasLoadedListings(true);
    setLoading(false);
  }, [category, search]);

  useEffect(() => { void reloadListings(); }, [reloadListings]);

  const reloadPrivate = useCallback(async () => {
    if (!auth?.currentUser || !profile) return;
    try {
      const [listingData, orderData, chatData, partnerData, jobData] = await Promise.all([
        api("listing.mine"), api("order.list"), api("chat.list"), api("delivery.partners"), api("delivery.jobs"),
      ]);
      setMine(listingData.listings || []);
      setOrders(orderData.orders || []);
      setChats(chatData.chats || []);
      setPartners(partnerData.partners || []);
      setDeliveryJobs(jobData.jobs || []);
    } catch (e) { setError(e instanceof Error ? e.message : "Your account data could not load."); }
  }, [profile]);

  useEffect(() => { void reloadPrivate(); }, [reloadPrivate]);

  useEffect(() => {
    if (!profile || activeChat) return;
    const incomingOrderChat = chats.find((chat) => chat.orderId && chat.unread > 0);
    if (incomingOrderChat) { setActiveChat(incomingOrderChat); setTab("messages"); }
  }, [profile, chats, activeChat]);

  useEffect(() => {
    if (!activeChat || !auth?.currentUser) return;
    let live = true;
    const refresh = async () => {
      try {
        const result = await api("chat.messages", { chatId: activeChat.id });
        if (live) setMessages(result.messages || []);
        await api("chat.read", { chatId: activeChat.id });
      } catch (e) { if (live) setFilterNotice(e instanceof Error ? e.message : "Chat could not load."); }
    };
    void refresh();
    const id = window.setInterval(refresh, 5000);
    return () => { live = false; window.clearInterval(id); };
  }, [activeChat]);

  const visibleListings = useMemo(() => listings, [listings]);

  async function send(action: string, body: Record<string, unknown> = {}) {
    setError(""); setNotice(""); setBusy(true);
    try { const result = await api(action, body); setBusy(false); return result; }
    catch (e) { setBusy(false); setError(e instanceof Error ? e.message : "Please try again."); return null; }
  }

  async function signInSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!auth) return;
    const form = new FormData(event.currentTarget);
    setBusy(true); setError("");
    try {
      if (googleNeedsProfile && auth.currentUser) {
        const result = await api("profile.save", {
          name: String(form.get("name")), phone: String(form.get("phone")), photoPublicId: myPhoto,
          termsAccepted: form.get('termsAccepted') === 'on',
        }, auth.currentUser);
        setProfile({ ...result.profile, phone: String(form.get("phone")), phoneVerified: Boolean(auth.currentUser.phoneNumber) });
        setPhoneNumber(String(form.get("phone")));
        setGoogleNeedsProfile(false);
        setNotice("Your account is ready. You can buy and sell with this account.");
      } else if (authMode === "signin") await signInWithEmailAndPassword(auth, String(form.get("email")), String(form.get("password")));
      else {
        const credential = await createUserWithEmailAndPassword(auth, String(form.get("email")), String(form.get("password")));
        await updateProfile(credential.user, { displayName: String(form.get("name")) });
        const profilePhoto = myPhoto;
        const result = await api("profile.save", {
          name: String(form.get("name")), phone: String(form.get("phone")),
          photoPublicId: profilePhoto,
          termsAccepted: form.get('termsAccepted') === 'on',
        }, credential.user);
        setProfile({ ...result.profile, phone: String(form.get("phone")), phoneVerified: Boolean(credential.user.phoneNumber) });
        setPhoneNumber(String(form.get("phone")));
        setNotice("Your account is ready. You can buy and sell with this account.");
      }
      setModal("");
    } catch (e) { setError(e instanceof Error ? e.message : "Sign-in failed. Please try again."); }
    setBusy(false);
  }

  async function applyDelivery(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const result = await send("delivery.partner.apply", {
      blockHome: String(form.get("blockHome") || ""),
      deliveryFeePaise: Number(form.get("deliveryFee") || 0) * 100,
      availability: String(form.get("availability") || ""),
    });
    if (!result) return;
    setProfile((current) => current ? { ...current, role: "delivery-partner", deliveryApproved: false } : current);
    setModal("");
    setNotice(result.message);
    await reloadPrivate();
  }

  async function googleLogin() {
    if (!auth) return;
    setBusy(true); setError("");
    try { await signInWithPopup(auth, new GoogleAuthProvider()); }
    catch (e) { setError(e instanceof Error ? e.message : "Google sign-in failed."); }
    setBusy(false);
  }

  async function verifyPhone() {
    if (!auth?.currentUser) { setError("Create your account first, then verify the phone number in your profile."); return; }
    const phone = (phoneNumber || document.querySelector<HTMLInputElement>("[name=phone]")?.value || "").replace(/\D/g, "");
    const e164 = phone.length === 10 ? `+91${phone}` : phone.startsWith("91") ? `+${phone}` : `+${phone}`;
    try {
      const verifier = new RecaptchaVerifier(auth, "recaptcha-container", { size: "normal" });
      const provider = new PhoneAuthProvider(auth);
      const id = await provider.verifyPhoneNumber(e164, verifier);
      setPhoneVerificationId(id);
      setNotice("A verification code was sent to your phone.");
    } catch (e) { setError(e instanceof Error ? e.message : "Phone verification could not start."); }
  }

  async function finishPhoneVerification() {
    if (!auth?.currentUser || !phoneVerificationId) return;
    try {
      if (!phoneCode.trim()) { setError("Enter the code sent to your phone."); return; }
      const credential = PhoneAuthProvider.credential(phoneVerificationId, phoneCode);
      await linkWithCredential(auth.currentUser, credential);
      await auth.currentUser.getIdToken(true);
      await api("profile.phone-verified");
      setPhoneWait("verified"); setProfile((current) => current ? { ...current, phoneVerified: true } : current); setNotice("Phone number verified.");
    } catch { setError("That verification code could not be checked. Try again."); }
  }

  async function uploadProfile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]; if (!file) return;
    setBusy(true); setError("");
    try { const result = await uploadImage(file, "profile", "avatar"); setMyPhoto(result.publicId); }
    catch (e) { setError(e instanceof Error ? e.message : "Photo upload failed."); }
    setBusy(false);
  }

  async function createListing(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (listingFiles.length < 2 || listingFiles.length > 5) { setError("Choose at least 2 and no more than 5 photos."); return; }
    const form = new FormData(event.currentTarget);
    const title = String(form.get("title") || "");
    const price = Number(form.get("price") || 0);
    const listingType = String(form.get("listingType") || "new");
    const ends = new Date(String(form.get("endAt") || "")).toLocaleString("en-IN");
    const promotion = form.get("promote") === "on";
    if (!window.confirm(`Review your listing\n\n${title}\nPrice: Rs ${price.toLocaleString("en-IN")}\nType: ${listingType === "used" ? "Second-hand" : "First-hand / new"}\nPhotos: ${listingFiles.length}\nStarts immediately after approval\nEnds: ${ends}\nPromotion: ${promotion ? "Rs 40 for 2 days after approval and payment verification" : "No promotion"}\n\nIt will be visible in search as soon as you submit it. Submit now?`)) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const scope = crypto.randomUUID();
      const uploaded = await Promise.all(listingFiles.map((file) => uploadImage(file, "listing", scope)));
      const result = await api("listing.create", {
        title: form.get("title"), description: form.get("description"), category: form.get("category"),
        pricePaise: Number(form.get("price")) * 100, listingType: form.get("listingType"), condition: form.get("condition"),
        pickupBlock: form.get("pickupBlock"),
        endAt: Math.floor(new Date(String(form.get("endAt"))).getTime() / 1000), promote: form.get("promote") === "on", termsAccepted: form.get("termsAccepted") === "on",
        photoPublicIds: uploaded.map((item) => item.publicId),
      });
      setNotice(result.message); setModal(""); setListingFiles([]); await reloadListings(); await reloadPrivate();
    } catch (e) { setError(e instanceof Error ? e.message : "Listing could not be submitted."); }
    setBusy(false);
  }

  async function openChat(listing: Listing) {
    if (!user) { setModal("auth"); return; }
    setBusy(true); setError("");
    try {
      const result = await api("chat.start", { listingId: listing.id });
      const chat: Chat = { id: result.chatId, listingId: listing.id, lastMessage: "", unread: 0 };
      setActiveChat(chat); setTab("messages"); setModal("");
      setChats((old) => [chat, ...old.filter((x) => x.id !== chat.id)]);
    } catch (e) { setError(e instanceof Error ? e.message : "Chat could not open."); }
    setBusy(false);
  }

  async function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!activeChat || (!messageText.trim() && !chatImage)) return;
    let imagePublicId = "";
    if (chatImage) {
      try { imagePublicId = (await uploadImage(chatImage, "chat", activeChat.id)).publicId; }
      catch (e) { setError(e instanceof Error ? e.message : "Chat photo upload failed."); return; }
    }
    const result = await send("chat.send", { chatId: activeChat.id, text: messageText, imagePublicId });
    if (result?.blocked) setFilterNotice(result.notice);
    else if (result?.sent) { if (result.notice) setFilterNotice(result.notice); setMessageText(""); setChatImage(null); }
  }

  async function placeOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!selected) return;
    const result = await send("order.create", { listingId: selected.id, deliveryRequested, deliveryPartnerUid: deliveryPartner, deliveryDropBlock: new FormData(event.currentTarget).get("dropBlock") || "" });
    if (result?.order) {
      const chat: Chat = { id: result.order.chatId, listingId: result.order.listingId, orderId: result.order.id, lastMessage: "Order placed", unread: 0, peerName: selected.sellerName };
      setActiveChat(chat); setChats((old) => [chat, ...old.filter((item) => item.id !== chat.id)]);
      setTab("messages"); setNotice(result.pickupMessage); setPendingOtpOrder(result.order); setModal(""); await reloadPrivate();
    }
  }

  async function startPromotion(listing: Listing) {
    if (!window.confirm("Promoted listing: \u20B940 one-time for 2 days after payment verification. If a captured payment does not activate, contact support for review. Time already delivered is not refundable. Continue to secure checkout?")) return;
    const ready = await send("promotion.create", { listingId: listing.id });
    if (!ready) return;
    try {
      await loadRazorpay();
      const RazorpayCtor = (window as unknown as { Razorpay: new (options: Record<string, unknown>) => { open: () => void } }).Razorpay;
      const checkout = new RazorpayCtor({
        key: ready.key, order_id: ready.order_id, amount: ready.amount, currency: ready.currency,
        name: "Block Market", description: "Promoted listing · 2 days · ₹40",
        handler: async (response: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }) => {
          const checked = await send("promotion.verify", { orderId: response.razorpay_order_id, paymentId: response.razorpay_payment_id, signature: response.razorpay_signature });
          if (checked) { setNotice(checked.message); await reloadPrivate(); await reloadListings(); }
        },
        modal: { ondismiss: () => setNotice("Checkout closed. Check your payment status before trying again.") },
      });
      checkout.open();
    } catch (e) { setError(e instanceof Error ? e.message : "Checkout could not open."); }
  }

  async function startMembership() {
    if (!window.confirm("Trusted membership costs \u20B9137 per month and renews monthly until cancelled. Cancel from My account to stop the next renewal; the paid period remains available through expiry. No automatic refund is made for the current paid period. Continue?")) return;
    setMembershipPaymentBusy(true); setError(""); setNotice("");
    try {
      const ready = await api("membership.create");
      await loadRazorpay();
      const RazorpayCtor = (window as unknown as { Razorpay: new (options: Record<string, unknown>) => { open: () => void } }).Razorpay;
      const checkout = new RazorpayCtor({
        key: ready.key, subscription_id: ready.subscription_id, name: "Block Market",
        description: "Trusted membership · ₹137 per month",
        handler: async () => {
          const checked = await api("membership.status");
          setMember({ status: checked.status, expiresAt: checked.expiresAt, cancelAtPeriodEnd: false, subscriptionId: ready.subscription_id });
          setNotice(checked.paidCount > 0 ? "Payment verified. Your membership is active through the displayed expiry date." : "Payment is still being verified. Check the membership status before trying again.");
          await reloadListings();
        },
        modal: { ondismiss: () => setNotice("Checkout closed. Check membership status before trying again.") },
      });
      checkout.open();
    } catch (e) { setError(e instanceof Error ? e.message : "Membership checkout failed."); }
    setMembershipPaymentBusy(false);
  }

  async function cancelMembership() {
    const result = await send("membership.cancel");
    if (result) { setMember((prev) => prev ? { ...prev, status: result.status, expiresAt: result.expiresAt, cancelAtPeriodEnd: true } : prev); setNotice("Renewal cancellation request recorded. Access remains available until the verified paid period ends."); }
  }

  async function openOrder(listing: Listing) {
    if (!user) { setModal("auth"); return; }
    setSelected(listing); setDeliveryRequested(false); setDeliveryPartner(""); setModal("order");
  }

  async function adminLoad() {
    const result = await send("admin.dashboard");
    if (result) setAdminData(result);
  }

  const memberActive = Boolean(member && member.expiresAt > Date.now() / 1000);
  const categoriesForSelect = categories.slice(1);
  const getThumb = (item: Listing) => item.photos?.[0]?.url;

  return (
    <main className="shell">
      {!hasLoadedListings && <div className="loading-screen" role="status" aria-live="polite"><div className="loading-mark">b</div><strong>Getting things ready</strong><span>Loading nearby listings…</span><i className="loading-spinner" /></div>}
      <header className="topbar">
        <button className="brand" onClick={() => { setTab("home"); setModal(""); }} aria-label="Block Market home">
          <span className="brand-mark">b</span><span>block market</span>
        </button>
        <div className="top-actions">
          <button className="theme-toggle" aria-label={theme === "light" ? "Switch to dark theme" : "Switch to light theme"} onClick={toggleTheme}><span aria-hidden="true">{theme === "light" ? "◐" : "☀"}</span><span>{theme === "light" ? "Dark" : "Light"}</span></button>
          <button className="plain-icon" aria-label="Open chats" onClick={() => setTab("messages")}>◉</button>
          {profile ? <button className="profile-chip" onClick={() => setTab("account")}><span className="avatar">{profile.photo?.url ? <img src={profile.photo.url} alt="" /> : profile.name?.slice(0, 1)}</span><span>{profile.name?.split(" ")[0]}</span></button> : <button className="button small" onClick={() => { setAuthMode("signin"); setModal("auth"); }}>Sign in</button>}
        </div>
      </header>

      {error && <div className="notice error" role="alert"><span>{error}</span><button onClick={() => setError("")} aria-label="Dismiss error">×</button></div>}
      {notice && <div className="notice success" role="status"><span>{notice}</span><button onClick={() => setNotice("")} aria-label="Dismiss notice">×</button></div>}
      {!firebaseReady && <div className="setup-banner">Sign-in and live listing features are being set up. Please try again soon.</div>}

      <nav className="tabs" aria-label="Main navigation">
        {["home", "messages", "orders", "account"].map((item) => <button key={item} className={tab === item ? "tab active" : "tab"} onClick={() => setTab(item)}>{item === "home" ? "Explore" : item === "messages" ? "Chats" : item === "orders" ? "Orders" : "My account"}{item === "messages" && chats.some((x) => x.unread) ? <i className="unread-dot" /> : null}</button>)}
      </nav>

      {tab === "home" && <>
        <section className="hero">
          <div className="hero-copy"><p className="eyebrow">A simpler way to share and shop nearby</p><h1>Good finds.<br /><em>Close to home.</em></h1><p className="hero-line">One account lets you buy, sell, and chat with people nearby.</p><button className="button primary" onClick={() => profile ? setModal("listing") : setModal("auth")}>List an item <span>↗</span></button></div>
          <div className="hero-art" aria-hidden="true"><div className="hero-card"><div className="hero-card-icon">⌂</div><div className="hero-card-lines"><i /><i /><i /></div><span>Find it nearby</span></div><div className="hero-orbit orb-one" /><div className="hero-orbit orb-two" /><div className="hero-spark">✳</div></div>
        </section>
        <section className="search-row"><label className="search-box"><span>⌕</span><input aria-label="Search listings" placeholder="Search items, books, furniture…" value={search} onChange={(e) => setSearch(e.target.value)} /><kbd>/</kbd></label><button className="button sell-button" onClick={() => profile ? setModal("listing") : setModal("auth")}>+ Sell an item</button></section>
        <section className="category-row" aria-label="Filter by category">{categories.map((item) => <button key={item} onClick={() => setCategory(item)} className={category === item ? "category selected" : "category"}>{item}</button>)}</section>
        <div className="section-heading"><div><p className="eyebrow">Around you</p><h2>Fresh listings</h2></div><span className="muted">Pickup or arrange delivery</span></div>
        {loading ? <div className="empty-state"><span className="spinner" />Loading listings…</div> : visibleListings.length ? <div className="product-grid">{visibleListings.map((item) => <article className="product-card" key={item.id}>
          <button className="product-image" onClick={() => { setSelected(item); setPhotoIndex(0); setModal("details"); }} aria-label={`View ${item.title}`}>{getThumb(item) ? <img src={getThumb(item)} alt={item.title} loading="lazy" /> : <span className="image-fallback">⌂</span>}{item.promotedUntil > Date.now() / 1000 && <span className="promoted-tag">Promoted</span>}{item.memberPromotedUntil && item.memberPromotedUntil > Date.now() / 1000 && <span className="trusted-tag">Trusted member</span>}</button>
          <div className="product-info"><div className="product-meta"><span>{item.category}</span><span>{item.listingType === "used" ? "Second-hand" : "First-hand"}</span></div><h3>{item.title}</h3><p className="price">{money(item.pricePaise)}</p><p className="seller">Listed by {item.sellerName}</p><div className="card-actions"><button onClick={() => openChat(item)}>Chat</button><button className="button primary small" onClick={() => openOrder(item)}>Order</button></div></div>
        </article>)}</div> : <div className="empty-state"><span className="empty-icon">⌂</span><strong>No listings here yet</strong><span>Try another category or check back soon.</span><button className="button outline" onClick={() => profile ? setModal("listing") : setModal("auth")}>List the first item</button></div>}
        <div className="trust-strip"><span>Private in-app chat</span><span>Phone numbers stay private</span><span>Pickup details shared only after an order</span></div>
      </>}

      {tab === "messages" && <section className="workspace"><div className="section-heading"><div><p className="eyebrow">Private conversations</p><h2>Your chats</h2></div></div><div className="chat-layout"><aside className="chat-list">{chats.length ? chats.map((chat) => <button key={chat.id} className={activeChat?.id === chat.id ? "chat-item selected" : "chat-item"} onClick={() => setActiveChat(chat)}><span className="chat-avatar">◉</span><span className="chat-summary"><strong>{chat.peerName || "Member"}</strong><small>{listings.find((x) => x.id === chat.listingId)?.title || "Item conversation"}</small><small>{chat.lastMessage || "Start a conversation"}</small></span>{chat.unread > 0 && <span className="count">{chat.unread}</span>}</button>) : <div className="empty-small">Your chats will appear here when you contact a seller.</div>}</aside><div className="chat-panel">{activeChat ? <><div className="chat-head"><div><strong>{activeChat.peerName || "Private chat"}</strong><small>{listings.find((x) => x.id === activeChat.listingId)?.title || "Item conversation"} · Keep payment and contact details private.</small></div><div className="chat-menu"><button onClick={() => void send("user.block", { chatId: activeChat.id })}>Block</button><button onClick={() => { setReportTargetType("chat"); setReportTargetId(activeChat.id); setModal("report"); }}>Report</button></div></div>{filterNotice && <div className="chat-warning" role="status">{filterNotice}</div>}<div className="messages">{messages.map((message) => <div key={message.id} className={message.system ? "bubble system" : message.senderUid === user?.uid ? "bubble mine" : "bubble"}>{message.text}{message.imageUrl && <img src={message.imageUrl} alt="Shared chat photo" />}{message.createdAt?.seconds && <small>{new Date(message.createdAt.seconds * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}{message.senderUid === user?.uid ? (message.read ? " · Seen" : " · Sent") : ""}</small>}</div>)}</div><form className="message-compose" onSubmit={sendMessage}><label className="chat-attach" title="Attach a photo">+<input type="file" accept="image/jpeg,image/png,image/webp,image/avif" aria-label="Attach a chat photo" onChange={(event) => setChatImage(event.target.files?.[0] || null)} /></label><input value={messageText} onChange={(e) => setMessageText(e.target.value)} placeholder={chatImage ? `Photo ready${messageText ? " · add a note" : ""}` : "Write a message…"} maxLength={1800} aria-label="Message" /><button className="button primary small" disabled={busy}>Send</button></form><p className="chat-footnote">Phone numbers, OTPs, passwords and payment PINs are blocked for safety.</p></> : <div className="empty-state"><span className="empty-icon">◉</span><strong>Choose a chat</strong><span>Chat from any listing to ask a question.</span></div>}</div></div><div id="recaptcha-container" /></section>}

      {tab === "orders" && <section className="workspace"><div className="section-heading"><div><p className="eyebrow">Orders and handover</p><h2>Your orders</h2></div><button className="button outline" onClick={() => void reloadPrivate()}>Refresh</button></div>{orders.length ? <div className="order-list">{orders.map((order) => <article className="order-card" key={order.id}><div className="order-top"><div><p className="eyebrow">Order {order.id.slice(0, 8)}</p><h3>{order.listingTitle}</h3></div><span className={`status-pill ${order.status}`}>{order.status.replaceAll("-", " ")}</span></div><p className="order-note">{order.deliveryStatus === "pickup" ? `Pickup: ${order.pickupBlock}` : `Delivery: ${order.deliveryStatus.replaceAll("-", " ")}`}</p>{order.chatId && <button className="link-button" onClick={() => { setActiveChat(chats.find((chat) => chat.id === order.chatId) || { id: order.chatId, listingId: order.listingId, lastMessage: "Order placed", unread: 0, peerName: order.sellerUid === user?.uid ? "Buyer" : "Seller" }); setTab("messages"); }}>Open order chat</button>}{order.buyerUid === user?.uid && order.buyerOtp && <div className="otp-box"><span>Handover code</span><strong>{order.buyerOtp}</strong><small>Share this code only when you receive the item.</small></div>}{order.sellerUid === user?.uid && order.deliveryStatus === "awaiting-seller" && <button className="button outline" onClick={() => void send("order.delivery-agree", { orderId: order.id }).then(reloadPrivate)}>Accept delivery request</button>}{order.sellerUid === user?.uid && (order.deliveryStatus === "pickup" || order.deliveryStatus === "declined") && !["completed", "cancelled"].includes(order.status) && <button className="link-button" onClick={() => { setPendingOtpOrder(order); setModal("complete"); }}>Confirm pickup / delivery</button>}{order.buyerUid === user?.uid && order.status === "completed" && <button className="link-button" onClick={() => { setPendingOtpOrder(order); setModal("review"); }}>Leave a review</button>}<button className="link-button" onClick={() => { setReportTargetType(order.deliveryPartnerUid ? "delivery" : "order"); setReportTargetId(order.id); setModal("report"); }}>Report issue</button>{!["completed", "cancelled"].includes(order.status) && <button className="link-button danger-link" onClick={() => void send("order.cancel", { orderId: order.id }).then(reloadPrivate)}>Cancel order</button>}</article>)}</div> : <div className="empty-state"><span className="empty-icon">▤</span><strong>No orders yet</strong><span>Your order updates will show here.</span></div>}{profile?.role === "delivery-partner" && <section className="partner-jobs"><h3>Delivery jobs</h3><p>Job offers are sent only after the buyer and seller agree.</p>{deliveryJobs.length ? deliveryJobs.map((job) => <article className="order-card" key={job.id}><div className="order-top"><strong>{job.listingTitle}</strong><span className="status-pill">{job.jobStatus}</span></div><p className="order-note">Pickup: {job.pickupBlock}<br />Drop-off: {job.deliveryDropBlock || "Shared after acceptance"}</p>{job.chatId && ["accepted", "out-for-delivery", "delivered"].includes(job.jobStatus || "") && <button className="link-button" onClick={() => { setActiveChat(chats.find((chat) => chat.id === job.chatId) || { id: job.chatId, listingId: job.listingId, lastMessage: "Order placed", unread: 0, peerName: "Order participant" }); setTab("messages"); }}>Open order chat</button>}{job.jobStatus === "offered" && <div className="detail-actions"><button className="button outline" onClick={() => void send("delivery.respond", { orderId: job.id, accepted: false }).then(reloadPrivate)}>Decline</button><button className="button primary" onClick={() => void send("delivery.respond", { orderId: job.id, accepted: true }).then(reloadPrivate)}>Accept job</button></div>}{job.jobStatus === "accepted" && <button className="link-button" onClick={() => void send("delivery.start", { orderId: job.id }).then(reloadPrivate)}>Start delivery</button>}{job.jobStatus === "out-for-delivery" && <button className="link-button" onClick={() => { setPendingOtpOrder(job); setModal("complete"); }}>Confirm delivery with buyer code</button>}</article>) : <p className="empty-small">No delivery jobs yet.</p>}</section>}</section>}

      {tab === "account" && <section className="workspace"><div className="section-heading"><div><p className="eyebrow">Your details</p><h2>My account</h2></div>{user && <button className="button outline" onClick={() => void signOut(auth!)}>Sign out</button>}</div>{profile ? <><div className="account-card"><div className="account-avatar">{profile.photo?.url ? <img src={profile.photo.url} alt="" /> : profile.name.slice(0, 1)}</div><div><h3>{profile.name}</h3><p>{profile.role === "delivery-partner" ? "Delivery partner" : "Member · Buy and sell"}</p><small>Phone: {profile.phone || "Not saved"} · {profile.phoneVerified ? "verified" : "not verified"}</small><button className="link-button" onClick={() => { setPhoneWait(null); setPhoneVerificationId(""); setPhoneCode(""); setModal("phone"); }}>Verify phone</button></div></div><div className="account-links"><button onClick={() => setModal("listing")}>Create a listing <span>↗</span></button><button onClick={() => setTab("messages")}>Open in-app chats <span>↗</span></button><button onClick={() => setTab("orders")}>View orders <span>↗</span></button>{profile.role !== "delivery-partner" && <button onClick={() => setModal("delivery-apply")}>Become a delivery partner <span>↗</span></button>}<button onClick={() => setModal("terms")}>Terms and privacy <span>↗</span></button><button onClick={() => { if (window.confirm("Send an account deletion request to support?")) void send("profile.delete.request").then((result) => result && setNotice(result.message)); }}>Request account deletion <span>↗</span></button></div><section className="my-listings"><div className="listing-list-head"><h3>My listings</h3><button className="link-button" onClick={() => void reloadPrivate()}>Refresh</button></div>{mine.length ? mine.map((item) => <div className="my-listing-row" key={item.id}><span><strong>{item.title}</strong><small>{item.status || "submitted"} {item.promotionStatus === "active" ? "· Promoted" : ""}</small></span>{item.status === "active" && item.promotionRequested && item.promotionStatus !== "active" && <button className="button outline small" onClick={() => void startPromotion(item)}>Promote · Rs 40 / 2 days</button>}</div>) : <p className="field-hint">Your submitted listings will appear here.</p>}</section><div className="membership-card"><div><p className="eyebrow">Optional monthly package</p><h3>Trusted membership</h3><p>₹137 / month · Trusted badge · Your active ads appear at the top for up to 30 days per paid period.</p><small>The badge means membership only. It does not guarantee product quality, seller honesty or transaction safety. Membership does not guarantee sales.</small></div><div className="membership-status"><span className={`status-pill ${member?.status || "none"}`}>{member?.status || "not active"}</span>{member?.expiresAt ? <small>Access through {new Date(member.expiresAt * 1000).toLocaleDateString("en-IN")}</small> : null}{member?.cancelAtPeriodEnd && <small>Renewal cancelled</small>}{memberActive ? (member?.cancelAtPeriodEnd ? <span className="field-hint">Renewal cancelled; access remains until expiry.</span> : <button className="link-button" onClick={cancelMembership}>Cancel renewal</button>) : <button className="button primary small" disabled={membershipPaymentBusy} onClick={startMembership}>{membershipPaymentBusy ? "Opening…" : "Join · ₹137/month"}</button>}<button className="link-button" onClick={async () => { const result = await send("membership.status"); if (result) setMember({ status: result.status, expiresAt: result.expiresAt, cancelAtPeriodEnd: result.cancelAtPeriodEnd === true }); }}>Refresh payment status</button></div></div>{profile.role === "delivery-partner" && <div className="approval-note">Delivery partner approval: {profile.status === "suspended" ? "Account suspended" : "pending admin review or approved"}</div>}{String(user?.uid) && <button className="link-button" onClick={() => { void adminLoad().then(() => setTab("admin")); }}>Admin dashboard</button>}</> : <div className="empty-state"><span className="empty-icon">◎</span><strong>Sign in to continue</strong><span>Your chats, orders and listings stay private to your account.</span><button className="button primary" onClick={() => setModal("auth")}>Sign in / Register</button></div>}</section>}

      {tab === "admin" && <section className="workspace"><div className="section-heading"><div><p className="eyebrow">Restricted access</p><h2>Admin dashboard</h2></div><button className="button outline" onClick={adminLoad}>Refresh</button></div>{adminData ? <AdminPanel data={adminData} onAction={async (action, values) => { const result = await send(action, values); if (result?.chatReview) setAdminData((current) => current ? { ...current, chatReview: result.chatReview } : current); else if (result) await adminLoad(); }} /> : <div className="empty-state"><strong>Admin session required</strong><span>This screen is available only to server-authorized admin accounts.</span><button className="button primary" onClick={adminLoad}>Load dashboard</button></div>}</section>}

      <footer className="footer"><span>Block Market · Keep it nearby, keep it in the app.</span><div><button onClick={() => setModal("terms")}>Terms & privacy</button><a href="mailto:support@mpoxel.in">Support</a></div></footer>

      {modal && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setModal(""); }}><section className={`modal ${modal === "details" ? "detail-modal" : ""}`} role="dialog" aria-modal="true" aria-label={modal === "auth" ? "Account" : modal === "listing" ? "Create listing" : modal}>
        <button className="modal-close" onClick={() => setModal("")} aria-label="Close">×</button>
        {modal === "auth" && <><p className="eyebrow">A few details, then you’re in</p><h2>{googleNeedsProfile ? "Complete your profile" : authMode === "signin" ? "Welcome back" : "Create your account"}</h2><p className="field-hint">One account lets you buy and sell. You can add delivery work later if you want.</p>{!googleNeedsProfile && <div className="auth-switch"><button className={authMode === "signin" ? "active" : ""} onClick={() => setAuthMode("signin")}>Sign in</button><button className={authMode === "register" ? "active" : ""} onClick={() => setAuthMode("register")}>Register</button></div>}{!googleNeedsProfile && <button className="google-button" onClick={googleLogin} disabled={busy}><b>G</b> Continue with Google</button>}<form className="form" onSubmit={signInSubmit}>{(authMode === "register" || googleNeedsProfile) && <><label>Profile photo <input type="file" accept="image/jpeg,image/png,image/webp,image/avif" onChange={uploadProfile} /></label>{myPhoto && <span className="field-hint">Profile photo added.</span>}<label>Full name<input name="name" required maxLength={100} defaultValue={user?.displayName || ""} placeholder="Your name" /></label></>}{!googleNeedsProfile && <label>Email<input type="email" name="email" required autoComplete="email" /></label>}{!googleNeedsProfile && <label>Password<input type="password" name="password" required minLength={8} autoComplete={authMode === "register" ? "new-password" : "current-password"} /></label>}{(authMode === "register" || googleNeedsProfile) && <><label>Phone number<input name="phone" type="tel" required inputMode="tel" placeholder="10-digit mobile number" /></label><label className="check-line"><input type="checkbox" name="termsAccepted" required /> I agree to the <button type="button" className="inline-link" onClick={() => setModal("terms")}>Terms and Privacy Policy</button>.</label><div className="field-hint">Phone verification is available from My account after registration.</div></>}<button className="button primary full" disabled={busy}>{busy ? "Please wait…" : googleNeedsProfile ? "Save profile" : authMode === "signin" ? "Sign in" : "Create account"}</button></form>{googleNeedsProfile && <p className="field-hint">Google account connected. Add your name and phone to finish setup.</p>}</>}

        {modal === "delivery-apply" && <><p className="eyebrow">Optional delivery work</p><h2>Apply as a delivery partner</h2><p className="field-hint">You can still buy and sell with your account. Your delivery details stay private, and delivery jobs unlock after admin approval.</p><form className="form" onSubmit={applyDelivery}><label>Block or home<input name="blockHome" required maxLength={160} placeholder="Where you can collect or deliver" /></label><label>Preferred delivery fee (₹)<input name="deliveryFee" type="number" min="0" step="1" defaultValue="0" required /></label><label>Availability<input name="availability" required maxLength={120} defaultValue="Available on request" placeholder="For example, evenings" /></label><button className="button primary full" disabled={busy}>{busy ? "Sending application…" : "Send application"}</button></form></>}

        {modal === "phone" && <><p className="eyebrow">Account security</p><h2>Verify your phone</h2><p className="field-hint">We will send a Firebase verification code to {phoneNumber || "your saved number"}.</p><button type="button" className="button outline" onClick={verifyPhone}>Send verification code</button>{phoneVerificationId && <div className="phone-code-form"><label>Verification code<input value={phoneCode} onChange={(event) => setPhoneCode(event.target.value)} inputMode="numeric" autoComplete="one-time-code" /></label><button type="button" className="button primary" onClick={() => void finishPhoneVerification()}>Verify code</button></div>}{phoneWait === "verified" && <p className="field-hint">Phone verified.</p>}<div id="recaptcha-container" /></>}
        {modal === "listing" && <><p className="eyebrow">Create a clear listing</p><h2>What are you selling?</h2><form className="form" onSubmit={createListing}><label>Product name<input name="title" required maxLength={100} placeholder="For example, study table" /></label><label>Description<textarea name="description" required rows={4} maxLength={2400} placeholder="Describe the item honestly. Include useful details." /></label><button type="button" className="link-button" disabled={busy} onClick={async (event) => { const form = (event.currentTarget as HTMLButtonElement).closest("form")!; const title = (form.elements.namedItem("title") as HTMLInputElement).value; const description = (form.elements.namedItem("description") as HTMLTextAreaElement).value; const result = await send("listing.improve", { title, description }); if (result) (form.elements.namedItem("description") as HTMLTextAreaElement).value = result.description; }}>Help improve description with AI</button><div className="field-pair"><label>Category<select name="category">{categoriesForSelect.map((item) => <option key={item}>{item}</option>)}</select></label><label>Price (₹)<input name="price" type="number" min="1" step="1" required /></label></div><div className="field-pair"><label>New or second-hand<select name="listingType"><option value="new">First-hand / new</option><option value="used">Second-hand / used</option></select></label><label>Condition<input name="condition" defaultValue="Good" /></label></div><label>Photos (2 to 5)<input type="file" accept="image/jpeg,image/png,image/webp,image/avif" multiple onChange={(event) => setListingFiles(Array.from(event.target.files || []).slice(0, 5))} /><span className="field-hint">{listingFiles.length} selected · JPG, PNG, WebP or AVIF · under 8 MB each.</span></label><label>Pickup block / home details (private)<input name="pickupBlock" required maxLength={180} placeholder="Shared with the buyer after an order" /></label><label>Listing ends<input name="endAt" type="datetime-local" required defaultValue={localInputDate(new Date(Date.now() + 7 * 86400000))} /><span className="field-hint">Your listing starts as soon as it is approved. Default end date: 7 days from now.</span></label><label className="check-line"><input type="checkbox" name="promote" /> Add 2-day promotion for ₹40</label><div className="fee-note">Promotion is charged only after your listing is approved. It becomes active only after payment verification.</div><label className="check-line"><input type="checkbox" name="termsAccepted" required /> I confirm these photos and product details are genuine, and I accept the Terms and Conditions.</label><p className="form-terms">If you buy an item, you must pick it up from the seller’s specified pickup location unless delivery is separately accepted and arranged.</p><button className="button primary full" disabled={busy}>{busy ? "Uploading and submitting…" : "Review and submit listing"}</button></form></>}

        {modal === "order" && selected && <><p className="eyebrow">Confirm order</p><h2>{selected.title}</h2><p className="price large-price">{money(selected.pricePaise)}</p><p className="form-terms">If you buy an item, you must pick it up from the seller’s specified pickup location unless delivery is separately accepted and arranged.</p><form className="form" onSubmit={placeOrder}><label className="check-line"><input type="checkbox" checked={deliveryRequested} onChange={(event) => setDeliveryRequested(event.target.checked)} /> Request delivery (seller approval and an available approved partner required)</label>{deliveryRequested && <><label>Choose an approved delivery partner<select value={deliveryPartner} onChange={(event) => setDeliveryPartner(event.target.value)}><option value="">Select a partner</option>{partners.map((p) => <option key={p.uid} value={p.uid}>{p.name} · {money(p.preferredFeePaise)}</option>)}</select></label><label>Drop-off block / home<input name="dropBlock" maxLength={180} placeholder="Shared only after agreement" /></label><div className="fee-note">Delivery is not guaranteed. The seller must accept your request and the partner must accept the job. You can choose pickup instead.</div></>}<label className="check-line"><input type="checkbox" required /> I understand the pickup and delivery rule above.</label><p className="form-terms">No buyer phone number is sent to the seller. Chat stays inside the app.</p><button className="button primary full" disabled={busy}>{busy ? "Placing order…" : "Place order"}</button></form></>}

        {modal === "details" && selected && <><div className="detail-photo">{selected.photos?.[photoIndex]?.url ? <img src={selected.photos[photoIndex].url} alt={selected.title} /> : <span>⌂</span>}</div>{selected.photos?.length > 1 && <div className="photo-thumbs">{selected.photos.map((photo, index) => <button key={photo.publicId} className={photoIndex === index ? "selected" : ""} onClick={() => setPhotoIndex(index)} aria-label={`View photo ${index + 1}`}><img src={photo.url} alt="" /></button>)}</div>}<p className="eyebrow">{selected.category} · {selected.listingType === "used" ? "Second-hand" : "First-hand"}</p><h2>{selected.title}</h2><p className="price large-price">{money(selected.pricePaise)}</p><p>{selected.description}</p><p className="seller">Listed by {selected.sellerName}</p>{selected.condition !== "new" && <p className="muted">Condition: {selected.condition}</p>}<div className="detail-actions"><button className="button outline" onClick={() => void openChat(selected)}>Chat with seller</button><button className="button primary" onClick={() => openOrder(selected)}>Order</button></div></>}

        {modal === "complete" && pendingOtpOrder && <><p className="eyebrow">Confirm handover</p><h2>Enter buyer’s code</h2><p>Ask the buyer for the code only after the item is handed over.</p><form className="form" onSubmit={async (event) => { event.preventDefault(); const code = new FormData(event.currentTarget).get("otp"); const result = await send("order.complete", { orderId: pendingOtpOrder.id, otp: code }); if (result) { setModal(""); setNotice("Order marked complete."); await reloadPrivate(); } }}><label>6-digit code<input name="otp" inputMode="numeric" pattern="[0-9]{6}" required /></label><button className="button primary full">Confirm handover</button></form></>}

        {modal === "review" && pendingOtpOrder && <><p className="eyebrow">Share your experience</p><h2>Review this order</h2><form className="form" onSubmit={async (event) => { event.preventDefault(); const form = new FormData(event.currentTarget); const result = await send("review.create", { orderId: pendingOtpOrder.id, targetType: form.get("targetType") || "seller", rating: form.get("rating"), text: form.get("review") }); if (result) { setModal(""); setNotice("Thank you. Your review was saved."); } }}>{pendingOtpOrder.deliveryStatus === "delivered" && <label>Review<select name="targetType"><option value="seller">Seller</option><option value="delivery">Delivery partner</option></select></label>}<label>Rating<select name="rating">{[5, 4, 3, 2, 1].map((n) => <option key={n} value={n}>{n} / 5</option>)}</select></label><label>Review<textarea name="review" rows={3} maxLength={800} /></label><button className="button primary full">Submit review</button></form></>}

        {modal === "report" && <><p className="eyebrow">Help keep the app safe</p><h2>{reportTargetType === "chat" ? "Report this chat" : reportTargetType === "delivery" ? "Report a delivery issue" : "Report this order"}</h2><form className="form" onSubmit={async (event) => { event.preventDefault(); const reason = new FormData(event.currentTarget).get("reason"); const result = await send("report.create", { targetType: reportTargetType, targetId: reportTargetId || activeChat?.id || selected?.id || "", reason }); if (result) { setModal(""); setNotice("Report sent to the admin team."); } }}><label>What happened?<textarea name="reason" required rows={4} maxLength={800} placeholder="Describe the concern." /></label><p className="form-terms">Reported chats may be reviewed for safety and dispute resolution.</p><button className="button primary full">Send report</button></form></>}

        {modal === "terms" && <Terms onClose={() => setModal("")} />}
      </section></div>}
    </main>
  );
}

function AdminPanel({ data, onAction }: { data: Record<string, unknown>; onAction: (action: string, values: Record<string, unknown>) => void }) {
  const listings = (data.listings || []) as Array<Listing & { status?: string; promotionRequested?: boolean }>;
  const reports = (data.reports || []) as Array<{ id: string; targetType: string; targetId: string; reason: string; status: string }>;
  const users = (data.users || []) as Array<Profile & { deliveryApproved?: boolean; status?: string }>;
  const orders = (data.orders || []) as Array<{ id: string; status: string; deliveryStatus: string }>;
  const logs = (data.emailLogs || []) as Array<{ id: string; event: string; status: string }>;
  const memberships = (data.memberships || []) as Array<{ id: string; status: string; expiresAt?: number }>;
  const payments = (data.payments || []) as Array<{ id: string; status: string; amountPaise?: number; kind?: string }>;
  const audits = (data.audits || []) as Array<{ id: string; action: string; targetType?: string; targetId?: string; adminUid?: string }>;
  const deletionRequests = (data.deletionRequests || []) as Array<{ id: string; uid: string; email: string; status: string }>;
  const review = (data.chatReview || []) as Array<{ senderUid: string; text: string; imageUrl?: string }>;
  return <div className="admin-grid">
    <section className="admin-box"><h3>Listings - {listings.length}</h3>{listings.map((item) => <div className="admin-row" key={item.id}><span><strong>{item.title}</strong><small>{item.status} - {item.sellerName}</small></span><div>{item.status === "pending-review" && <><button onClick={() => onAction("admin.listing.review", { listingId: item.id, approved: true })}>Approve</button><button onClick={() => onAction("admin.listing.review", { listingId: item.id, approved: false, reason: "Please edit this listing and contact support." })}>Reject</button></>}{item.status === "active" && <><button onClick={() => onAction("admin.listing.edit", { listingId: item.id, title: window.prompt("Edit listing title", item.title) || item.title })}>Edit</button><button onClick={() => onAction("admin.listing.remove", { listingId: item.id })}>Remove</button><button onClick={() => onAction("admin.listing.expire", { listingId: item.id })}>Expire</button></>}</div></div>)}</section>
    <section className="admin-box"><h3>Users - {users.length}</h3>{users.map((item) => <div className="admin-row" key={item.uid}><span><strong>{item.name}</strong><small>{item.role} - {item.status}</small></span><div>{item.role === "delivery-partner" && !item.deliveryApproved && <><button onClick={() => onAction("admin.delivery.review", { userUid: item.uid, approved: true })}>Approve delivery</button><button onClick={() => onAction("admin.delivery.review", { userUid: item.uid, approved: false })}>Reject delivery</button></>}<button onClick={() => onAction("admin.user.status", { userUid: item.uid, suspended: item.status !== "suspended" })}>{item.status === "suspended" ? "Restore" : "Suspend"}</button></div></div>)}</section>
    <section className="admin-box"><h3>Reports - {reports.length}</h3>{reports.map((item) => <div className="admin-row" key={item.id}><span><strong>{item.targetType} - {item.targetId.slice(0, 12)}</strong><small>{item.reason}</small></span><div>{item.targetType === "chat" && <button onClick={() => onAction("admin.chat.review", { reportId: item.id })}>Review chat</button>}<button onClick={() => onAction("admin.report.resolve", { reportId: item.id })}>Resolve</button></div></div>)}</section>
    <section className="admin-box"><h3>Orders - {orders.length}</h3>{orders.map((item) => <div className="admin-row" key={item.id}><span><strong>{item.id.slice(0, 12)}</strong><small>{item.status} - {item.deliveryStatus}</small></span></div>)}</section>
    <section className="admin-box"><h3>Payments - {payments.length}</h3>{payments.map((item) => <div className="admin-row" key={item.id}><span><strong>{item.kind} - {item.id.slice(0, 12)}</strong><small>{item.status} - {money(item.amountPaise || 0)}</small></span></div>)}</section>
    <section className="admin-box"><h3>Monthly memberships - {memberships.length}</h3>{memberships.map((item) => <div className="admin-row" key={item.id}><span><strong>{item.id.slice(0, 12)}</strong><small>{item.status} - expires {item.expiresAt ? new Date(item.expiresAt * 1000).toLocaleDateString("en-IN") : "not active"}</small></span></div>)}</section>
    <section className="admin-box"><h3>Email event log</h3>{logs.map((item) => <div className="admin-row" key={item.id}><span><strong>{item.event}</strong><small>{item.status}</small></span></div>)}</section>
    <section className="admin-box"><h3>Admin audit log</h3>{audits.map((item) => <div className="admin-row" key={item.id}><span><strong>{item.action}</strong><small>{item.targetType || "record"} {item.targetId?.slice(0, 16) || ""} | admin {item.adminUid?.slice(0, 12) || ""}</small></span></div>)}</section>
    <section className="admin-box"><h3>Account deletion requests</h3>{deletionRequests.map((item) => <div className="admin-row" key={item.id}><span><strong>{item.email || item.uid}</strong><small>{item.status}</small></span></div>)}</section>
    {review.length > 0 && <section className="admin-box"><h3>Reported chat review</h3>{review.map((item, index) => <div className="admin-row" key={index}><span><strong>{item.senderUid}</strong><small>{item.text || (item.imageUrl ? "Image" : "Empty message")}</small></span></div>)}</section>}
    <p className="field-hint">Reported chat access is restricted to this admin screen and logged for review.</p>
  </div>;
}

function Terms({ onClose }: { onClose: () => void }) {
  return <div className="terms-content"><p className="eyebrow">Clear rules for everyone</p><h2>Terms & privacy</h2><div className="terms-scroll"><h3>Using the platform</h3><p>Users must provide accurate information and upload genuine product photos and descriptions. Illegal, dangerous, stolen, counterfeit, adult, or unsafe products are not allowed. The platform is an intermediary and does not guarantee product quality, seller honesty, buyer payment, or transaction completion.</p><p>Buyers should inspect and confirm an item through the platform’s order process. If you buy an item, you must pick it up from the seller’s specified pickup location unless delivery is separately accepted and arranged. Delivery is optional and depends on an available approved delivery partner and agreement between the buyer and seller. Users are responsible for pickup, inspection, payment, and safe exchange.</p><h3>Payments and packages</h3><p>The ₹40 promoted listing runs for 2 days after payment is verified. The ₹137 monthly package runs for its paid 30-day period and renews until cancelled through the account screen. Payment, renewal, expiry and cancellation status must be checked in the app. If checkout closes or payment is pending, do not pay again until the status is refreshed. Promoted ads and the monthly package do not guarantee sales.</p><p>The Trusted badge indicates a paid platform membership only. It is not a guarantee of product quality, seller honesty, personal safety or successful transactions.</p><p>Refunds are handled according to the payment provider’s captured/refund status and applicable law. Contact support with the payment reference for a disputed charge. Cancelled orders do not automatically cancel or refund a separate payment.</p><h3>Chat and safety</h3><p>Do not share phone numbers, OTPs, passwords, payment PINs, or sensitive personal details in chat. Do not bypass the platform to harass, scam, or pressure another user. Automated filters can miss unsafe messages; use Report and Block when needed. Reported chats may be reviewed for safety and dispute resolution.</p><h3>Privacy and account data</h3><p>Phone numbers and pickup details are private and are not shown on public listings. A seller’s phone number may be included in a private admin order email for manual WhatsApp follow-up. That message asks the seller to open the app and continue in the private chat. The buyer’s phone number is never included in that alert or shown publicly. Listing and profile photos are stored with Cloudinary. Account and marketplace records are stored in Firebase. EmailJS sends operational notices to support.</p><p>Account data is kept while needed to run orders, payment records, safety reviews and legal obligations. You can request account deletion through support. Some payment, dispute and audit records may be retained where required. The platform may remove listings, suspend accounts or review reported chats.</p><h3>Consent and support</h3><p>By registering, listing, ordering or chatting, you agree to these terms and the described processing. For account deletion, payment, safety or delivery support, email <a href="mailto:support@mpoxel.in">support@mpoxel.in</a>.</p></div><button className="button primary full" onClick={onClose}>Close</button></div>;
}
