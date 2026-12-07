"use strict";
// No TS-0018 test purpose applies -- implementation-specific operational behaviour.
//
// Integration coverage for cse/noti.js's http_noti wiring to cse/noti-target-health.js (DEC-142,
// docs/superpowers/specs/2026-12-07-notification-target-health-design.md in mobius4-dev-tool).
// test/noti-target-health.test.js already exercises the state machine itself against an injected
// clock (suspend/probe/backoff/recovery) -- these tests check the thing a clock cannot: that a
// real failed axios request against a real closed port produces the compact log this feature
// exists for, instead of the axios error dump, and that it actually stops being retried.
//
// Assertions below avoid depending on raw-JSON vs pino-pretty log formatting (this machine's
// config/local.json sets logging.console.pretty, which startServer's overrides do not touch --
// see test/helpers/server.js) by matching on log *values* (an error code, a structured ID, a
// count of message occurrences) rather than on JSON key syntax.

const http = require("node:http");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, freePort } = require("./helpers/server");
const { create, createRoot, uniqueRn } = require("./helpers/onem2m");

// Markers that only appear when an AxiosError's own enumerable properties (its entire request
// config, and the underlying http.ClientRequest) are handed to the logger whole, as opposed to
// just its code and message. Confirmed empirically (node -e against a real ECONNREFUSED) before
// writing this test: an unfixed http_noti's `logger.warn({ ..., err }, ...)` produces a single
// line containing every one of these, in both raw-JSON and pino-pretty rendering.
const AXIOS_DUMP_MARKERS = ["transformRequest", "maxContentLength", "isAxiosError", "_currentRequest"];

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

async function cntWithSubTo(srv, root, nu, extra = {}) {
  const cnt = uniqueRn("c");
  await create(srv.baseUrl, root.sid, 3, { "m2m:cnt": { rn: cnt } });
  const sub = uniqueRn("s");
  const res = await create(srv.baseUrl, `${root.sid}/${cnt}`, 23, {
    "m2m:sub": { rn: sub, nu: [nu], enc: { net: [3] }, nct: 1, ...extra },
  });
  assert.equal(res.rsc, "2001", `failed to create the <subscription>: ${res.raw.slice(0, 200)}`);
  return { cntSid: `${root.sid}/${cnt}`, subSid: `${root.sid}/${cnt}/${sub}` };
}

// Fires `n` CIN creates against cntSid, one after another. Each one triggers a fire-and-forget
// http_noti call that this test does not await directly (send_a_noti does not await it either --
// see cse/noti.js), so callers still need to give the resulting axios attempts time to resolve
// before reading diagnostics().
async function fireNotifications(srv, cntSid, n) {
  for (let i = 0; i < n; i++) {
    const res = await create(srv.baseUrl, cntSid, 4, { "m2m:cin": { con: { seq: i } } });
    assert.equal(res.rsc, "2001", `create #${i} must succeed regardless of the dead notification target`);
  }
}

test("connection failures: no axios error object in the log, and attempts stop after suspend_after_failures", async () => {
  const deadPort = await freePort(); // reserved and released -- nothing listens here
  const deadUrl = `http://127.0.0.1:${deadPort}/sink`;

  // Generous relative to how fast this test actually runs (5 sequential creates complete in well
  // under a second): the point is that suspend_initial_seconds must not have elapsed by the time
  // this test reads diagnostics(), not to pin an exact duration.
  const srv = await startServer({
    logLevel: "debug",
    cse: { notification_target_health: {
      suspend_after_failures: 2, suspend_initial_seconds: 8, suspend_max_seconds: 20, log_summary_interval_seconds: 8,
    } },
  });
  try {
    const root = await createRoot(srv.baseUrl, "nth-conn");
    const { cntSid, subSid } = await cntWithSubTo(srv, root, deadUrl);

    // 5 events against a target that should only ever get 2 real attempts before it is suspended.
    await fireNotifications(srv, cntSid, 5);

    // Let the in-flight axios attempts (ECONNREFUSED resolves near-instantly -- there is no TCP
    // handshake to wait out) settle before counting them.
    await new Promise((r) => setTimeout(r, 1000));

    const diag = srv.diagnostics();

    for (const marker of AXIOS_DUMP_MARKERS) {
      assert.ok(!diag.includes(marker),
        `the log must never carry the axios error object (found "${marker}"): ${diag.slice(-2000)}`);
    }

    // The code and the failing subscription's sur must still be findable -- de-duplication must
    // not also remove the information a human needs to tell targets apart.
    assert.ok(diag.includes("ECONNREFUSED"), `connection failure code must be logged: ${diag.slice(-1000)}`);
    assert.ok(diag.includes(subSid), `the failing subscription's sur must be logged: ${diag.slice(-1000)}`);

    // Count real attempts by the debug line http_noti logs right before each axios.request --
    // which should_send() must not emit at all once the origin is suspended. Only one
    // <subscription> exists in this test (pointed at deadUrl), so every occurrence of this
    // message is an attempt against it.
    const attempts = countOccurrences(diag, "notification primitive sent");
    assert.equal(attempts, 2,
      `expected exactly suspend_after_failures=2 real attempts, got ${attempts}:\n${diag.slice(-2000)}`);

    const failureLogLines = countOccurrences(diag, "http notification delivery failed");
    assert.equal(failureLogLines, 2, "both failures (1st WARN, 2nd DEBUG) must still each log one line");
  } finally {
    await srv.stop();
  }
});

