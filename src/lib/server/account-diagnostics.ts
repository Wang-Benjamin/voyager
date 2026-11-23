import "server-only";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { configured } from "./config";

const runtimeCodes = new Set([
  "SERVICE_NOT_CONFIGURED",
  "ERR_MODULE_NOT_FOUND",
  "MODULE_NOT_FOUND",
  "ERR_REQUIRE_ESM",
  "ERR_REQUIRE_ASYNC_MODULE",
  "ERR_REQUIRE_CYCLE_MODULE",
  "ERR_UNKNOWN_FILE_EXTENSION",
  "ERR_UNSUPPORTED_DIR_IMPORT",
  "ERR_INVALID_PACKAGE_CONFIG",
  "ERR_INVALID_PACKAGE_TARGET",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_PACKAGE_IMPORT_NOT_DEFINED",
  "ERR_IMPORT_ATTRIBUTE_MISSING",
  "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE",
  "ERR_UNSUPPORTED_ESM_URL_SCHEME",
  "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING",
  "ERR_DLOPEN_FAILED",
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ERR_OSSL_UNSUPPORTED",
  "ERR_OSSL_PEM_NO_START_LINE",
  "ERR_OSSL_ASN1_TOO_LONG",
]);
export function accountFailureCode(error: unknown): string | number | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return;
  const { code } = error;
  if (typeof code === "number" && Number.isSafeInteger(code)) return code;
  if (
    typeof code === "string" &&
    (/^(?:auth|app)\/[a-z-]{1,60}$/.test(code) || runtimeCodes.has(code))
  )
    return code;
}

export function accountFailureDetails(error: unknown) {
  const knownNames = [
    "Error",
    "TypeError",
    "ReferenceError",
    "SyntaxError",
    "RangeError",
    "AppError",
    "FirebaseError",
    "FirebaseAuthError",
    "FirebaseAppError",
    "ChunkLoadError",
  ];
  const errorType =
    error instanceof Error && knownNames.includes(error.name) ? error.name : "OtherError";
  let reason = "unclassified";
  // Match known failure shapes to fixed labels; never copy a provider's message.
  if (error instanceof Error) {
    if (/getAuth is not a function/.test(error.message)) reason = "auth_export_unavailable";
    else if (/getOrInitService is not a function/.test(error.message))
      reason = "incompatible_admin_app";
    else if (/verifyIdToken is not a function/.test(error.message))
      reason = "token_verifier_unavailable";
    else if (/require is not defined/.test(error.message)) reason = "require_unavailable";
  }
  return {
    code: accountFailureCode(error) ?? "UNCLASSIFIED",
    errorType,
    causeCode:
      error && typeof error === "object" && "cause" in error
        ? accountFailureCode(error.cause)
        : undefined,
    reason,
  };
}

export function accountConfiguration() {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const publicProjectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  const email = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY;
  const projectIdPresent = configured(projectId);
  const publicProjectIdPresent = configured(publicProjectId);
  const clientEmailPresent = configured(email);
  let privateKeyStatus: "missing" | "invalid" | "parseable" = "missing";
  let privateKeyIsRsa: boolean | null = null;
  let publicKeyFingerprint: string | null = null;
  if (configured(privateKey)) {
    try {
      const key = createPrivateKey(privateKey.replace(/\\n/g, "\n"));
      privateKeyStatus = "parseable";
      privateKeyIsRsa = key.asymmetricKeyType === "rsa";
      // A public-key fingerprint permits comparisons without exposing private material.
      publicKeyFingerprint = createHash("sha256")
        .update(createPublicKey(key).export({ type: "spki", format: "der" }))
        .digest("hex");
    } catch {
      privateKeyStatus = "invalid";
    }
  }
  return {
    projectIdPresent,
    publicProjectIdPresent,
    projectIdsMatch:
      projectIdPresent && publicProjectIdPresent ? projectId === publicProjectId : null,
    clientEmailPresent,
    serviceAccountProjectMatches:
      projectIdPresent && clientEmailPresent
        ? email.endsWith(`@${projectId}.iam.gserviceaccount.com`)
        : null,
    privateKeyStatus,
    privateKeyIsRsa,
    publicKeyFingerprint,
    publicModeConnected: process.env.NEXT_PUBLIC_APP_MODE === "connected",
    authEmulatorConfigured: Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST?.trim()),
    firestoreEmulatorConfigured: Boolean(process.env.FIRESTORE_EMULATOR_HOST?.trim()),
  };
}
