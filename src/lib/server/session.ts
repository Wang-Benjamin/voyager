import "server-only";
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
  randomBytes,
  scrypt,
} from "node:crypto";
import { promisify } from "node:util";
import { type NextRequest } from "next/server";
import { isDemo, sessionSecret } from "./config";
import { adminApp, repository } from "./repository";
import { AppError } from "./errors";
import {
  accountConfiguration,
  accountFailureCode,
  accountFailureDetails,
} from "./account-diagnostics";
import { authModuleLoadDiagnostics } from "./module-load-diagnostics";
import { usernameSchema, type Profile } from "../domain/schema";

type Session = { uid: string; guest: boolean; exp: number };
export type RequestUser = { uid: string; guest: boolean; profile: Profile | null; cookie?: string };
const COOKIE = "voyager_session";
const hashPassword = promisify(scrypt);
function sign(value: string) {
  return createHmac("sha256", sessionSecret()).update(value).digest("base64url");
}
export function sessionCookie(uid: string, guest: boolean) {
  const age = guest ? 86400 : 604800;
  const payload = Buffer.from(
    JSON.stringify({ uid, guest, exp: Date.now() + age * 1000 }),
  ).toString("base64url");
  return `${COOKIE}=${payload}.${sign(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${process.env.NODE_ENV === "production" ? "; Secure" : ""}`;
}
export function logoutCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${process.env.NODE_ENV === "production" ? "; Secure" : ""}`;
}
function readSession(token?: string): Session | null {
  if (!token || token.length > 1000) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const actual = Buffer.from(signature);
  const expected = Buffer.from(sign(payload));
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const value = JSON.parse(Buffer.from(payload, "base64url").toString()) as Session;
    return typeof value.uid === "string" &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(value.uid) &&
      value.exp > Date.now() &&
      typeof value.guest === "boolean"
      ? value
      : null;
  } catch {
    return null;
  }
}
export async function requestUser(request: NextRequest, requestId?: string): Promise<RequestUser> {
  const authorization = request.headers.get("authorization");
  if (!isDemo() && authorization?.startsWith("Bearer ")) {
    let uid: string;
    let phase: "import_auth_sdk" | "initialize_admin" | "initialize_auth" | "verify_id_token" =
      "import_auth_sdk";
    try {
      const { getAuth } = await import("firebase-admin/auth");
      phase = "initialize_admin";
      const app = await adminApp();
      phase = "initialize_auth";
      const auth = getAuth(app);
      phase = "verify_id_token";
      const identity = await auth.verifyIdToken(authorization.slice(7), true);
      uid = identity.uid;
    } catch (error) {
      const code = accountFailureCode(error);
      if (code === "auth/id-token-expired")
        throw new AppError(401, "TOKEN_EXPIRED", "Your session needs to be refreshed.");
      if (
        [
          "auth/id-token-revoked",
          "auth/invalid-id-token",
          "auth/argument-error",
          "auth/user-disabled",
          "auth/user-not-found",
        ].includes(String(code ?? ""))
      )
        throw new AppError(
          401,
          "SESSION_EXPIRED",
          "Your session expired. Sign in again to continue; your current draft is still here.",
        );
      const moduleLoad =
        phase === "import_auth_sdk"
          ? authModuleLoadDiagnostics(error, {
              sensitiveValues: [authorization, authorization.slice(7)],
            })
          : undefined;
      accountUnavailable("verify_identity", phase, error, requestId, moduleLoad);
    }
    try {
      return { uid, guest: false, profile: await repository().get<Profile>("users", uid) };
    } catch (error) {
      accountUnavailable("load_profile", "load_profile", error, requestId);
    }
  }
  const saved = readSession(request.cookies.get(COOKIE)?.value);
  if (saved && (saved.guest || isDemo())) {
    const profile = saved.guest ? null : await repository().get<Profile>("users", saved.uid);
    if (saved.guest || profile) return { uid: saved.uid, guest: saved.guest, profile };
  }
  const uid = `guest_${randomUUID()}`;
  return { uid, guest: true, profile: null, cookie: sessionCookie(uid, true) };
}
function accountUnavailable(
  stage: "verify_identity" | "load_profile",
  phase:
    "import_auth_sdk" | "initialize_admin" | "initialize_auth" | "verify_id_token" | "load_profile",
  error: unknown,
  requestId?: string,
  moduleLoad?: ReturnType<typeof authModuleLoadDiagnostics>,
): never {
  // Detailed text is restricted to redacted SDK-loading failures, before credential use.
  console.error(
    JSON.stringify({
      event: "account_service_failed",
      diagnosticVersion: 2,
      stage,
      phase,
      requestId,
      runtime: process.version,
      ...accountFailureDetails(error),
      configuration: accountConfiguration(),
      moduleLoad,
    }),
  );
  throw new AppError(
    503,
    "ACCOUNT_UNAVAILABLE",
    "Couldn't connect to your account. Please try again in a moment; your current draft is still here.",
    true,
  );
}
export function requireAccount(user: RequestUser) {
  if (user.guest)
    throw new AppError(401, "SIGN_IN_REQUIRED", "Sign in to save, share, or edit a saved trip.");
}
export function requireProfile(user: RequestUser): Profile {
  requireAccount(user);
  if (!user.profile)
    throw new AppError(
      409,
      "PROFILE_REQUIRED",
      "Choose a username to finish setting up your account.",
    );
  return user.profile;
}
type Credential = { uid: string; hash: string; salt: string };
export async function demoAuth(email: string, password: string, username?: string) {
  if (!isDemo()) throw new AppError(404, "NOT_FOUND", "That page could not be found.");
  const key = createHash("sha256").update(email.toLowerCase()).digest("hex");
  const salt = randomBytes(16).toString("hex");
  const hash = ((await hashPassword(password, salt, 64)) as Buffer).toString("hex");
  return repository().transaction(async (tx) => {
    const credential = await tx.get<Credential>("credentials", key);
    if (username !== undefined) {
      const valid = usernameSchema.parse(username);
      const reservation = await tx.get<{ uid: string }>("usernames", valid.toLowerCase());
      if (credential)
        throw new AppError(
          409,
          "EMAIL_TAKEN",
          "An account already uses this email. Sign in instead.",
        );
      if (reservation)
        throw new AppError(
          409,
          "USERNAME_TAKEN",
          "That username is taken. Choose another one.",
          false,
          { username: "That username is already in use." },
        );
      const profile: Profile = {
        uid: randomUUID(),
        username: valid,
        email: email.toLowerCase(),
        createdAt: new Date().toISOString(),
      };
      tx.set("users", profile.uid, profile);
      tx.set("usernames", valid.toLowerCase(), { uid: profile.uid });
      tx.set("credentials", key, { uid: profile.uid, hash, salt });
      return profile;
    }
    const candidate = (await hashPassword(password, credential?.salt ?? salt, 64)) as Buffer;
    if (!credential || !timingSafeEqual(candidate, Buffer.from(credential.hash, "hex")))
      throw new AppError(
        401,
        "INVALID_CREDENTIALS",
        "The email or password doesn't match. Check them and try again.",
      );
    const profile = await tx.get<Profile>("users", credential.uid);
    if (!profile) throw new AppError(401, "INVALID_CREDENTIALS", "Sign in again to continue.");
    return profile;
  });
}
export async function changeDemoPassword(user: RequestUser, current: string, next: string) {
  const profile = requireProfile(user);
  const key = createHash("sha256").update(profile.email.toLowerCase()).digest("hex");
  await repository().transaction(async (tx) => {
    const credential = await tx.get<Credential>("credentials", key);
    if (
      !credential ||
      !timingSafeEqual(
        (await hashPassword(current, credential.salt, 64)) as Buffer,
        Buffer.from(credential.hash, "hex"),
      )
    )
      throw new AppError(400, "WRONG_PASSWORD", "Your current password doesn't match. Try again.");
    const salt = randomBytes(16).toString("hex");
    tx.set("credentials", key, {
      uid: profile.uid,
      salt,
      hash: ((await hashPassword(next, salt, 64)) as Buffer).toString("hex"),
    });
  });
}
