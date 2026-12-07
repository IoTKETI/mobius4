"use strict";
// No TS-0018 test purpose applies — implementation-specific operational behaviour.
//
// scripts/notification-targets.js (DEC-142, docs/superpowers/specs/2026-12-07-notification-
// target-health-design.md §③ in mobius4-dev-tool). This script is an operator tool, not part of
// the CSE itself, so it is exercised the same way an operator would run it: over the real HTTP
// API against a running test CSE, never by reaching into cse/noti-target-health.js's in-memory
// state (that module's own unit tests are test/noti-target-health.test.js).

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const config = require("config");
const { startServer, freePort } = require("./helpers/server");
const { create, createRoot, uniqueRn, retrieve, update, CSE_BASE, ADMIN } = require("./helpers/onem2m");
const { startSink } = require("./helpers/noti-sink");
const { run, main, discoverSubscriptionSids, classifyNu, splitCseBaseUrl, probeOrigin, deleteSubscriptions } = require("../scripts/notification-targets.js");
const net = require("node:net");

// A database of this file's own, not the shared mobius4_test. This script's discovery is
// deliberately CSEBase-wide (it has to see every <subscription>, not just one test's own
// subtree), and the shared test database accumulates <subscription>s left behind by other test
// files across a full `npm test` run (scripts/reset-test-db.js documents why: cleanup after a
// DELETE is best-effort and deliberately does not block on it). Those leftovers are invisible to
// every other test file here because they scope their own assertions to one root, but this file's
// assertions are exactly "every <subscription> under the CSEBase" -- so it needs a database
// nobody else writes to.
const TEST_DB = "mobius4_test_notification_targets";

