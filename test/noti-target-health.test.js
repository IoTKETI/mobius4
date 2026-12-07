"use strict";
// No TS-0018 test purpose applies -- implementation-specific operational behaviour.
//
// Unit tests for the pure state machine behind the notification target health feature
// (docs/superpowers/specs/2026-12-07-notification-target-health-design.md in mobius4-dev-tool,
// DEC-142). cse/noti.js is not involved here -- these tests only exercise create()'s
// should_send/record_success/record_connection_failure against an injected clock, so a
// suspend_initial_seconds of 30 costs nothing real to simulate.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { create, origin_of, DEFAULT_CONFIG } = require("../cse/noti-target-health");

// A controllable clock: tests advance it explicitly instead of sleeping.
function fakeClock(startMs = 1_000_000) {
  let t = startMs;
  const now = () => t;
  now.advance = (ms) => { t += ms; };
  return now;
}

const CFG = { suspend_after_failures: 3, suspend_initial_seconds: 30, suspend_max_seconds: 600, log_summary_interval_seconds: 300 };

test("origin_of collapses different paths on the same host:port to one key", () => {
  assert.equal(origin_of("http://x:8080/a"), origin_of("http://x:8080/b"));
  assert.equal(origin_of("http://x:8080/a"), "http://x:8080");
});

test("origin_of treats different ports as different origins", () => {
  assert.notEqual(origin_of("http://x:8080/a"), origin_of("http://x:8081/a"));
});

test("should_send is 'send' for a target that has never failed", () => {
  const h = create({ cfg: CFG, now: fakeClock() });
  assert.equal(h.should_send("http://dead:9/a"), "send");
});

test("failures below suspend_after_failures do not suspend", () => {
  const now = fakeClock();
  const h = create({ cfg: CFG, now });
  h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
  h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
  // 2 failures, threshold is 3 -- still sendable.
  assert.equal(h.should_send("http://dead:9/a"), "send");
});

test("the Kth consecutive connection failure suspends the origin", () => {
  const now = fakeClock();
  const h = create({ cfg: CFG, now });
  h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
  h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
  h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
  assert.equal(h.should_send("http://dead:9/a"), "skip", "3rd failure reaches suspend_after_failures=3");
});

test("while suspended and inside the interval, every call skips and counts", () => {
  const now = fakeClock();
  const h = create({ cfg: CFG, now });
  for (let i = 0; i < 3; i++) h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");

  now.advance(5_000); // well inside the 30s initial interval
  assert.equal(h.should_send("http://dead:9/a"), "skip");
  assert.equal(h.should_send("http://dead:9/a"), "skip");
  assert.equal(h.should_send("http://dead:9/a"), "skip");
});

test("after the interval elapses, exactly one call becomes a probe and concurrent others skip", () => {
  const now = fakeClock();
  const h = create({ cfg: CFG, now });
  for (let i = 0; i < 3; i++) h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");

  now.advance(30_000); // the initial interval has fully elapsed
  assert.equal(h.should_send("http://dead:9/a"), "probe", "the first call after the interval tests the target");
  // The probe's own axios attempt has not resolved yet -- further notifications must still skip.
  assert.equal(h.should_send("http://dead:9/a"), "skip", "a second notification during the in-flight probe must skip");
  assert.equal(h.should_send("http://dead:9/a"), "skip");
});

test("a successful probe clears all state -- should_send goes back to 'send'", () => {
  const now = fakeClock();
  const h = create({ cfg: CFG, now });
  for (let i = 0; i < 3; i++) h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
  now.advance(30_000);
  assert.equal(h.should_send("http://dead:9/a"), "probe");

  const recovery = h.record_success("http://dead:9/a");
  assert.deepEqual(recovery, { failures: 3, skipped: 0 });
  assert.equal(h.should_send("http://dead:9/a"), "send", "the origin must be fully normal again");
});

test("record_success on a 4xx/5xx response (reached the target) also clears suspension", () => {
  // Spec ②: "성공(응답을 받음 -- 4xx/5xx 포함)하면 상태를 지우고 정상화". The caller (http_noti)
  // is expected to call record_success whenever any response came back, not only on a 2xx.
  const now = fakeClock();
  const h = create({ cfg: CFG, now });
  for (let i = 0; i < 3; i++) h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
  now.advance(30_000);
  h.should_send("http://dead:9/a"); // consume the probe slot

  const recovery = h.record_success("http://dead:9/a");
  assert.ok(recovery, "a rejected-but-reachable response is still a recovery");
  assert.equal(h.should_send("http://dead:9/a"), "send");
});

