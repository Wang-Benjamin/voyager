import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createRequire } from "node:module";

// Use Node's real loader in a fresh process, without Vitest's Firebase mocks.
assert.equal(process.features.require_module, false);
const { getAuth } = await import("firebase-admin/auth");
const { initializeApp, deleteApp } = await import("firebase-admin/app");
const app = initializeApp({ projectId: "demo-runtime-test" }, "runtime-compatibility");
try {
  await assert.rejects(getAuth(app).verifyIdToken("not-a-jwt", true), {
    code: "auth/argument-error",
  });
} finally {
  await deleteApp(app);
}

// Exercise the same dependency instances Firebase Admin resolves, including the
// JWK-to-public-key conversion that uses jose. All keys are synthetic and local.
const require = createRequire(import.meta.url);
const firebaseRequire = createRequire(require.resolve("firebase-admin/auth"));
const jwks = firebaseRequire("jwks-rsa");
const jwt = firebaseRequire("jsonwebtoken");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const { privateKey: otherPrivateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const kid = "synthetic-signing-key";
const client = jwks({
  jwksUri: "https://unused.invalid/.well-known/jwks.json",
  cache: false,
  fetcher: async () => ({
    keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }],
  }),
});
const signingKey = await client.getSigningKey(kid);
assert.equal(signingKey.getPublicKey(), publicKey.export({ format: "pem", type: "spki" }));
const signOptions = {
  algorithm: "RS256",
  keyid: kid,
  issuer: "https://securetoken.google.com/demo-runtime-test",
  audience: "demo-runtime-test",
  expiresIn: 60,
};
const verifyOptions = {
  algorithms: ["RS256"],
  issuer: signOptions.issuer,
  audience: signOptions.audience,
};
const token = jwt.sign({ sub: "synthetic-user" }, privateKey, signOptions);
const verified = jwt.verify(token, signingKey.getPublicKey(), verifyOptions);
assert.equal(verified.sub, "synthetic-user");

const forged = jwt.sign({ sub: "synthetic-user" }, otherPrivateKey, signOptions);
assert.throws(() => jwt.verify(forged, signingKey.getPublicKey(), verifyOptions), {
  name: "JsonWebTokenError",
  message: "invalid signature",
});
const expired = jwt.sign({ sub: "synthetic-user" }, privateKey, { ...signOptions, expiresIn: -1 });
assert.throws(() => jwt.verify(expired, signingKey.getPublicKey(), verifyOptions), {
  name: "TokenExpiredError",
});
await assert.rejects(client.getSigningKey("unknown-key"), { name: "SigningKeyNotFoundError" });
console.log("Firebase Auth loads; JWKS signatures, expiry and unknown keys are checked.");
