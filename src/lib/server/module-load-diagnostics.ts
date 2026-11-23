import "server-only";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { accountFailureCode, accountFailureDetails } from "./account-diagnostics";

const REDACTED = "[REDACTED]";
const MAX_INPUT = 65536;
const MAX_CAUSES = 3;

function property(value: unknown, key: string): unknown {
  try {
    if (value && typeof value === "object") return Reflect.get(value, key);
  } catch {}
}

function diagnosticRedactor(sensitiveValues: readonly string[], root: string) {
  const secrets = new Set<string>();
  const values = [
    ...sensitiveValues,
    ...Object.entries(process.env)
      .filter(([name]) =>
        /key|secret|token|password|credential|firebase|authorization|cookie|dsn|database_url/i.test(
          name,
        ),
      )
      .map(([, value]) => value),
  ];
  for (const value of values) {
    if (!value || value.length > MAX_INPUT) continue;
    const literal = value.replace(/\\n/g, "\n");
    for (const variant of [value, literal, value.trim(), literal.trim()]) {
      if (!variant) continue;
      secrets.add(variant);
      secrets.add(JSON.stringify(variant).slice(1, -1));
      try {
        secrets.add(encodeURIComponent(variant));
      } catch {}
    }
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  const secretPattern = ordered.length
    ? new RegExp(
        ordered.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
        "g",
      )
    : undefined;
  return (value: unknown, limit = 1536): string | undefined => {
    if (typeof value !== "string") return;
    if (value.length > MAX_INPUT) return "[OMITTED: oversized diagnostic text]";
    let text = value;
    // Redact before truncating so a truncated credential cannot escape an exact match.
    if (secretPattern) text = text.replace(secretPattern, REDACTED);
    text = text
      .replace(
        /-----BEGIN(?: [A-Z]+)* PRIVATE KEY-----[\s\S]*?(?:-----END(?: [A-Z]+)* PRIVATE KEY-----|$)/g,
        REDACTED,
      )
      .replace(/\bBearer\s+[a-z0-9._~+/-]+=*/gi, `Bearer ${REDACTED}`)
      .replace(/\b[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\b/gi, REDACTED)
      .replace(/\b(?:ya29\.|1\/\/|AIza|sk-(?:proj-|or-v1-)?)[a-z0-9._~+/-]{8,}/gi, REDACTED)
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, `$1${REDACTED}@`)
      .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, "[REDACTED_EMAIL]")
      .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#'"\)]+)[?#][^\s'"\)]*/gi, `$1?${REDACTED}`)
      .replace(
        /\b((?:[a-z0-9_-]*_)?(?:password|passphrase|token|secret|api[_-]?key|authorization|cookie))\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
        `$1=${REDACTED}`,
      )
      .replace(/\b[a-z0-9_+=-]{48,}\b/gi, REDACTED);
    for (const directory of new Set([root, process.cwd()])) {
      if (directory.length > 1) text = text.split(directory).join("<app>");
    }
    return text.length > limit ? `${text.slice(0, limit)}[TRUNCATED]` : text;
  };
}

type Redactor = ReturnType<typeof diagnosticRedactor>;

function describeException(value: unknown, redact: Redactor) {
  let details: ReturnType<typeof accountFailureDetails>;
  try {
    details = accountFailureDetails(value);
  } catch {
    details = {
      code: "UNCLASSIFIED",
      errorType: "OtherError",
      causeCode: undefined,
      reason: "unclassified",
    };
  }
  const message = typeof value === "string" ? value : property(value, "message");
  const stack = property(value, "stack");
  const boundedMessage =
    typeof message === "string" && message.length <= MAX_INPUT ? message : undefined;
  // Turbopack stringifies an inner error and drops its code/cause; recover known labels.
  const wrappedCode = boundedMessage
    ? boundedMessage
        .match(/\b(?:ERR_[A-Z_]+|MODULE_NOT_FOUND|E[A-Z_]{2,})\b/g)
        ?.map((code) => accountFailureCode({ code }))
        .find((code) => code !== undefined)
    : undefined;
  const wrappedErrorType = boundedMessage
    ? [
        ...boundedMessage.matchAll(
          /\b(TypeError|ReferenceError|SyntaxError|RangeError|Error)(?:\s*\[[A-Z_]+\])?:/g,
        ),
      ].at(-1)?.[1]
    : undefined;
  return {
    ...details,
    wrappedCode,
    wrappedErrorType,
    message: redact(message),
    stackFrames:
      typeof stack === "string" && stack.length <= MAX_INPUT
        ? stack
            .split("\n")
            .filter((line) => /^\s*at\s/.test(line))
            .slice(0, 4)
            .map((line) => redact(line, 384))
        : [],
  };
}

