import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { GET, POST, PATCH, DELETE } from "@/app/api/[...path]/route";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import { type Plan } from "@/lib/domain/schema";
import { toItinerary } from "@/lib/domain/itinerary";
import { sessionCookie } from "@/lib/server/session";

let directory: string;
let owner = "";
let viewer = "";
let editor = "";
let plan: Plan;
function request(
  path: string,
  method = "GET",
  payload?: unknown,
  cookie = "",
  origin = "http://localhost:3000",
  headers: Record<string, string> = {},
) {
  const req = new NextRequest(`http://localhost:3000/api/${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return ({ GET, POST, PATCH, DELETE } as Record<string, typeof GET>)[method](req);
}
async function account(username: string) {
  const response = await request("auth", "POST", {
    email: `${username}@example.test`,
    username,
    password: "Local-test-12345",
  });
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")!.split(";")[0];
}
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "voyager-api-"));
  process.env.APP_MODE = "demo";
  process.env.DEMO_DATA_DIR = directory;
  process.env.SESSION_SECRET = "test-only-session-secret-at-least-32-characters";
  owner = await account("OwnerTest");
  viewer = await account("ViewerTest");
  editor = await account("EditorTest");
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});
describe("authenticated plan boundaries", () => {
  it("limits authentication per IP and allows requests again after the minute resets", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T21:32:10Z"));
    const signIn = (ip: string) =>
      request(
        "auth",
        "POST",
        { email: "missing@example.test", password: "Disposable-test-12345" },
        "",
        "http://localhost:3000",
        { "X-Forwarded-For": ip },
      );
    try {
      for (let attempt = 0; attempt < 10; attempt++)
        expect((await signIn("2001:db8::1")).status).toBe(401);
      const limited = await signIn("2001:db8::1");
      expect(limited.status).toBe(429);
      expect(await limited.json()).toMatchObject({ error: { code: "QUOTA_REACHED" } });
      expect((await signIn("2001:db8::2")).status).toBe(401);
      vi.setSystemTime(new Date("2026-12-07T21:33:10Z"));
      expect((await signIn("2001:db8::1")).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps photo responses private, validates exact inputs, and rejects another origin", async () => {
    const response = await request("places/photo", "POST", { placeId: "ChIJ_demo" }, owner);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ photo: null });
    expect(response.headers.get("Cache-Control")).toBe("no-store, private");
    for (const payload of [
      {},
      { placeId: "" },
      { placeId: "a/b" },
      { placeId: "a".repeat(301) },
      { placeId: "ChIJ_demo", photoName: "places/other/photos/injected" },
      { placeId: "ChIJ_demo", url: "https://attacker.test/photo" },
    ]) {
      const rejected = await request("places/photo", "POST", payload, owner);
      expect(rejected.status).toBe(400);
      expect((await rejected.json()).error.code).toBe("VALIDATION");
    }
    const crossOrigin = await request(
      "places/photo",
      "POST",
      { placeId: "ChIJ_demo" },
      owner,
      "https://attacker.test",
    );
    expect(crossOrigin.status).toBe(403);
    expect((await crossOrigin.json()).error.code).toBe("ORIGIN");
  });

  it("bounds photo requests per signed session user without sharing a user's rate allowance", async () => {
    const previousPhotoLimit = process.env.GOOGLE_PLACES_PHOTO_MINUTE_LIMIT;
    process.env.GOOGLE_PLACES_PHOTO_MINUTE_LIMIT = "1";
    try {
      const firstCookie = sessionCookie(`photo_${randomUUID()}`, true).split(";")[0];
      const secondCookie = sessionCookie(`photo_${randomUUID()}`, true).split(";")[0];
      expect(
        (await request("places/photo", "POST", { placeId: "ChIJ_demo" }, firstCookie)).status,
      ).toBe(200);
      const limited = await request("places/photo", "POST", { placeId: "ChIJ_demo" }, firstCookie);
      expect(limited.status).toBe(429);
      expect((await limited.json()).error).toMatchObject({
        code: "QUOTA_REACHED",
        retryable: true,
      });
      expect(
        (await request("places/photo", "POST", { placeId: "ChIJ_demo" }, secondCookie)).status,
      ).toBe(200);
    } finally {
      if (previousPhotoLimit === undefined) delete process.env.GOOGLE_PLACES_PHOTO_MINUTE_LIMIT;
      else process.env.GOOGLE_PLACES_PHOTO_MINUTE_LIMIT = previousPhotoLimit;
    }
  });

  it("rejects past generation dates and supports real progress events", async () => {
    expect(
      (
        await request("planner/generate", "POST", {
          ...defaultTripInput(),
          startDate: "2000-01-01",
          endDate: "2000-01-02",
        })
      ).status,
    ).toBe(400);
    const stream = await request(
      "planner/generate",
      "POST",
      defaultTripInput(),
      "",
      "http://localhost:3000",
      { Accept: "application/x-ndjson", "X-Voyager-Timezone": "America/Chicago" },
    );
    expect(stream.headers.get("Content-Type")).toContain("application/x-ndjson");
    const events = (await stream.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.filter((event) => event.type === "progress").map((event) => event.stage)).toEqual(
      ["finding_places", "planning_days", "checking_plan"],
    );
    expect(events.at(-1).type).toBe("result");
    const failure = await request(
      "planner/generate",
      "POST",
      { ...defaultTripInput(), destination: "Unknown" },
      "",
      "http://localhost:3000",
      { Accept: "application/x-ndjson" },
    );
    const errors = (await failure.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(errors.at(-1)).toMatchObject({
      type: "error",
      status: 422,
      error: { code: "DEMO_DESTINATION" },
    });
  });
  it("rejects guest persistence, cross-origin mutation, and unexpected ownership fields", async () => {
    const trip = makeDemoTrip(defaultTripInput())!;
    expect(
      (await request("plans", "POST", { itinerary: trip, mutationId: randomUUID() })).status,
    ).toBe(401);
    expect(
      (
        await request(
          "plans",
          "POST",
          { itinerary: trip, mutationId: randomUUID() },
          owner,
          "https://attacker.test",
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await request(
          "plans",
          "POST",
          { itinerary: { ...trip, ownerId: "attacker" }, mutationId: randomUUID() },
          owner,
        )
      ).status,
    ).toBe(400);
  });
  it("saves idempotently and hides plans from uninvited accounts", async () => {
    const payload = { itinerary: makeDemoTrip(defaultTripInput())!, mutationId: randomUUID() };
    const first = await request("plans", "POST", payload, owner);
    expect(first.status).toBe(201);
    plan = (await first.json()).plan;
    const second = await request("plans", "POST", payload, owner);
    expect((await second.json()).plan.id).toBe(plan.id);
    expect(
      await (
        await request(`plans/${plan.id}?knownRevision=${plan.revision}`, "GET", undefined, owner)
      ).json(),
    ).toEqual({ unchanged: true });
    expect(
      (await request(`plans/${plan.id}?knownRevision=${plan.revision}`, "GET", undefined, viewer))
        .status,
    ).toBe(404);
    expect((await request(`plans/${plan.id}`, "GET", undefined, viewer)).status).toBe(404);
  });
  it("grants roles while preventing viewers from writing or editors from sharing", async () => {
    const invite = await request(
      `plans/${plan.id}/access`,
      "PATCH",
      {
        username: "ViewerTest",
        role: "viewer",
        expectedRevision: plan.revision,
        mutationId: randomUUID(),
      },
      owner,
    );
    expect(invite.status).toBe(200);
    plan = (await invite.json()).plan;
    expect((await request(`plans/${plan.id}`, "GET", undefined, viewer)).status).toBe(200);
    expect(
      (
        await request(
          `plans/${plan.id}`,
          "PATCH",
          {
            itinerary: toItinerary(plan),
            expectedRevision: plan.revision,
            mutationId: randomUUID(),
          },
          viewer,
        )
      ).status,
    ).toBe(403);
    const grant = await request(
      `plans/${plan.id}/access`,
      "PATCH",
      {
        username: "EditorTest",
        role: "editor",
        expectedRevision: plan.revision,
        mutationId: randomUUID(),
      },
      owner,
    );
    plan = (await grant.json()).plan;
    expect((await request(`plans/${plan.id}/links`, "POST", {}, editor)).status).toBe(403);
    expect(
      (
        await request(
          `plans/${plan.id}`,
          "DELETE",
          { expectedRevision: plan.revision, mutationId: randomUUID() },
          editor,
        )
      ).status,
    ).toBe(403);
  });
  it("accepts one concurrent edit, rejects the stale edit, and replays the winner safely", async () => {
    const base = toItinerary(plan);
    const first = {
      itinerary: { ...base, title: "First concurrent title" },
      expectedRevision: plan.revision,
      mutationId: randomUUID(),
    };
    const second = {
      itinerary: { ...base, title: "Second concurrent title" },
      expectedRevision: plan.revision,
      mutationId: randomUUID(),
    };
    const [a, b] = await Promise.all([
      request(`plans/${plan.id}`, "PATCH", first, owner),
      request(`plans/${plan.id}`, "PATCH", second, editor),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? first : second;
    const cookie = a.status === 200 ? owner : editor;
    const replay = await request(`plans/${plan.id}`, "PATCH", winner, cookie);
    expect(replay.status).toBe(200);
    const saved = (await replay.json()).plan;
    expect(saved.revision).toBe(plan.revision + 1);
    expect(saved.title).toBe(winner.itinerary.title);
    expect(
      (
        await request(
          "planner/revise",
          "POST",
          {
            itinerary: base,
            dayIds: [base.days[0].id],
            feedback: "More museums please",
          },
          owner,
        )
      ).status,
    ).toBe(409);
    plan = saved;
  });
  it("redacts private planning notes and revokes existing public links", async () => {
    const response = await request(`plans/${plan.id}/links`, "POST", {}, owner);
    const { token } = await response.json();
    const view = await request("shares/read", "POST", { token });
    expect(view.status).toBe(200);
    const shared = (await view.json()).itinerary;
    expect(shared).not.toHaveProperty("members");
    expect(shared).not.toHaveProperty("ownerId");
    expect(shared.input.notes).toBe("");
    expect((await request(`plans/${plan.id}/links`, "DELETE", { all: true }, owner)).status).toBe(
      200,
    );
    expect((await request("shares/read", "POST", { token })).status).toBe(404);
    plan = (await (await request(`plans/${plan.id}`, "GET", undefined, owner)).json()).plan;
  });
  it("revokes collaborators and deletes only with the current owner revision", async () => {
    const memberId = Object.values(plan.members).find(
      (member) => member.username === "EditorTest",
    )!.uid;
    expect((await request("profile", "PATCH", { username: "RenamedEditor" }, editor)).status).toBe(
      200,
    );
    const revoke = await request(
      `plans/${plan.id}/access`,
      "PATCH",
      {
        memberId,
        role: "remove",
        expectedRevision: plan.revision,
        mutationId: randomUUID(),
      },
      owner,
    );
    plan = (await revoke.json()).plan;
    expect((await request(`plans/${plan.id}`, "GET", undefined, editor)).status).toBe(404);
    expect(
      (
        await request(
          `plans/${plan.id}`,
          "DELETE",
          { expectedRevision: plan.revision - 1, mutationId: randomUUID() },
          owner,
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await request(
          `plans/${plan.id}`,
          "DELETE",
          { expectedRevision: plan.revision, mutationId: randomUUID() },
          owner,
        )
      ).status,
    ).toBe(200);
    expect((await request(`plans/${plan.id}`, "GET", undefined, owner)).status).toBe(404);
  });
});