async function withAdmin(fn) {
  const client = new Client({
    host: config.get("db.host"), port: config.get("db.port"),
    user: config.get("db.user"), password: config.get("db.pw"),
    database: "postgres",
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

before(async () => {
  await withAdmin(async (c) => {
    await c.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await c.query(`CREATE DATABASE ${TEST_DB}`);
  });
});

after(async () => {
  await withAdmin((c) => c.query(`DROP DATABASE IF EXISTS ${TEST_DB}`));
});

async function makeSub(baseUrl, parentSid, nu) {
  const rn = uniqueRn("s");
  const res = await create(baseUrl, parentSid, 23, { "m2m:sub": { rn, nu } });
  assert.equal(res.rsc, "2001", `failed to create <subscription>: ${res.raw.slice(0, 200)}`);
  return `${parentSid}/${rn}`;
}

// console.log is the script's only output channel -- captured here instead of asserting on it in
// the test runner's own tap output.
async function withCapturedLog(fn) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => { lines.push(args.join(" ")); };
  try {
    const code = await fn();
    return { code, output: lines.join("\n") };
  } finally {
    console.log = original;
  }
}

test("splitCseBaseUrl / classifyNu — small helpers used throughout the script", () => {
  assert.deepEqual(splitCseBaseUrl("http://localhost:7599/Mobius"), {
    hostRoot: "http://localhost:7599",
    resourcePath: "Mobius",
  });
  assert.throws(() => splitCseBaseUrl("http://localhost:7599"), /CSEBase's resource name/);

  assert.equal(classifyNu("http://example.invalid:8080/x").kind, "http");
  assert.equal(classifyNu("https://example.invalid/x").kind, "http");
  assert.equal(classifyNu("mqtt://example.invalid:1883/topic").kind, "not-probed");
  assert.equal(classifyNu("C0001").kind, "not-probed"); // AE-ID, not a URL at all
  assert.equal(classifyNu("Mobius/some/ae").kind, "not-probed"); // resource path, relative
});

test("report: reachable, unreachable, not-probed, and mixed targets", async () => {
  const srv = await startServer({ dbName: TEST_DB });
  const sink = await startSink(); // an open local receiver
  const deadPort1 = await freePort();
  const deadPort2 = await freePort();
  const deadUrl1 = `http://127.0.0.1:${deadPort1}/dead`;
  const deadUrl2 = `http://127.0.0.1:${deadPort2}/dead`;

  let root;
  try {
    root = await createRoot(srv.baseUrl, "nts-report");

    // (a) reachable
    const subA = await makeSub(srv.baseUrl, root.sid, [sink.url]);
    // (b) unreachable, single nu -- eligible for --delete
    const subB = await makeSub(srv.baseUrl, root.sid, [deadUrl1]);
    // (c) not probed at all (mqtt, not an http(s) URL)
    const subC = await makeSub(srv.baseUrl, root.sid, ["mqtt://127.0.0.1:1/x"]);
    // (d) two nu, one reachable -- must NOT be eligible for --delete even though the other
    // nu's origin is unreachable
    const subD = await makeSub(srv.baseUrl, root.sid, [sink.url, deadUrl2]);

    const cseBaseUrl = `${srv.baseUrl}/${CSE_BASE}`;
    const result = await run({ cse: cseBaseUrl, origin: ADMIN, timeout: 500 });

    assert.equal(result.truncated, false);
    assert.equal(result.subscriptionsChecked, 4);

    const sinkOrigin = new URL(sink.url).origin;
    const deadOrigin1 = new URL(deadUrl1).origin;
    const deadOrigin2 = new URL(deadUrl2).origin;

    const byOrigin = (o) => result.origins.find((e) => e.origin === o);

    const sinkEntry = byOrigin(sinkOrigin);
    assert.ok(sinkEntry, "sink origin must appear in the report");
    assert.equal(sinkEntry.reachable, true);
    assert.deepEqual(new Set(sinkEntry.subscriptions), new Set([subA, subD]));

    const dead1Entry = byOrigin(deadOrigin1);
    assert.ok(dead1Entry, "dead origin 1 must appear in the report");
    assert.equal(dead1Entry.reachable, false);
    assert.deepEqual(dead1Entry.subscriptions, [subB]);

    const dead2Entry = byOrigin(deadOrigin2);
    assert.ok(dead2Entry, "dead origin 2 must appear in the report");
    assert.equal(dead2Entry.reachable, false);
    assert.deepEqual(dead2Entry.subscriptions, [subD]);

    assert.equal(result.notProbed.length, 1);
    assert.equal(result.notProbed[0].sid, subC);
    assert.equal(result.notProbed[0].nu, "mqtt://127.0.0.1:1/x");

    assert.equal(result.unreachableOrigins.length, 2);
    assert.deepEqual(
      new Set(result.affectedSubscriptions.map((s) => s.sid)),
      new Set([subB, subD])
    );

    // Only subB: all of its nu were probed (one, http) and all unreachable. subD has a reachable
    // nu alongside the unreachable one, so it must be kept.
    assert.deepEqual(result.eligibleForDelete.map((s) => s.sid), [subB]);

    // --delete without --yes: dry run, nothing deleted.
    const dry = await withCapturedLog(() =>
      main(["--cse", cseBaseUrl, "--origin", ADMIN, "--timeout", "500", "--delete", "--json"])
    );
    assert.equal(dry.code, 1, "exit code must be 1 while unreachable targets exist");
    const dryParsed = JSON.parse(dry.output);
    assert.equal(dryParsed.delete.mode, "dry-run");
    assert.deepEqual(dryParsed.delete.wouldDelete, [subB]);

    const stillThere = await retrieve(srv.baseUrl, subB);
    assert.equal(stillThere.rsc, "2000", "dry run must not have deleted subB");

    // --delete --yes: deletes subB only.
    const applied = await withCapturedLog(() =>
      main(["--cse", cseBaseUrl, "--origin", ADMIN, "--timeout", "500", "--delete", "--yes", "--json"])
    );
    // subD's deadOrigin2 is still unreachable and subD was never eligible, so this must still
    // report 1 -- deleting does not make the remaining unreachable target disappear from the
    // verdict.
    assert.equal(applied.code, 1);
    const appliedParsed = JSON.parse(applied.output);
    assert.equal(appliedParsed.delete.mode, "applied");
    assert.equal(appliedParsed.delete.results.length, 1);
    assert.equal(appliedParsed.delete.results[0].sid, subB);
    assert.equal(appliedParsed.delete.results[0].ok, true);
    assert.equal(appliedParsed.delete.results[0].rsc, "2002");

    const gone = await retrieve(srv.baseUrl, subB);
    assert.notEqual(gone.rsc, "2000", "subB must be gone after --delete --yes");

    for (const sid of [subA, subC, subD]) {
      const stillPresent = await retrieve(srv.baseUrl, sid);
      assert.equal(stillPresent.rsc, "2000", `${sid} must survive -- it was never eligible for deletion`);
    }
  } finally {
    // This script's own discovery is deliberately CSEBase-wide (it has to see every
    // <subscription>, not just one test's own subtree), so -- unlike most test files here --
    // leftovers from this test would pollute the CSE-wide discovery the *next* test in this
    // file runs. Best-effort: a cleanup failure must not mask a real assertion failure above.
    if (root) { try { await root.remove(); } catch { /* best effort */ } }
    await sink.stop();
    await srv.stop();
  }
});

test("exit code 0 when every notification target is reachable", async () => {
  const srv = await startServer({ dbName: TEST_DB });
  const sink = await startSink();
  let root;
  try {
    root = await createRoot(srv.baseUrl, "nts-healthy");
    await makeSub(srv.baseUrl, root.sid, [sink.url]);

    const cseBaseUrl = `${srv.baseUrl}/${CSE_BASE}`;
    const { code, output } = await withCapturedLog(() =>
      main(["--cse", cseBaseUrl, "--origin", ADMIN, "--timeout", "500", "--json"])
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(output);
    assert.equal(parsed.summary.unreachableOrigins, 0);
  } finally {
    if (root) { try { await root.remove(); } catch { /* best effort */ } }
    await sink.stop();
    await srv.stop();
  }
});

test("exit code 2 on an unreachable CSE and on bad arguments", async () => {
  const unreachable = await freePort();
  const code1 = await main(["--cse", `http://127.0.0.1:${unreachable}/Mobius`, "--timeout", "300"]);
  assert.equal(code1, 2);

  const code2 = await main(["--not-a-real-flag"]);
  assert.equal(code2, 2);
});

test("discovery pagination: more subscriptions than one page still all come back", async () => {
  // A small pageSize forces discoverSubscriptionSids to walk more than one page -- this is
  // exactly the condition the plan calls out ("handle more than one page... or clearly report
  // truncation"). cse.discovery_limit is left at its default (200): the server's partial-content
  // detection only has room to fire when the request's own lim sits below that cap (see the
  // comment on DISCOVERY_PAGE_SIZE in the script), so shrinking discovery_limit instead of lim
  // would hit the opposite edge case. Nu values are deliberately not-probed (mqtt) -- this test
  // is about discovery paging, not reachability.
  const srv = await startServer({ dbName: TEST_DB });
  let root;
  try {
    root = await createRoot(srv.baseUrl, "nts-paging");
    const sids = [];
    for (let i = 0; i < 5; i++) {
      sids.push(await makeSub(srv.baseUrl, root.sid, [`mqtt://127.0.0.1:1/${i}`]));
    }

    const { sids: found, truncated } = await discoverSubscriptionSids(srv.baseUrl, CSE_BASE, ADMIN, { pageSize: 2 });
    assert.equal(truncated, false);
    assert.deepEqual(new Set(found), new Set(sids));
  } finally {
    if (root) { try { await root.remove(); } catch { /* best effort */ } }
    await srv.stop();
  }
});

test("probe: an IPv6 literal origin that is listening is reachable", async (t) => {
  // new URL("http://[::1]:N").hostname keeps the brackets ("[::1]"), and handing that to
  // net.createConnection fails name resolution with ENOTFOUND. Reported as "unreachable", that
  // made a live IPv6 target eligible for --delete --yes -- the one outcome this script must never
  // produce for a server that is actually listening.
  const server = net.createServer((sock) => sock.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "::1", resolve);
    });
  } catch (err) {
    t.skip(`IPv6 loopback not available here: ${err.code || err.message}`);
    return;
  }
  try {
    const { port } = server.address();
    assert.equal(await probeOrigin(`http://[::1]:${port}`, 1000), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("--delete: a subscription whose nu changed after probing is not deleted", async () => {
  // Eligibility is decided from a RETRIEVE taken before probing. If the subscription is updated
  // in between -- here its nu is repointed at a live receiver -- deleting it by SID alone would
  // remove a subscription whose current targets were never probed.
  const srv = await startServer({ dbName: TEST_DB });
  const sink = await startSink();
  const deadUrl = `http://127.0.0.1:${await freePort()}/dead`;
  let root;
  try {
    root = await createRoot(srv.baseUrl, "nts-stale");
    const sid = await makeSub(srv.baseUrl, root.sid, [deadUrl]);

    const result = await run({ cse: `${srv.baseUrl}/${CSE_BASE}`, origin: ADMIN, timeout: 500 });
    assert.deepEqual(result.eligibleForDelete.map((s) => s.sid), [sid]);

    const upd = await update(srv.baseUrl, sid, { "m2m:sub": { nu: [sink.url] } });
    assert.equal(upd.rsc, "2004", `update failed: ${upd.raw.slice(0, 200)}`);

    const outcome = await deleteSubscriptions(result.hostRoot, ADMIN, result.eligibleForDelete);
    assert.equal(outcome.length, 1);
    assert.equal(outcome[0].ok, false);
    assert.equal(outcome[0].skipped, true);

    const still = await retrieve(srv.baseUrl, sid);
    assert.equal(still.rsc, "2000", "the changed subscription must still exist");
  } finally {
    if (root) { try { await root.remove(); } catch { /* best effort */ } }
    await sink.stop();
    await srv.stop();
  }
});
