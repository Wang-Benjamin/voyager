import { NextRequest } from "next/server";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  activitySchema,
  itinerarySchema,
  usernameSchema,
  type Plan,
  type Profile,
} from "@/lib/domain/schema";
import { publicItinerary, summary } from "@/lib/domain/itinerary";
import { publicConfig, isDemo, limit } from "@/lib/server/config";
import { AppError, errorResponse } from "@/lib/server/errors";
import {
  requestUser,
  requireAccount,
  requireProfile,
  demoAuth,
  sessionCookie,
  logoutCookie,
  changeDemoPassword,
  type RequestUser,
} from "@/lib/server/session";
import { repository } from "@/lib/server/repository";
import {
  createPlan,
  readPlan,
  updatePlan,
  updateAccess,
  ownerOnly,
  createShare,
  sharedPlan,
} from "@/lib/server/plans";
import { generateTrip, reviseTrip } from "@/lib/server/planner";
import { refinementSchema } from "@/lib/domain/schema";
import { resolvePlace } from "@/lib/server/places";
import { googleDetails, googleRoute } from "@/lib/server/google";
import { consumeQuota, ipKey } from "@/lib/server/quotas";
import { planningInputSchema, todayInZone } from "@/lib/domain/planning";
import { suggestCities } from "@/lib/server/cities";
import { generationResponse } from "@/lib/server/generation-response";
import { refreshGooglePlaces } from "@/lib/server/place-refresh";
import { googlePhotoPlaceIdSchema } from "@/lib/domain/place-photo";
import { googlePhoto } from "@/lib/server/google-photos";

export const runtime = "nodejs";
export const maxDuration = 120;
const id = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9_-]+$/);
const mutation = z.object({
  expectedRevision: z.number().int().min(1),
  mutationId: z.string().uuid(),
});
const credentials = z
  .object({
    email: z
      .string()
      .trim()
      .email("Enter a valid email address.")
      .max(254)
      .transform((value) => value.toLowerCase()),
    password: z.string().min(8, "Use at least 8 characters.").max(128),
    username: usernameSchema.optional(),
  })
  .strict();

