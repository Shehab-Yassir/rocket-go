import "server-only";
import { Prisma, type Role } from "@prisma/client";
import { db } from "@/lib/db";
import { getEnv } from "@/lib/env";
import { writeAudit } from "@/lib/audit";
import { consumeRateLimit } from "@/lib/rate-limit";
import { getSetting } from "@/lib/settings";
import { burnPasswordCheck, hashPassword, verifyPassword } from "@/lib/auth/password";
import { decryptSecret, parseEncryptionKey } from "@/lib/auth/secret-box";
import { generateSignupNonce, hashSignupNonce, signupNonceMatches } from "@/lib/auth/tokens";
import { verifyTotp } from "@/lib/auth/totp";
import { consumeEmailCode, issueEmailCode } from "./email-codes";
import { requestOtp, verifyOtp, type OtpRequestResult } from "./otp-service";

export const CONSENT_VERSION = "2026-10-v1";

// ───────────── Registration ─────────────

export interface RegisterInput {
  name: string;
  phone: string; // already normalized to E.164
  email: string; // the address the activation code is sent to
  password: string;
  role: "CUSTOMER" | "MERCHANT" | "DRIVER";
}

/**
 * `nonce` is the secret for the browser that submitted the form. It is returned for EVERY branch (new, pending,
 * already registered) so the response is identical; only the branches that store its hash can ever verify with it.
 */
export type RegisterResult = { ok: true } | { ok: false; error: "RATE_LIMITED" | "SEND_FAILED" };

/**
 * The result is identical whether the phone is new, pending or already registered, so this endpoint
 * cannot be used to discover which numbers have accounts. A code is only sent for new/pending accounts.
 * There is no SMS: the account is activated by the code mailed to its address.
 */
export async function registerAccount(input: RegisterInput, ip: string): Promise<RegisterResult> {
  const perHour = await getSetting("auth.register.max_per_ip_per_hour");
  if (ip !== "unknown" && !(await consumeRateLimit(`register:ip:${ip}`, perHour, 3600))) {
    return { ok: false, error: "RATE_LIMITED" };
  }

  const email = input.email.trim().toLowerCase();
  // Hash first so response time is the same for every branch.
  const passwordHash = await hashPassword(input.password);
  const existing = await db.user.findUnique({ where: { phone: input.phone } });
  // An address that already belongs to a usable account is never re-registered and never re-mailed.
  const emailOwner = await db.user.findFirst({ where: { email, status: { not: "PENDING" } }, select: { id: true } });
  if (emailOwner) return { ok: true };

  let userId: string | null = null;
  if (!existing) {
    try {
      const created = await db.user.create({
        data: {
          phone: input.phone,
          email,
          name: input.name,
          passwordHash,
          role: input.role,
          status: "PENDING",
          consentVersion: CONSENT_VERSION,
          consentAcceptedAt: new Date(),
        },
        select: { id: true },
      });
      userId = created.id;
    } catch (error) {
      // A parallel request created the same phone first: treat as already existing.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
      return { ok: true };
    }
  } else if (existing.status === "PENDING" && (existing.role === "CUSTOMER" || existing.role === "MERCHANT")) {
    // The newest submission replaces an unverified customer/merchant account's details. The older code was mailed to
    // the older address and stops working, because a code only ever validates for the address it was sent to.
    await db.user.update({
      where: { id: existing.id },
      data: {
        name: input.name,
        email,
        passwordHash,
        role: input.role,
        consentVersion: CONSENT_VERSION,
        consentAcceptedAt: new Date(),
        signupNonceHash: null,
      },
    });
    userId = existing.id;
  }

  // No branch above: the account is already active, or it is a pending DRIVER account a shop created. Answer exactly
  // like a new sign-up and send nothing, so a stranger who knows the number cannot take the account over.
  if (!userId) return { ok: true };

  const issued = await issueEmailCode(userId, email, "VERIFY_EMAIL", ip);
  if (!issued.ok) return { ok: false, error: issued.reason };
  return { ok: true };
}

// ───────────── Email activation ─────────────

/**
 * Finish a sign-up with the code mailed to the address. The phone number is a contact detail, not something the
 * account proves it owns: only the address is verified here, and only a PENDING account can be activated.
 */
