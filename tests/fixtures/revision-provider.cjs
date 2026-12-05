// Playwright's server process only. Exercise the real revision API with reproducible model replies.
const originalFetch = globalThis.fetch;
globalThis.fetch = async function (input, init) {
  const url = new URL(input.url ?? input.toString());
  if (url.hostname !== "openrouter.ai") return originalFetch(input, init);
  if (url.pathname.endsWith("/models"))
    return Response.json({
      data: [
        {
          id: "test/revision:free",
          pricing: { prompt: "0", completion: "0" },
          supported_parameters: ["structured_outputs", "response_format", "max_tokens"],
          top_provider: { max_completion_tokens: 8192 },
        },
      ],
    });
  const payload = JSON.parse(init?.body ?? (await input.clone().text()));
  const prompt = JSON.parse(payload.messages[1].content);
  if (["less", "even less"].includes(prompt.feedback))
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              kind: "clarification",
              message: "What would you like less of: walking, spending, or scheduled activities?",
              days: [],
              limitations: [],
            }),
          },
        },
      ],
    });
  const days = prompt.currentItinerary.days.map((day) => {
    const first = day.activities[0];
    const date = day.date;
    const delay = /Delay the first stop by (\d+) minutes/i.exec(prompt.feedback);
    const cheaper = day.activities.find((a) =>
      a.eligibleAlternatives?.some((p) => p.reason === "lower estimate"),
    );
    let stop = first,
      candidateId = "existing",
      offset = 0;
    if (prompt.feedback === "Reduce walking") offset = 0;
    else if (delay) offset = Number(delay[1]);
    else if (/coffee/i.test(prompt.feedback)) {
      candidateId = "coffeeBreak";
      offset = first.duration;
    } else if (cheaper) {
      stop = cheaper;
      candidateId = stop.eligibleAlternatives.find((p) => p.reason === "lower estimate").id;
    } else throw Error("Missing revision response fixture for " + prompt.feedback);
    const [hour, minute] = stop.startTime.split(":").map(Number);
    const startTime = new Date(Date.UTC(2000, 0, 1, hour, minute + offset))
      .toISOString()
      .slice(11, 16);
    return {
      date,
      title: "Day",
      conditions: { fixedStops: [], firstStart: null, walkingSubject: null, lessWalking: false },
      activities:
        candidateId === "coffeeBreak"
          ? []
          : [
              {
                target: candidateId === "coffeeBreak" ? null : stop.target,
                candidateId,
                startTime,
                duration: candidateId === "coffeeBreak" ? 20 : stop.duration,
                cost: null,
                costBasis: "person",
                description: "",
              },
            ],
    };
  });
  return Response.json({
    choices: [
      {
        message: {
          content: JSON.stringify({ days, kind: "proposal", message: null, limitations: [] }),
        },
      },
    ],
  });
};
