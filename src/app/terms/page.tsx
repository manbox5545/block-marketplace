import Link from "next/link";

export const metadata = {
  title: "Terms and Privacy | Block Market",
  description: "Marketplace terms, privacy, pickup, payment and safety rules.",
  robots: { index: false, follow: false },
};

export default function TermsPage() {
  return <main className="shell workspace policy-page">
    <Link href="/" className="policy-back">← Back to marketplace</Link>
    <p className="eyebrow">Clear rules for everyone</p>
    <h1>Terms and Privacy</h1>
    <section><h2>Using the platform</h2><p>Users must provide accurate information and upload genuine product photos and descriptions. Illegal, dangerous, stolen, counterfeit, adult, or unsafe products are not allowed. Listings are published after automated checks and may be removed later if they break these rules. The platform is an intermediary and does not guarantee product quality, seller honesty, buyer payment, or transaction completion.</p><p>Buyers should inspect and confirm an item through the platform’s order process. If you buy an item, you must pick it up from the seller’s specified pickup location unless delivery is separately accepted and arranged. Delivery is optional and depends on an available approved delivery partner and agreement between the buyer and seller. Users are responsible for pickup, inspection, payment, and safe exchange.</p></section>
    <section><h2>Payments and packages</h2><p>A promoted listing costs ₹40 and runs for 2 days after payment is verified. If a captured promotion payment does not activate, contact support with the payment reference for a refund review. Promoted time already delivered is not refundable.</p><p>The optional Trusted membership costs ₹137 per month and renews monthly until cancelled. Cancel renewal from the account screen; verified access continues until the current paid expiry. Cancelling does not automatically refund the current paid period. Contact support for duplicate, failed, or unverified charges. Promoted ads and the monthly package do not guarantee sales.</p><p>The Trusted badge indicates a paid platform membership only. It is not a guarantee of product quality, seller honesty, personal safety, or successful transactions.</p></section>
    <section><h2>Chat and safety</h2><p>Do not share phone numbers, OTPs, passwords, payment PINs, or sensitive personal details in chat. Do not bypass the platform to harass, scam, or pressure another user. Automated filters can miss unsafe messages; use Report and Block when needed. Reported chats may be reviewed for safety and dispute resolution.</p></section>
    <section><h2>Privacy and account data</h2><p>Phone numbers and pickup details are private and are not shown on public listings. A seller’s phone number is used only for an order alert that asks them to open the app and chat there. A buyer’s phone number is not included in that alert. Profile and listing photos are stored with Cloudinary. Account and marketplace records are stored in Firebase. EmailJS sends operational notices to support.</p><p>Account data is kept while needed to run orders, payment records, safety reviews, and legal obligations. You can request account deletion from your account screen or by contacting support. Some payment, dispute, and audit records may be retained where required. The platform may remove listings, suspend accounts, or review reported chats.</p></section>
    <section><h2>Consent and support</h2><p>By registering, listing, ordering, or chatting, you agree to these terms and the described processing. For account deletion, payment, safety, or delivery support, email <a href="mailto:support@mpoxel.in">support@mpoxel.in</a>.</p></section>
  </main>;
}