export async function completeEmailActivation(phone: string, code: string, ip: string): Promise<VerifyResult> {
  const user = await db.user.findUnique({ where: { phone } });
  if (!user || user.status !== "PENDING" || !user.email) return { ok: false, error: "INVALID_CODE" };

  // Attempts are counted inside consumeEmailCode, per code, so a wrong guess can never be replayed.
  const address = await consumeEmailCode(user.id, "VERIFY_EMAIL", code, user.email);
  if (!address) return { ok: false, error: "INVALID_CODE" };

  await db.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { status: "ACTIVE", emailVerifiedAt: new Date(), signupNonceHash: null },
    });
    await tx.starAccount.upsert({ where: { userId: user.id }, update: {}, create: { userId: user.id } });
    await writeAudit({ actorId: user.id, action: "USER_EMAIL_VERIFIED", entityType: "User", entityId: user.id, ip }, tx);
  });
  return { ok: true, user: { id: user.id, role: user.role } };
}

/** Re-send the activation code. Neutral for an unknown phone or an account that is already active. */
export async function resendActivationCode(phone: string, ip: string): Promise<{ ok: true }> {
  const user = await db.user.findUnique({ where: { phone } });
  if (!user || user.status !== "PENDING" || !user.email) return { ok: true };
  await issueEmailCode(user.id, user.email, "VERIFY_EMAIL", ip);
  return { ok: true };
}

// ───────────── Phone verification ─────────────

export type VerifyResult =
  | { ok: true; user: { id: string; role: Role } }
  | { ok: false; error: "INVALID_CODE" | "RATE_LIMITED" | "SUSPENDED" };

export async function completePhoneVerification(phone: string, code: string, nonce: string, ip: string): Promise<VerifyResult> {
  const perPhone = await getSetting("auth.login.max_per_phone_per_10min");
  if (!(await consumeRateLimit(`verify:phone:${phone}`, perPhone, 600))) return { ok: false, error: "RATE_LIMITED" };

  // The nonce is checked BEFORE the code, so a request without it can neither finish a sign-up nor burn the real
  // owner's code attempts. Accounts that are already active have no nonce, so a stray sign-up code can never
  // log anyone in without their password.
  const user = await db.user.findUnique({ where: { phone } });
  if (!user || !signupNonceMatches(user.signupNonceHash, nonce)) return { ok: false, error: "INVALID_CODE" };
  if (user.status === "SUSPENDED") return { ok: false, error: "SUSPENDED" };
  if (user.status !== "PENDING") return { ok: false, error: "INVALID_CODE" };

  if (!(await verifyOtp(phone, "SIGNUP", code))) return { ok: false, error: "INVALID_CODE" };

  await db.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { status: "ACTIVE", phoneVerifiedAt: user.phoneVerifiedAt ?? new Date(), signupNonceHash: null },
    });
    if (user.role === "CUSTOMER" || user.role === "MERCHANT") {
      await tx.starAccount.upsert({ where: { userId: user.id }, update: {}, create: { userId: user.id } });
    }
    await writeAudit({ actorId: user.id, action: "USER_PHONE_VERIFIED", entityType: "User", entityId: user.id, ip }, tx);
  });
  return { ok: true, user: { id: user.id, role: user.role } };
}

/**
 * Re-send the sign-up code. Only the browser that holds the matching nonce can trigger it, so a stranger cannot make
 * us text arbitrary numbers through this entry point. The result is neutral in every other case.
 */
export async function resendSignupCode(phone: string, nonce: string, ip: string): Promise<OtpRequestResult> {
  const user = await db.user.findUnique({ where: { phone } });
  if (!user || user.status !== "PENDING" || !signupNonceMatches(user.signupNonceHash, nonce)) return { ok: true };
  return requestOtp(phone, "SIGNUP", ip);
}

// ───────────── Login ─────────────

export interface LoginInput {
  phone?: string; // normalized E.164
  email?: string; // administrators sign in with their email
  password: string;
  totp?: string;
}

export type LoginResult =
  | { ok: true; user: { id: string; role: Role } }
  | { ok: false; error: "INVALID" | "RATE_LIMITED" | "SUSPENDED" }
  | { ok: false; error: "NEEDS_VERIFICATION"; nonce: string };

