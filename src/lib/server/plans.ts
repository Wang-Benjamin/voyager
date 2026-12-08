import "server-only";
import { randomBytes, createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type Itinerary,
  type Member,
  type Plan,
  type Profile,
  type AccessRole,
  itinerarySchema,
} from "../domain/schema";
import { repository } from "./repository";
import { AppError } from "./errors";
import { requireProfile, type RequestUser } from "./session";
import { isDemo } from "./config";
import { enrichMissingPrices } from "./price-estimates";

type PriceOptions = { signal?: AbortSignal; requestId?: string };

export function canRead(plan: Plan, uid: string) {
  return Boolean(plan.members[uid]);
}
export function canEdit(plan: Plan, uid: string) {
  return ["owner", "editor"].includes(plan.members[uid]?.role);
}
export function ownerOnly(plan: Plan, uid: string) {
  if (plan.ownerId !== uid)
    throw new AppError(
      403,
      "OWNER_REQUIRED",
      "Only the trip owner can change sharing or delete this trip.",
    );
}
export async function readPlan(id: string, user: RequestUser): Promise<Plan> {
  requireProfile(user);
  const plan = await repository().get<Plan>("plans", id);
  if (!plan || !canRead(plan, user.uid))
    throw new AppError(
      404,
      "PLAN_NOT_FOUND",
      "This trip is unavailable. It may have been deleted, or your access may have changed.",
    );
  return plan;
}
export async function createPlan(
  itinerary: Itinerary,
  user: RequestUser,
  requestId: string,
  options: PriceOptions = {},
): Promise<Plan> {
  const profile = requireProfile(user);
  const receipt = createHash("sha256").update(`${user.uid}:${requestId}`).digest("hex");
  const id = `trip_${receipt.slice(0, 32)}`;
  const saved = await repository().get<Plan>("plans", id);
  if (saved) return saved;
  const validated = itinerarySchema.parse(itinerary);
  const clean = isDemo()
    ? validated
    : await enrichMissingPrices(validated, {
        ...options,
        privateValues: [profile.username, profile.email],
      });
  options.signal?.throwIfAborted();
  return repository().transaction(async (tx) => {
    const exists = await tx.get<Plan>("plans", id);
    if (exists) return exists;
    const now = new Date().toISOString();
    const plan: Plan = {
      ...clean,
      id,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      ownerId: user.uid,
      memberIds: [user.uid],
      members: { [user.uid]: { uid: user.uid, username: profile.username, role: "owner" } },
      receipts: [requestId],
    };
    enforceSize(plan);
    tx.set("plans", id, plan);
    return plan;
  });
}
export function enforceSize(plan: Plan) {
  if (Buffer.byteLength(JSON.stringify(plan)) > 500 * 1024)
    throw new AppError(
      413,
      "TRIP_TOO_LARGE",
      "This trip has too much detail to save. Shorten a few descriptions and try again.",
    );
}
export function updatedPlan(
  plan: Plan,
  itinerary: Itinerary,
  uid: string,
  expectedRevision: number,
  mutationId: string,
): Plan {
  if (!canEdit(plan, uid))
    throw new AppError(
      403,
      "READ_ONLY",
      "You have view-only access. Ask the owner for permission to edit.",
    );
  if (plan.receipts.includes(mutationId)) return plan;
  if (plan.revision !== expectedRevision)
    throw new AppError(
      409,
      "CONFLICT",
      "Someone changed this trip before your edit was saved. Your edit is kept locally. Review the latest trip before applying it again.",
    );
  if (itinerary.id !== plan.id)
    throw new AppError(400, "PLAN_ID", "This change belongs to a different trip.");
  if (!isDeepStrictEqual(itinerary.input, plan.input) || itinerary.timezone !== plan.timezone)
    throw new AppError(
      400,
      "IMMUTABLE_INPUT",
      "Create a new trip to change its dates, destination, travelers, or budget.",
    );
  const result = {
    ...plan,
    title: itinerary.title,
    days: itinerary.days,
    limitations: itinerary.limitations,
    revision: plan.revision + 1,
    updatedAt: new Date().toISOString(),
    receipts: [...plan.receipts.slice(-39), mutationId],
  };
  enforceSize(result);
  return result;
}
export async function updatePlan(
  id: string,
  itinerary: Itinerary,
  user: RequestUser,
  expectedRevision: number,
  mutationId: string,
  options: PriceOptions = {},
) {
  const profile = requireProfile(user);
  const current = await readPlan(id, user);
  const preflight = updatedPlan(current, itinerary, user.uid, expectedRevision, mutationId);
  if (preflight === current) return current;
  const clean = isDemo()
    ? itinerary
    : await enrichMissingPrices(itinerarySchema.parse(itinerary), {
        ...options,
        privateValues: [profile.username, profile.email],
      });
  options.signal?.throwIfAborted();
  return repository().transaction(async (tx) => {
    const plan = await tx.get<Plan>("plans", id);
    if (!plan || !canRead(plan, user.uid))
      throw new AppError(404, "PLAN_NOT_FOUND", "This trip is no longer available.");
    const changed = updatedPlan(plan, clean, user.uid, expectedRevision, mutationId);
    tx.set("plans", id, changed);
    return changed;
  });
}
export async function updateAccess(
  id: string,
  user: RequestUser,
  expectedRevision: number,
  mutationId: string,
  username: string | undefined,
  role: "viewer" | "editor" | "remove",
  memberId?: string,
) {
  requireProfile(user);
  return repository().transaction(async (tx) => {
    const plan = await tx.get<Plan>("plans", id);
    if (!plan) throw new AppError(404, "PLAN_NOT_FOUND", "This trip is no longer available.");
    ownerOnly(plan, user.uid);
    if (plan.receipts.includes(mutationId)) return plan;
    if (plan.revision !== expectedRevision)
      throw new AppError(
        409,
        "CONFLICT",
        "This trip's access changed. Refresh the trip and try again.",
      );
    if (memberId && !plan.members[memberId])
      throw new AppError(404, "MEMBER_NOT_FOUND", "This person no longer has access to the trip.");
    const reservation = memberId
      ? { uid: memberId }
      : username
        ? await tx.get<{ uid: string }>("usernames", username.toLowerCase())
        : null;
    const target = reservation && (await tx.get<Profile>("users", reservation.uid));
    if (!target)
      throw new AppError(
        404,
        "USER_NOT_FOUND",
        "No account has that username. Ask your collaborator to register first.",
      );
    if (target.uid === plan.ownerId)
      throw new AppError(400, "OWNER_ROLE", "The owner always keeps ownership of this trip.");
    if (role !== "remove" && !plan.members[target.uid] && plan.memberIds.length >= 20)
      throw new AppError(400, "MEMBER_LIMIT", "This demo supports up to 20 people per trip.");
    const members: Record<string, Member> = { ...plan.members };
    if (role === "remove") delete members[target.uid];
    else members[target.uid] = { uid: target.uid, username: target.username, role };
    const changed = {
      ...plan,
      members,
      memberIds: Object.keys(members),
      revision: plan.revision + 1,
      updatedAt: new Date().toISOString(),
      receipts: [...plan.receipts.slice(-39), mutationId],
    };
    tx.set("plans", id, changed);
    return changed;
  });
}
type ShareLink = {
  planId: string;
  ownerId: string;
  expiresAt: number;
  revoked: boolean;
  createdAt: string;
};
export function tokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}
export async function createShare(id: string, user: RequestUser) {
  const token = randomBytes(32).toString("base64url");
  const hash = tokenHash(token);
  const expiresAt = Date.now() + 7 * 86400000;
  await repository().transaction(async (tx) => {
    const plan = await tx.get<Plan>("plans", id);
    if (!plan) throw new AppError(404, "PLAN_NOT_FOUND", "This trip is no longer available.");
    ownerOnly(plan, requireProfile(user).uid);
    tx.set("shareLinks", hash, {
      planId: id,
      ownerId: user.uid,
      expiresAt,
      revoked: false,
      createdAt: new Date().toISOString(),
    } satisfies ShareLink);
  });
  return { token, linkId: hash, expiresAt };
}
export async function sharedPlan(token: string) {
  const link = await repository().get<ShareLink>("shareLinks", tokenHash(token));
  if (!link || link.revoked || link.expiresAt <= Date.now())
    throw new AppError(
      404,
      "LINK_UNAVAILABLE",
      "This sharing link is invalid, expired, or revoked. Ask the owner for a new link.",
    );
  const plan = await repository().get<Plan>("plans", link.planId);
  if (!plan)
    throw new AppError(404, "LINK_UNAVAILABLE", "This shared trip is no longer available.");
  if (plan.linksRevokedAt && Date.parse(link.createdAt) <= plan.linksRevokedAt)
    throw new AppError(
      404,
      "LINK_UNAVAILABLE",
      "This sharing link was revoked. Ask the owner for a new link.",
    );
  return plan;
}
export function roleOf(plan: Plan | null, uid?: string): AccessRole | null {
  return plan && uid ? (plan.members[uid]?.role ?? null) : null;
}
