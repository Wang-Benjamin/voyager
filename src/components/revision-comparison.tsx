import type { Activity, DayReview, TripDay } from "@/lib/domain/schema";
import { moneyRange } from "@/lib/domain/itinerary";

function WalkingMetric({
  label,
  before,
  after,
  unit,
}: {
  label: string;
  before: number;
  after: number;
  unit: string;
}) {
  const delta = after - before;
  return (
    <p>
      <strong>{label}</strong> {before.toLocaleString("en-US")} {unit} →{" "}
      {after.toLocaleString("en-US")} {unit}{" "}
      <span>
        (
        {delta === 0
          ? "no change"
          : (delta < 0 ? "−" : "+") + Math.abs(delta).toLocaleString("en-US") + " " + unit}
        )
      </span>
    </p>
  );
}

export function RevisionComparison({
  before,
  after,
  review,
  currency,
}: {
  before: TripDay;
  after: TripDay;
  review?: DayReview;
  currency: string;
}) {
  const walk = review?.walking,
    budget = review?.budget;
  const pairs = new Map(review?.replacements?.map((p) => [p.to, p.from]));
  const priorId = (a: Activity) => pairs.get(a.id) ?? a.id;
  const commonBefore = before.activities.filter((a) =>
    after.activities.some((b) => priorId(b) === a.id),
  );
  const commonAfter = after.activities.filter((a) => commonBefore.some((b) => b.id === priorId(a)));
  const rows = after.activities.map((a) => {
    const old = before.activities.find((b) => b.id === priorId(a));
    const labels: string[] = [];
    if (!old) labels.push("Added");
    else {
      if (a.id !== old.id) labels.push("Replaced");
      if (commonBefore.indexOf(old) !== commonAfter.indexOf(a))
        labels.push(
          `Order changed · stop ${before.activities.indexOf(old) + 1} → ${after.activities.indexOf(a) + 1}`,
        );
      if (old.startTime !== a.startTime) labels.push("Time changed");
      if (old.duration !== a.duration) labels.push(`Duration ${old.duration} → ${a.duration} min`);
      if (old.id === a.id && !labels.length && JSON.stringify(old) !== JSON.stringify(a))
        labels.push("Activity details changed");
    }
    return { old, next: a as Activity | undefined, labels };
  });
  for (const old of before.activities.filter(
    (a) => !after.activities.some((b) => priorId(b) === a.id),
  ))
    rows.push({ old, next: undefined, labels: ["Removed"] });
  const price = (value: NonNullable<DayReview["budget"]>["before"]) =>
    value.unknown ? "Incomplete prices" : moneyRange(value.min, value.max, currency);
  return (
    <>
      {walk && (
        <div className="revision-metrics">
          <WalkingMetric
            label="Walking distance between stops"
            before={walk.beforeMeters}
            after={walk.afterMeters}
            unit="m"
          />
          <WalkingMetric
            label="Estimated walking time"
            before={walk.beforeMinutes}
            after={walk.afterMinutes}
            unit="min"
          />
        </div>
      )}
      {review?.firstStart && (
        <p className="revision-fact">
          <strong>First stop</strong> {before.activities[0]?.startTime} →{" "}
          {after.activities[0]?.startTime} · Requested start met
        </p>
      )}
      {budget && (
        <p className="revision-fact">
          <strong>Day estimate ({currency})</strong> {price(budget.before)} → {price(budget.after)}
          {Boolean(
            budget.before.unknown ||
            budget.after.unknown ||
            budget.before.max === null ||
            budget.after.max === null,
          ) && " · Some prices are unavailable, so we can’t confirm the total savings."}
        </p>
      )}
      {after.activities
        .filter((a) => review?.fixed?.includes(a.id))
        .map((a) => (
          <p key={a.id} className="revision-fact">
            ✓ Kept {a.name} at {a.startTime}
          </p>
        ))}
      {before.title !== after.title && (
        <p>
          Day title: {before.title} → {after.title}
        </p>
      )}
      {review?.verifiedGoals?.map((goal) => (
        <p className="revision-fact" key={goal}>
          ✓ {goal}
        </p>
      ))}
      <table className="revision-diff">
        <thead>
          <tr>
            <th scope="col">Current</th>
            <th scope="col">Proposed</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ old, next, labels }) => (
            <tr key={next?.id ?? old!.id} className={labels.length ? "" : "unchanged"}>
              {[old, next].map((a, i) => (
                <td key={i}>
                  {a ? (
                    <>
                      <time>{a.startTime}</time> {a.name}
                    </>
                  ) : (
                    "—"
                  )}
                  {i === 1 && labels.length > 0 && <small>{labels.join(" · ")}</small>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
