import "server-only";
import { z } from "zod";

/**
 * Server environment. Everything the app reads at runtime is declared here, so a missing or unsafe setting fails
 * loudly at boot instead of halfway through a request.
 *
 * The production guards below are the point of this file: a real deployment must not run with console email, console
 * OTP or no robot check. PREVIEW_MODE relaxes them, but only on a *.vercel.app host, so a preview build can be
 * exercised without turning the guards off on the real domain.
 */
const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    DATABASE_URL: z.string().url(),
    APP_URL: z.string().url(),
    SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 characters"),
    DATA_ENCRYPTION_KEY: z.string().refine((v) => Buffer.from(v, "base64").length === 32, "must decode to 32 bytes"),
    // Private directory for uploads (payment receipts, logos). Never served by the web server.
    STORAGE_DIR: z.string().min(1).default("./.private-storage"),
    TRUST_PROXY: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
    // Lets a preview deployment run with the development senders, on a *.vercel.app host only.
    PREVIEW_MODE: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),

    // One-time code delivery.
    OTP_PROVIDER: z.enum(["console", "disabled", "http"]).default("console"),
    SMS_API_URL: z.string().url().optional(),
    SMS_API_TOKEN: z.string().min(1).optional(),
    SMS_SENDER: z.string().min(1).optional(),

    // Email (verification codes, password reset).
    EMAIL_PROVIDER: z.enum(["console", "disabled", "resend"]).default("console"),
    RESEND_API_KEY: z.string().min(8).optional(),
    EMAIL_FROM: z.string().min(3).optional(),
    RESEND_TEMPLATE_VERIFY_ID: z.string().min(1).optional(),
    RESEND_TEMPLATE_RESET_ID: z.string().min(1).optional(),

    // Robot check on the public forms.
    CAPTCHA_PROVIDER: z.enum(["disabled", "turnstile"]).default("disabled"),
    TURNSTILE_SECRET_KEY: z.string().min(8).optional(),
    TURNSTILE_SITE_KEY: z.string().min(8).optional(),

    // Uploads: local disk by default, Cloudflare R2 or the database in production deployments.
    STORAGE_PROVIDER: z.enum(["local", "r2", "database"]).default("local"),
    UPLOAD_DIR: z.string().optional(),
    R2_ACCOUNT_ID: z.string().min(1).optional(),
    R2_BUCKET: z.string().min(1).optional(),
    R2_ACCESS_KEY_ID: z.string().min(1).optional(),
    R2_SECRET_ACCESS_KEY: z.string().min(1).optional(),

    // Scheduled jobs (Authorization: Bearer $CRON_SECRET) and the one-time administrator setup page.
    CRON_SECRET: z.string().min(16).optional(),
    SETUP_TOKEN: z.string().min(16).optional(),
  })
  .superRefine((env, ctx) => {
    // R2 needs all four values wherever it is selected, not only in production.
    if (env.STORAGE_PROVIDER === "r2") {
      for (const key of ["R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const) {
        if (!env[key]) ctx.addIssue({ code: "custom", path: [key], message: "required when STORAGE_PROVIDER=r2" });
      }
    }

    if (env.NODE_ENV !== "production") return;

    let host = "";
    try {
      host = new URL(env.APP_URL).hostname.toLowerCase();
    } catch {
      host = "";
    }
    // A lookalike such as evil-vercel.app.example.com is NOT a preview host.
    const onVercel = host === "vercel.app" || host.endsWith(".vercel.app");

    if (env.PREVIEW_MODE && !onVercel) {
      ctx.addIssue({ code: "custom", path: ["PREVIEW_MODE"], message: "PREVIEW_MODE is only allowed on a *.vercel.app address" });
    }

    const relaxed = env.PREVIEW_MODE && onVercel;
    if (relaxed) return;

    if (env.OTP_PROVIDER === "console") {
      ctx.addIssue({ code: "custom", path: ["OTP_PROVIDER"], message: "the console OTP sender is not allowed in production" });
    } else if (env.OTP_PROVIDER === "http") {
      if (!env.SMS_API_URL) ctx.addIssue({ code: "custom", path: ["SMS_API_URL"], message: "required when OTP_PROVIDER=http" });
      if (!env.SMS_API_TOKEN) ctx.addIssue({ code: "custom", path: ["SMS_API_TOKEN"], message: "required when OTP_PROVIDER=http" });
      if (!env.SMS_SENDER) ctx.addIssue({ code: "custom", path: ["SMS_SENDER"], message: "required when OTP_PROVIDER=http" });
    }

    if (env.EMAIL_PROVIDER === "console" || env.EMAIL_PROVIDER === "disabled") {
      ctx.addIssue({ code: "custom", path: ["EMAIL_PROVIDER"], message: "production needs a real email provider" });
    } else if (env.EMAIL_PROVIDER === "resend") {
      if (!env.RESEND_API_KEY) ctx.addIssue({ code: "custom", path: ["RESEND_API_KEY"], message: "required when EMAIL_PROVIDER=resend" });
      if (!env.EMAIL_FROM) ctx.addIssue({ code: "custom", path: ["EMAIL_FROM"], message: "required when EMAIL_PROVIDER=resend" });
    }

    if (env.CAPTCHA_PROVIDER === "disabled") {
      ctx.addIssue({ code: "custom", path: ["CAPTCHA_PROVIDER"], message: "production needs a robot check" });
    } else if (env.CAPTCHA_PROVIDER === "turnstile") {
      if (!env.TURNSTILE_SECRET_KEY) ctx.addIssue({ code: "custom", path: ["TURNSTILE_SECRET_KEY"], message: "required when CAPTCHA_PROVIDER=turnstile" });
      if (!env.TURNSTILE_SITE_KEY) ctx.addIssue({ code: "custom", path: ["TURNSTILE_SITE_KEY"], message: "required when CAPTCHA_PROVIDER=turnstile" });
    }

    if (!env.APP_URL.startsWith("https://")) {
      ctx.addIssue({ code: "custom", path: ["APP_URL"], message: "APP_URL must use https in production" });
    }
  });

export type Env = z.infer<typeof schema>;

/** Validate an environment object without throwing. Used at boot and by the tests. */
export function parseEnv(env: Record<string, string | undefined>) {
  return schema.safeParse(env);
}

let cached: Env | undefined;

/** Validated server environment. Fails fast with a clear message instead of running misconfigured. */
export function getEnv(): Env {
  if (cached) return cached;
  const parsed = parseEnv(process.env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`Invalid environment configuration: ${fields}`);
  }
  cached = parsed.data;
  return cached;
}