async function registerFailedLogin(userId: string, ip: string): Promise<void> {
  const [maxFailures, lockMinutes] = await Promise.all([getSetting("auth.login.max_failures"), getSetting("auth.login.lock_minutes")]);
  const updated = await db.user.update({
    where: { id: userId },
    data: { failedLoginCount: { increment: 1 } },
    select: { failedLoginCount: true },
  });
  if (updated.failedLoginCount >= maxFailures) {
    await db.user.update({
      where: { id: userId },
      data: { failedLoginCount: 0, lockedUntil: new Date(Date.now() + lockMinutes * 60_000) },
    });
    await writeAudit({ actorId: userId, action: "ACCOUNT_LOCKED", entityType: "User", entityId: userId, ip });
  }
}

/** Every failure returns the same INVALID error and costs the same time, so accounts cannot be enumerated. */
export async function authenticate(input: LoginInput, ip: string): Promise<LoginResult> {
  const [perIp, perPhone] = await Promise.all([
    getSetting("auth.login.max_per_ip_per_10min"),
    getSetting("auth.login.max_per_phone_per_10min"),
  ]);
  const identifier = (input.phone ?? input.email ?? "").trim();
  if (ip !== "unknown" && !(await consumeRateLimit(`login:ip:${ip}`, perIp, 600))) return { ok: false, error: "RATE_LIMITED" };
  if (!(await consumeRateLimit(`login:phone:${identifier.toLowerCase()}`, perPhone, 600))) return { ok: false, error: "RATE_LIMITED" };

  // One identifier per attempt: the phone number, or the email administrators sign in with.
  const user = input.phone
    ? await db.user.findUnique({ where: { phone: input.phone } })
    : input.email
      ? await db.user.findUnique({ where: { email: input.email.trim().toLowerCase() } })
      : null;
  const passwordOk = user ? await verifyPassword(input.password, user.passwordHash) : (await burnPasswordCheck(input.password), false);

  if (user?.lockedUntil && user.lockedUntil > new Date()) return { ok: false, error: "INVALID" };
  if (!user || !passwordOk) {
    if (user) await registerFailedLogin(user.id, ip);
    return { ok: false, error: "INVALID" };
  }

  if (user.status === "SUSPENDED") return { ok: false, error: "SUSPENDED" };
  if (user.status === "PENDING") {
    // The caller just proved they know this account's password, so they get a fresh nonce for the verification step.
    const nonce = generateSignupNonce();
    await db.user.update({ where: { id: user.id }, data: { signupNonceHash: hashSignupNonce(nonce) } });
    await requestOtp(user.phone, "SIGNUP", ip);
    return { ok: false, error: "NEEDS_VERIFICATION", nonce };
  }

  // An administrator who has enrolled an authenticator must also present a valid code (replay-protected).
  // An account without one signs in with its password only, and every administrator sign-in is audited below.
  if (user.role === "ADMIN" && user.totpSecretEnc) {
    if (!input.totp) return { ok: false, error: "INVALID" };
    let secret: Buffer;
    try {
      secret = decryptSecret(parseEncryptionKey(getEnv().DATA_ENCRYPTION_KEY), user.totpSecretEnc);
    } catch {
      return { ok: false, error: "INVALID" };
    }
    const step = verifyTotp(secret, input.totp.trim(), Date.now(), user.lastTotpStep);
    if (step === null) {
      await registerFailedLogin(user.id, ip);
      return { ok: false, error: "INVALID" };
    }
    // Atomic: only one request can consume a given time step.
    const claimed = await db.user.updateMany({
      where: { id: user.id, OR: [{ lastTotpStep: null }, { lastTotpStep: { lt: step } }] },
      data: { lastTotpStep: step },
    });
    if (claimed.count !== 1) return { ok: false, error: "INVALID" };
  }
  if (user.role === "ADMIN") {
    await writeAudit({ actorId: user.id, action: "ADMIN_LOGIN", entityType: "User", entityId: user.id, ip });
  }

  await db.user.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null } });
  return { ok: true, user: { id: user.id, role: user.role } };
}