test("a failed probe doubles the backoff interval and re-suspends", () => {
  const now = fakeClock();
  const h = create({ cfg: CFG, now });
  for (let i = 0; i < 3; i++) h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
  now.advance(30_000);
  assert.equal(h.should_send("http://dead:9/a"), "probe");

  h.record_connection_failure("http://dead:9/a", "ECONNREFUSED"); // the probe itself failed

  now.advance(30_000); // the *old* interval has passed again, but it should now be 60s
  assert.equal(h.should_send("http://dead:9/a"), "skip", "the interval must have doubled to 60s");

  now.advance(30_000); // now 60s total since the probe failure
  assert.equal(h.should_send("http://dead:9/a"), "probe", "a full 60s must now allow the next probe");
});

test("the backoff interval is capped at suspend_max_seconds", () => {
  const cfg = { ...CFG, suspend_initial_seconds: 100, suspend_max_seconds: 150 };
  const now = fakeClock();
  const h = create({ cfg, now });
  for (let i = 0; i < 3; i++) h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");

  now.advance(100_000);
  h.should_send("http://dead:9/a"); // probe
  h.record_connection_failure("http://dead:9/a", "ECONNREFUSED"); // probe fails -> would double to 200s, capped to 150s

  now.advance(150_000); // exactly the cap, not 200s
  assert.equal(h.should_send("http://dead:9/a"), "probe", "150s (the cap), not 200s, must be enough");
});

test("suspend_after_failures=0 disables suspension -- should_send is always 'send'", () => {
  const cfg = { ...CFG, suspend_after_failures: 0 };
  const now = fakeClock();
  const h = create({ cfg, now });
  for (let i = 0; i < 50; i++) {
    h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
    assert.equal(h.should_send("http://dead:9/a"), "send");
  }
});

test("two different paths on the same origin share one suspension", () => {
  const now = fakeClock();
  const h = create({ cfg: CFG, now });
  h.record_connection_failure("http://dead:9/path-one", "ECONNREFUSED");
  h.record_connection_failure("http://dead:9/path-two", "ECONNREFUSED");
  h.record_connection_failure("http://dead:9/path-three", "ECONNREFUSED");
  assert.equal(h.should_send("http://dead:9/yet-another-path"), "skip",
    "the 3rd failure reached threshold regardless of which path it came in on");
});

test("a different origin is tracked independently", () => {
  const now = fakeClock();
  const h = create({ cfg: CFG, now });
  for (let i = 0; i < 3; i++) h.record_connection_failure("http://dead-a:9/x", "ECONNREFUSED");
  assert.equal(h.should_send("http://dead-a:9/x"), "skip");
  assert.equal(h.should_send("http://dead-b:9/x"), "send", "an unrelated origin must be unaffected");
});

test("record_success on an origin with no history is a no-op and reports nothing", () => {
  const h = create({ cfg: CFG, now: fakeClock() });
  assert.equal(h.record_success("http://never-failed:9/x"), null);
});

test("record_connection_failure reports is_first_of_streak only on the 1st failure", () => {
  const now = fakeClock();
  const h = create({ cfg: CFG, now });
  const first = h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
  assert.equal(first.is_first_of_streak, true);
  const second = h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
  assert.equal(second.is_first_of_streak, false);
});

test("summary_due becomes true only after log_summary_interval_seconds has passed", () => {
  const cfg = { ...CFG, log_summary_interval_seconds: 300 };
  const now = fakeClock();
  const h = create({ cfg, now });
  h.record_connection_failure("http://dead:9/a", "ECONNREFUSED"); // 1st -- never a summary

  now.advance(100_000); // 100s < 300s
  let r = h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
  assert.equal(r.summary_due, false);

  now.advance(250_000); // cumulative 350s since the streak started -- past the 300s mark
  r = h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
  assert.equal(r.summary_due, true);

  // Immediately after a summary fires, the next failure must not fire another one right away.
  r = h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
  assert.equal(r.summary_due, false);
});

test("record_connection_failure accumulates the recovery figures (failures, skipped)", () => {
  const now = fakeClock();
  const h = create({ cfg: CFG, now });
  for (let i = 0; i < 3; i++) h.record_connection_failure("http://dead:9/a", "ECONNREFUSED");
  now.advance(5_000);
  h.should_send("http://dead:9/a"); // skip #1
  h.should_send("http://dead:9/a"); // skip #2

  now.advance(30_000);
  h.should_send("http://dead:9/a"); // probe
  const recovery = h.record_success("http://dead:9/a");
  assert.deepEqual(recovery, { failures: 3, skipped: 2 });
});

test("DEFAULT_CONFIG matches the documented defaults", () => {
  assert.deepEqual(DEFAULT_CONFIG, {
    suspend_after_failures: 3,
    suspend_initial_seconds: 30,
    suspend_max_seconds: 600,
    log_summary_interval_seconds: 300,
  });
});