test("the first connection failure of a streak is WARN; later ones in the same streak are not", async () => {
  // Same scenario as above, but run at "warn" level instead of "debug" -- at that threshold,
  // pino drops every DEBUG record before it ever reaches diagnostics(). If the
  // implementation correctly demotes the 2nd failure to DEBUG (spec ①: "처음 한 번만 WARN"),
  // exactly one "http notification delivery failed" line survives; if it did not, there would be
  // two.
  const deadPort = await freePort();
  const deadUrl = `http://127.0.0.1:${deadPort}/sink`;

  const srv = await startServer({
    logLevel: "warn",
    cse: { notification_target_health: {
      suspend_after_failures: 2, suspend_initial_seconds: 8, suspend_max_seconds: 20, log_summary_interval_seconds: 8,
    } },
  });
  try {
    const root = await createRoot(srv.baseUrl, "nth-warnonly");
    const { cntSid } = await cntWithSubTo(srv, root, deadUrl);

    await fireNotifications(srv, cntSid, 3);
    await new Promise((r) => setTimeout(r, 1000));

    const diag = srv.diagnostics();
    const failureLogLines = countOccurrences(diag, "http notification delivery failed");
    assert.equal(failureLogLines, 1,
      `only the 1st failure of the streak should be WARN-visible, got ${failureLogLines}:\n${diag.slice(-2000)}`);
  } finally {
    await srv.stop();
  }
});

test("a receiver that answers 500 is never suspended -- every notification still arrives", async () => {
  let received = 0;
  const rejectingReceiver = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      received += 1;
      res.writeHead(500, { "X-M2M-RSC": "5000", "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => rejectingReceiver.listen(0, "127.0.0.1", resolve));
  const { port } = rejectingReceiver.address();
  const rejectingUrl = `http://127.0.0.1:${port}/reject`;

  // The same low threshold as the connection-failure test above -- if 4xx/5xx were (incorrectly)
  // counted toward suspension, 5 events against suspend_after_failures=2 would suspend this
  // target after the 2nd and the receiver would see only 2 requests, not 5.
  const srv = await startServer({
    logLevel: "warn",
    cse: { notification_target_health: {
      suspend_after_failures: 2, suspend_initial_seconds: 8, suspend_max_seconds: 20, log_summary_interval_seconds: 8,
    } },
  });
  try {
    const root = await createRoot(srv.baseUrl, "nth-reject");
    const { cntSid } = await cntWithSubTo(srv, root, rejectingUrl);

    await fireNotifications(srv, cntSid, 5);
    await new Promise((r) => setTimeout(r, 1000)); // let the async http_noti calls land

    assert.equal(received, 5, "a target that always answers (even 500) must never be skipped as suspended");

    const diag = srv.diagnostics();
    assert.ok(diag.includes("http notification rejected by target"));
    assert.ok(!diag.includes("http notification target still failing"),
      "a rejection streak must never produce the connection-failure summary line");
  } finally {
    await rejectingReceiver.close();
    await srv.stop();
  }
});
