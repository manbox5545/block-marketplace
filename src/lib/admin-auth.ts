type AdminIdentity = {
  uid: string;
  admin?: unknown;
  email?: string;
  email_verified?: boolean;
};

type AdminEnvironment = Record<string, string | undefined>;

function splitValues(value: string | undefined) {
  return (value || "").split(",").map((entry) => entry.trim()).filter(Boolean);
}

export function isAdminIdentity(user: AdminIdentity, env: AdminEnvironment = process.env) {
  const uidAllowlist = splitValues(env.ADMIN_UIDS);
  const emailAllowlist = [...splitValues(env.ADMIN_EMAILS), ...splitValues(env.ADMIN_NOTIFY_EMAIL)]
    .map((email) => email.toLowerCase());
  const email = typeof user.email === "string" ? user.email.trim().toLowerCase() : "";
  return user.admin === true
    || uidAllowlist.includes(user.uid)
    || (user.email_verified === true && Boolean(email) && emailAllowlist.includes(email));
}
