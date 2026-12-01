# QA system for Live Incident Response

Tests the running product through real browsers (Playwright) and direct socket probes. No source-code analysis, no unit tests.

## Run it

```bash
docker compose watch            # in the repo root, leave it running
cd qa && npm install && npx playwright install chromium
npm run qa                      # whole suite, about 2 minutes, writes reports/<run>/
npm run qa -- L3-marker L2-video  # only scenarios whose id contains these words
npm run qa:matrix               # turn each injected bug on, run the suite, score the result
```

Exit code is 0 when the product is healthy and 1 when any scenario fails.
Each run writes `reports/<label>/report.md` (verdict, failed checks, numbered steps to reproduce)
and `results.json`. On failure it also saves a screenshot of every user and a Playwright trace per browser.

## How it decides what is correct

The tests never compare the screen to the code. They compare it to something independent:

| Truth used | Example |
|---|---|
| The simulator's own state (`/api/control/state`) | Every drone marker is within 40 m of the true position, and drawn at the pixel its coordinates map to |
| The server record and its hash chain | Messages are attributed to the sender, events are in order, nothing is written after the end |
| A reference stream played straight from the video server | After switching drone, the picture is the selected drone's stream |
| Frame progress measured in the browser | A video that has produced no new frame for 3.5 s must not say "live" |
| Another user's screen | Everyone sees the same marker, exactly once, at the same coordinates |
| Physics of the simulator | Tolerances come from drone speed (10 m/s), not guessed |

Freshness is checked as an invariant sampled over time ("never live while stale"), not at one instant.

## The bugs

`GET /api/bugs/catalog` lists the 15 switchable bugs. `POST /api/bugs {"active":["double-join"]}` turns them on.
The test suite never reads this list. Only `src/matrix.ts` knows the answer key, and only to score the result afterwards.

## Cost and flakiness

- No model calls at run time, so a full run costs nothing and gives the same answer each time.
- Scenarios run four at a time. Scenarios that inject simulator-wide faults run alone.
- Waits poll for a condition instead of sleeping.
- A failed scenario is retried once. If it then passes it is reported as "pass (flaky)", never hidden. A real defect fails both times.