async function body(request: NextRequest): Promise<unknown> {
  if (!request.headers.get("content-type")?.includes("application/json"))
    throw new AppError(415, "JSON_REQUIRED", "Please send this request as JSON.");
  const reader = request.body?.getReader();
  if (!reader) throw new AppError(400, "EMPTY_REQUEST", "This request is empty. Please try again.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    length += part.value.length;
    if (length > 600 * 1024) {
      await reader.cancel();
      throw new AppError(
        413,
        "REQUEST_TOO_LARGE",
        "This change is too large. Shorten a few descriptions and try again.",
      );
    }
    chunks.push(part.value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AppError(400, "INVALID_JSON", "This request couldn't be read. Please try again.");
  }
}
function sameOrigin(request: NextRequest) {
  if (request.method === "GET") return;
  const origin = request.headers.get("origin");
  if (!origin) return;
  const allowed = new Set([
    new URL(process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000").origin,
  ]);
  if (process.env.NODE_ENV !== "production") {
    allowed.add("http://127.0.0.1:3000");
    allowed.add("http://localhost:3000");
  }
  if (!allowed.has(origin))
    throw new AppError(
      403,
      "ORIGIN",
      "This request came from another website. Return to Voyager and try again.",
    );
}
async function updateProfile(user: RequestUser, username: string, email?: string) {
  requireAccount(user);
  return repository().transaction(async (tx) => {
    const profile = await tx.get<Profile>("users", user.uid);
    const claimed = await tx.get<{ uid: string }>("usernames", username.toLowerCase());
    if (claimed && claimed.uid !== user.uid)
      throw new AppError(
        409,
        "USERNAME_TAKEN",
        "That username is already in use. Choose another one.",
        false,
        { username: "That username is taken." },
      );
    if (!profile && !email)
      throw new AppError(
        400,
        "PROFILE_EMAIL",
        "Your account email could not be verified. Sign in again.",
      );
    const changed: Profile = {
      uid: user.uid,
      username,
      email: profile?.email ?? email!,
      createdAt: profile?.createdAt ?? new Date().toISOString(),
    };
    if (profile && profile.username.toLowerCase() !== username.toLowerCase())
      tx.delete("usernames", profile.username.toLowerCase());
    tx.set("usernames", username.toLowerCase(), { uid: user.uid });
    tx.set("users", user.uid, changed);
    return changed;
  });
}
async function dispatch(
  request: NextRequest,
  user: RequestUser,
  path: string[],
  requestId: string,
): Promise<Response> {
  const method = request.method;
  const route = path.join("/");
  if (method === "GET" && route === "config") return Response.json(publicConfig());
  if (method === "GET" && route === "destinations") {
    const query = z.string().trim().min(2).max(100).parse(request.nextUrl.searchParams.get("q"));
    await consumeQuota(`cities_${user.uid}`, 40, "minute");
    return Response.json({ suggestions: await suggestCities(query) });
  }
  if (method === "GET" && route === "session")
    return Response.json({
      profile: user.profile,
      needsProfile: !user.guest && !user.profile,
      mode: isDemo() ? "demo" : "connected",
    });
  if (method === "POST" && route === "auth") {
    await consumeQuota(
      `auth_${ipKey(request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local")}`,
      10,
      "minute",
    );
    const input = credentials.parse(await body(request));
    const profile = await demoAuth(input.email, input.password, input.username);
    return Response.json(
      { profile },
      { headers: { "Set-Cookie": sessionCookie(profile.uid, false) } },
    );
  }
  if (method === "POST" && route === "logout")
    return Response.json({ ok: true }, { headers: { "Set-Cookie": logoutCookie() } });
  if (method === "PATCH" && route === "profile/password") {
    if (!isDemo())
      throw new AppError(
        400,
        "FIREBASE_PASSWORD",
        "Use your account's password change form to continue.",
      );
    const input = z
      .object({
        currentPassword: z.string().min(1).max(128),
        newPassword: z.string().min(8).max(128),
      })
      .strict()
      .parse(await body(request));
    await consumeQuota(`password_${user.uid}`, 5, "minute");
    await changeDemoPassword(user, input.currentPassword, input.newPassword);
    return Response.json({ ok: true });
  }
  if ((method === "PATCH" || method === "POST") && route === "profile") {
    requireAccount(user);
    const input = z
      .object({ username: usernameSchema })
      .strict()
      .parse(await body(request));
    let email: string | undefined;
    if (!isDemo() && !user.profile) {
      const { getAuth } = await import("firebase-admin/auth");
      const { adminApp } = await import("@/lib/server/repository");
      email = (await getAuth(await adminApp()).getUser(user.uid)).email;
    }
    return Response.json({ profile: await updateProfile(user, input.username, email) });
  }
  if (method === "POST" && route === "planner/generate") {
    const input = planningInputSchema(todayInZone(request.headers.get("X-Voyager-Timezone"))).parse(
      await body(request),
    );
    await consumeQuota(`plan_${user.uid}`, 5, "minute");
    if (!isDemo())
      await consumeQuota(
        `planner_ip_${ipKey(request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown")}`,
        10,
      );
    return request.headers.get("Accept")?.includes("application/x-ndjson")
      ? generationResponse(
          input,
          requestId,
          request.signal,
          user.profile ? [user.profile.username, user.profile.email] : [],
        )
      : Response.json({
          itinerary: await generateTrip(input, {
            signal: request.signal,
            requestId,
            privateValues: user.profile ? [user.profile.username, user.profile.email] : [],
          }),
        });
  }
  if (method === "POST" && route === "planner/revise") {
    const input = z
      .object({
        itinerary: itinerarySchema,
        dayIds: z.array(id).min(1).max(14),
        feedback: z.string().trim().min(1, "Describe what you want to change.").max(1200),
        refinement: refinementSchema.optional(),
      })
      .strict()
      .parse(await body(request));
    const saved = await repository().get<Plan>("plans", input.itinerary.id);
    if (saved) {
      const allowed = await readPlan(saved.id, user);
      if (!["owner", "editor"].includes(allowed.members[user.uid].role))
        throw new AppError(
          403,
          "READ_ONLY",
          "Ask the owner for editing access before revising this trip.",
        );
      if (allowed.revision !== input.itinerary.revision)
        throw new AppError(
          409,
          "CONFLICT",
          "This trip changed. Load the latest version before requesting a revision.",
        );
    }
    await consumeQuota(`revise_${user.uid}`, 5, "minute");
    return Response.json(
      await reviseTrip(input.itinerary, input.dayIds, input.feedback, {
        refinement: input.refinement,
        signal: request.signal,
        requestId,
        privateValues: user.profile ? [user.profile.username, user.profile.email] : [],
      }),
    );
  }
  if (route === "plans" && method === "GET") {
    requireProfile(user);
    const plans = await repository().list<Plan>("plans", "memberIds", user.uid, 100);
    return Response.json({
      plans: plans
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((plan) => summary(plan, user.uid)),
    });
  }
  if (route === "plans" && method === "POST") {
    const input = z
      .object({ itinerary: itinerarySchema, mutationId: z.string().uuid() })
      .strict()
      .parse(await body(request));
    requireProfile(user);
    await consumeQuota(`save_${user.uid}`, 20, "minute");
    return Response.json(
      {
        plan: await refreshGooglePlaces(
          await createPlan(input.itinerary, user, input.mutationId, {
            signal: request.signal,
            requestId,
          }),
        ),
      },
      { status: 201 },
    );
  }
  if (path[0] === "plans" && path[1]) {
    const planId = id.parse(path[1]);
    if (path.length === 2 && method === "GET") {
      const plan = await readPlan(planId, user);
      const known = request.nextUrl.searchParams.get("knownRevision");
      if (known !== null && z.coerce.number().int().nonnegative().parse(known) === plan.revision)
        return Response.json({ unchanged: true });
      return Response.json({ plan: await refreshGooglePlaces(plan) });
    }
    if (path.length === 2 && method === "PATCH") {
      const input = mutation
        .extend({ itinerary: itinerarySchema })
        .strict()
        .parse(await body(request));
      return Response.json({
        plan: await refreshGooglePlaces(
          await updatePlan(
            planId,
            input.itinerary,
            user,
            input.expectedRevision,
            input.mutationId,
            {
              signal: request.signal,
              requestId,
            },
          ),
        ),
      });
    }
    if (path.length === 2 && method === "DELETE") {
      requireProfile(user);
      const input = mutation.strict().parse(await body(request));
      await repository().transaction(async (tx) => {
        const plan = await tx.get<Plan>("plans", planId);
        if (!plan) return;
        ownerOnly(plan, user.uid);
        if (plan.revision !== input.expectedRevision)
          throw new AppError(409, "CONFLICT", "This trip changed. Refresh it before deleting.");
        tx.delete("plans", planId);
      });
      return Response.json({ ok: true });
    }
    if (path[2] === "access" && method === "PATCH") {
      const input = mutation
        .extend({
          username: usernameSchema.optional(),
          memberId: id.optional(),
          role: z.enum(["viewer", "editor", "remove"]),
        })
        .strict()
        .refine((value) => Boolean(value.username) !== Boolean(value.memberId), {
          message: "Choose a username or an existing collaborator.",
          path: ["username"],
        })
        .parse(await body(request));
      return Response.json({
        plan: await refreshGooglePlaces(
          await updateAccess(
            planId,
            user,
            input.expectedRevision,
            input.mutationId,
            input.username,
            input.role,
            input.memberId,
          ),
        ),
      });
    }
    if (path[2] === "links" && method === "POST") {
      requireProfile(user);
      await consumeQuota(`links_${user.uid}`, 5, "minute");
      return Response.json(await createShare(planId, user), { status: 201 });
    }
    if (path[2] === "links" && method === "GET") {
      const plan = await readPlan(planId, user);
      ownerOnly(plan, user.uid);
      const links = await repository().list<{
        planId: string;
        ownerId: string;
        expiresAt: number;
        revoked: boolean;
        createdAt: string;
      }>("shareLinks", "planId", planId);
      return Response.json({
        links: links.map((link) => ({
          expiresAt: link.expiresAt,
          revoked:
            link.revoked ||
            Boolean(plan.linksRevokedAt && Date.parse(link.createdAt) <= plan.linksRevokedAt),
          createdAt: link.createdAt,
        })),
      });
    }
    if (path[2] === "links" && method === "DELETE") {
      const input = z
        .object({ all: z.literal(true) })
        .strict()
        .parse(await body(request));
      if (!input.all) throw new AppError(400, "INVALID_LINK", "Choose the links to revoke.");
      const plan = await readPlan(planId, user);
      ownerOnly(plan, user.uid);
      await repository().transaction(async (tx) => {
        const current = await tx.get<Plan>("plans", planId);
        if (!current)
          throw new AppError(404, "PLAN_NOT_FOUND", "This trip is no longer available.");
        ownerOnly(current, user.uid);
        tx.set("plans", planId, {
          ...current,
          linksRevokedAt: Date.now(),
          revision: current.revision + 1,
          updatedAt: new Date().toISOString(),
        });
      });
      return Response.json({ ok: true });
    }
  }
  if (route === "shares/read" && method === "POST") {
    const input = z
      .object({
        token: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
        knownRevision: z.number().int().nonnegative().optional(),
      })
      .strict()
      .parse(await body(request));
    await consumeQuota(`shared_${user.uid}`, 30, "minute");
    const plan = await sharedPlan(input.token);
    if (input.knownRevision === plan.revision) return Response.json({ unchanged: true });
    return Response.json({ itinerary: publicItinerary(await refreshGooglePlaces(plan)) });
  }
  if (route === "places/refresh" && method === "POST") {
    const input = z
      .object({ itinerary: itinerarySchema })
      .strict()
      .parse(await body(request));
    await consumeQuota(`refresh_${user.uid}`, 10, "minute");
    return Response.json({ itinerary: await refreshGooglePlaces(input.itinerary) });
  }
  if (route === "places/photo" && method === "POST") {
    const input = z
      .object({ placeId: googlePhotoPlaceIdSchema })
      .strict()
      .parse(await body(request));
    await consumeQuota(
      `photo_${user.uid}`,
      limit("GOOGLE_PLACES_PHOTO_MINUTE_LIMIT", 40),
      "minute",
    );
    return Response.json(await googlePhoto(input.placeId, request.signal));
  }
  if (route === "places/details" && method === "POST") {
    const input = z
      .object({ activity: activitySchema, reviews: z.boolean() })
      .strict()
      .parse(await body(request));
    await consumeQuota(`details_${user.uid}`, 20, "minute");
    return Response.json(await googleDetails(input.activity, input.reviews));
  }
  if (route === "places/resolve" && method === "POST") {
    const input = z
      .object({
        name: z.string().trim().min(2).max(160),
        address: z.string().trim().min(2).max(300),
        destination: z.string().max(160),
      })
      .strict()
      .parse(await body(request));
    await consumeQuota(`resolve_${user.uid}`, 15, "minute");
    return Response.json({
      candidate: await resolvePlace(input.name, input.address, input.destination),
    });
  }
  if (route === "routes" && method === "POST") {
    const input = z
      .object({
        activities: z.array(activitySchema.pick({ id: true, location: true })).max(12),
        mode: z.enum(["walk", "drive", "transit", "bicycle"]),
      })
      .strict()
      .parse(await body(request));
    await consumeQuota(`route_${user.uid}`, 20, "minute");
    return Response.json(await googleRoute(input.activities, input.mode, true, request.signal));
  }
  if (route === "maps/authorize" && method === "POST") {
    if (!isDemo())
      await consumeQuota("google_maps", limit("GOOGLE_MAPS_MONTHLY_LIMIT", 7000), "month");
    return Response.json({ ok: true });
  }
  throw new AppError(404, "NOT_FOUND", "This page could not be found.");
}
async function handler(request: NextRequest) {
  const requestId = randomUUID();
  try {
    if (
      isDemo() &&
      process.env.NODE_ENV === "production" &&
      process.env.ALLOW_DEMO_DEPLOYMENT !== "true"
    )
      throw new AppError(
        503,
        "DEMO_LOCAL_ONLY",
        "Demo mode is only available locally. Configure the services before deploying Voyager.",
      );
    sameOrigin(request);
    const user = await requestUser(request, requestId);
    const path = request.nextUrl.pathname.replace(/^\/api\//, "").split("/");
    const response = await dispatch(request, user, path, requestId);
    response.headers.set("Cache-Control", "no-store, private");
    response.headers.set("X-Request-Id", requestId);
    if (user.cookie && !response.headers.has("Set-Cookie"))
      response.headers.append("Set-Cookie", user.cookie);
    return response;
  } catch (error) {
    const response = errorResponse(error, requestId);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
}
export { handler as GET, handler as POST, handler as PATCH, handler as DELETE };
