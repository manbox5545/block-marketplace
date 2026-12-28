type Environment = Record<string, string | undefined>;

const set = (env: Environment, key: string) => Boolean(env[key]?.trim());

export function hasCloudinaryCredentials(env: Environment = process.env) {
  return set(env, "CLOUDINARY_CLOUD_NAME")
    && set(env, "CLOUDINARY_API_KEY")
    && set(env, "CLOUDINARY_API_SECRET");
}

export function cloudinaryUploadParams(folder: string, publicId: string, timestamp: number, uploadPreset?: string) {
  return {
    folder,
    public_id: publicId,
    timestamp,
    ...(uploadPreset?.trim() ? { upload_preset: uploadPreset.trim() } : {}),
  };
}

export function getProviderReadiness(env: Environment = process.env) {
  const configured = {
    firebase: set(env, "FIREBASE_ADMIN_JSON")
      && set(env, "NEXT_PUBLIC_FIREBASE_API_KEY")
      && set(env, "NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN")
      && set(env, "NEXT_PUBLIC_FIREBASE_PROJECT_ID")
      && set(env, "NEXT_PUBLIC_FIREBASE_APP_ID"),
    razorpay: set(env, "RAZORPAY_KEY_ID") && set(env, "RAZORPAY_KEY_SECRET"),
    razorpayWebhook: set(env, "RAZORPAY_WEBHOOK_SECRET"),
    cloudinary: hasCloudinaryCredentials(env),
    emailjs: set(env, "EMAILJS_SERVICE_ID")
      && set(env, "EMAILJS_TEMPLATE_ID")
      && set(env, "EMAILJS_PUBLIC_KEY")
      && set(env, "EMAILJS_PRIVATE_KEY")
      && set(env, "ADMIN_NOTIFY_EMAIL"),
    admin: set(env, "ADMIN_UIDS") || set(env, "ADMIN_EMAILS") || set(env, "ADMIN_NOTIFY_EMAIL"),
    whatsapp: set(env, "WHATSAPP_ACCESS_TOKEN")
      && set(env, "WHATSAPP_PHONE_NUMBER_ID")
      && set(env, "WHATSAPP_GRAPH_VERSION"),
    ai: set(env, "VELONA_API_KEY"),
  };
  return {
    configured,
    configurationComplete: Object.values(configured).every(Boolean),
  };
}