function location(path: string, root: string) {
  const normalized = path.replaceAll("\\", "/");
  const marker = "/node_modules/";
  const index = normalized.lastIndexOf(marker);
  if (index >= 0) return `<node_modules>/${normalized.slice(index + marker.length)}`;
  const local = relative(root, path);
  return !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`)
    ? `<app>/${local.replaceAll("\\", "/")}`
    : `<external>/${basename(path)}`;
}

function readPackage(directory: string): Record<string, unknown> | undefined {
  try {
    const path = join(directory, "package.json");
    // Inspect the artifact as deployed; probes must not add files to Next's trace.
    if (statSync(/* turbopackIgnore: true */ path).size > MAX_INPUT) return;
    const value: unknown = JSON.parse(readFileSync(/* turbopackIgnore: true */ path, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {}
}

function packageFor(entry: string, name: string) {
  let directory = dirname(entry);
  for (let i = 0; i < 6; i++) {
    const metadata = readPackage(directory);
    if (metadata?.name === name) return { directory, metadata };
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
}

function version(metadata?: Record<string, unknown>) {
  const value = metadata?.version;
  return typeof value === "string" &&
    value.length <= 80 &&
    /^\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/i.test(value)
    ? value
    : undefined;
}

function exportTarget(
  value: unknown,
  condition: "import" | "require",
  depth = 0,
): string | undefined {
  if (depth > 3) return;
  if (typeof value === "string") return value;
  if (value && typeof value === "object")
    return exportTarget(
      property(value, condition) ?? property(value, "default") ?? property(value, "node"),
      condition,
      depth + 1,
    );
}

function nativeResolution(root: string, redact: Redactor, externalSpecifier?: string) {
  const fromApp = createRequire(join(root, "package.json"));
  const entries = new Map<string, string>();
  const probes = [
    ["firebase-admin/auth", undefined],
    ["firebase-admin/app", undefined],
    ["jsonwebtoken", "firebase-admin/auth"],
    ["jwks-rsa", "firebase-admin/auth"],
    ["google-auth-library", "firebase-admin/auth"],
    ["jws", "jsonwebtoken"],
    ["jwa", "jws"],
    ["jose", "jwks-rsa"],
  ] as const;
  const packages = probes.map(([specifier, parent]) => {
    const parentEntry = parent ? entries.get(parent) : undefined;
    const resolver = parentEntry ? createRequire(parentEntry) : fromApp;
    const context = parentEntry ? parent : "app";
    try {
      // Resolve only: do not execute SDK code, retry authentication, or contact Firebase.
      const entry = resolver.resolve(/* turbopackIgnore: true */ specifier);
      entries.set(specifier, entry);
      const packageName = specifier.startsWith("firebase-admin/") ? "firebase-admin" : specifier;
      const metadata = packageFor(entry, packageName)?.metadata;
      return {
        specifier,
        context,
        state: "resolved",
        entry: redact(location(entry, root), 256),
        version: version(metadata),
      };
    } catch (error) {
      return {
        specifier,
        context,
        state: "unresolved",
        code: accountFailureCode(error) ?? "UNCLASSIFIED",
      };
    }
  });
  const authEntry = entries.get("firebase-admin/auth");
  let sdk = authEntry ? packageFor(authEntry, "firebase-admin") : undefined;
  if (!sdk) {
    const directory = join(root, "node_modules", "firebase-admin");
    const metadata = readPackage(directory);
    if (metadata?.name === "firebase-admin") sdk = { directory, metadata };
  }
  const checkExport = (condition: "import" | "require") => {
    const target = exportTarget(property(property(sdk?.metadata, "exports"), "./auth"), condition);
    if (!sdk || !target?.startsWith("./")) return;
    const path = resolve(/* turbopackIgnore: true */ sdk.directory, target);
    const directory = resolve(/* turbopackIgnore: true */ sdk.directory);
    if (!path.startsWith(directory + sep)) return;
    return { target: redact(target, 256), exists: existsSync(/* turbopackIgnore: true */ path) };
  };
  let externalModule;
  if (externalSpecifier) {
    // Match the parent context used by the generated external-import chunk.
    const fromChunks = createRequire(
      join(root, process.env.NEXT_DIST_DIR || ".next", "server", "chunks", "__diagnostic__.js"),
    );
    try {
      const entry = fromChunks.resolve(/* turbopackIgnore: true */ externalSpecifier);
      externalModule = {
        specifier: externalSpecifier,
        context: "server_chunks",
        state: "resolved",
        entry: redact(location(entry, root), 256),
      };
    } catch (error) {
      externalModule = {
        specifier: externalSpecifier,
        context: "server_chunks",
        state: "unresolved",
        code: accountFailureCode(error) ?? "UNCLASSIFIED",
      };
    }
  }
  return {
    mode: "require.resolve",
    sdkVersion: version(sdk?.metadata),
    authImportExport: checkExport("import"),
    authRequireExport: checkExport("require"),
    externalModule,
    packages,
  };
}

/** Capture loader details only before credentials are supplied to the SDK. */
export function authModuleLoadDiagnostics(
  error: unknown,
  options: { sensitiveValues?: readonly string[]; root?: string } = {},
) {
  try {
    const root = options.root ?? process.cwd();
    const redact = diagnosticRedactor(options.sensitiveValues ?? [], root);
    const errorChain: ReturnType<typeof describeException>[] = [];
    const seen = new Set<unknown>();
    let current: unknown = error;
    let causeCycleDetected = false;
    while (current !== undefined && current !== null && errorChain.length < MAX_CAUSES) {
      if (seen.has(current)) {
        causeCycleDetected = true;
        break;
      }
      seen.add(current);
      errorChain.push(describeException(current, redact));
      current = property(current, "cause");
    }
    const externalSpecifier = errorChain
      .map(
        ({ message }) => message?.match(/^Failed to load external module ([a-z0-9@._/-]+):/i)?.[1],
      )
      .find(
        (specifier) =>
          specifier !== undefined && /^firebase-admin(?:-[a-z0-9]{8,64})?\/auth$/.test(specifier),
      );
    let resolution:
      ReturnType<typeof nativeResolution> | { mode: "require.resolve"; captureFailed: true };
    try {
      resolution = nativeResolution(root, redact, externalSpecifier);
    } catch {
      resolution = { mode: "require.resolve", captureFailed: true };
    }
    return {
      specifier: "firebase-admin/auth",
      platform: process.platform,
      architecture: process.arch,
      errorChain,
      causeCycleDetected,
      causesTruncated: !causeCycleDetected && current !== undefined && current !== null,
      nativeResolution: resolution,
    };
  } catch {
    // Diagnostics must never replace the original account-service failure.
    return { specifier: "firebase-admin/auth", captureFailed: true };
  }
}
