"use strict";
// Per-origin health tracking for HTTP notification targets.
//
// cse/noti.js's http_noti used to send and forget: it did not remember a target. When a
// subscription's nu names a server that is actually down, every event that would have notified
// it keeps dialing the same dead address, and every attempt logs the full axios error object --
// hundreds of lines, since an AxiosError's own enumerable properties include its entire request
// config (headers, adapter list, transform functions) and the underlying http.ClientRequest.
// Measured 2026-12-07: 6 <subscription>s pointed at a closed localhost port and the console was
// unreadable within a few notification cycles.
//
// This module is the state machine behind the fix. It does not touch the network itself -- it
// only answers "should this attempt be sent at all" and records what a caller's own axios
// attempt found, so cse/noti.js stays in charge of the actual request and of what it logs.
//
// "Origin" here is scheme + host + port (URL.origin), not the full notification URI, because a
// server that is down is down for every path on it -- TS-0004 does not scope notificationURI
// reachability below that, and two <subscription>s pointed at different paths on the same dead
// host should share one suspension, not fail independently forever.
//
// Everything lives in memory only (spec DEC-142): a restart forgets every origin's history and
// starts counting from zero, which is acceptable because the only consequence of forgetting is a
// few more real attempts before the next suspension kicks in.

const metrics = require('../metrics');

// Spec `설정 키` (docs/superpowers/specs/2026-12-07-notification-target-health-design.md, in the
// mobius4-dev-tool repo). Used whenever a deployment's config does not set
// cse.notification_target_health at all -- node-config's merge already guarantees that from
// config/default.json, but a test harness or a future refactor that drops the key from
// default.json must not leave this module without a configuration to run on.
const DEFAULT_CONFIG = Object.freeze({
    suspend_after_failures: 3,
    suspend_initial_seconds: 30,
    suspend_max_seconds: 600,
    log_summary_interval_seconds: 300,
});

// scheme + host + port. new URL(url).origin already normalizes this (default ports collapse,
// case and trailing detail are stripped), which is exactly the key two different nu paths on the
// same server need to land on to share one suspension state.
function origin_of(url) {
    return new URL(url).origin;
}

// A fresh per-origin record. Created lazily on the first connection failure -- a target that has
// never failed should cost this module nothing, since most notification targets never will.
function new_state() {
    return {
        failures: 0,           // consecutive connection failures in the current streak
        suspended: false,
        suspend_until: 0,       // epoch ms; meaningful only while suspended
        interval_s: 0,          // current backoff interval; doubles on every failed probe
        probing: false,         // a probe attempt is in flight for this origin right now
        skipped: 0,             // notifications skipped since the streak began
        first_failure_at: 0,    // epoch ms of the streak's first failure
        last_summary_at: 0,     // epoch ms a summary WARN was last due
        last_code: null,
    };
}

/**
 * Builds an independent tracker.
 *
 * `cfg` and `now` are both injectable so unit tests never have to sleep for real
 * suspend_initial_seconds/suspend_max_seconds -- they hand in a fake clock instead. Production
 * wiring (get_default below) supplies the real config and Date.now.
 *
 * @param {object} [opts]
 * @param {object} [opts.cfg] suspend_after_failures / suspend_initial_seconds /
 *   suspend_max_seconds / log_summary_interval_seconds (all already validated by config/validate.js
 *   on the production path)
 * @param {function} [opts.now] returns the current time in epoch ms
 */
function create({ cfg = DEFAULT_CONFIG, now = Date.now } = {}) {
    // origin -> state. Never pruned: the number of distinct notification target origins a
    // deployment has is bounded by how many <subscription>s it manages, which is already bounded
    // by the database, so this cannot grow without a corresponding bound elsewhere.
    const states = new Map();

    /**
     * Decides what a notification attempt to this URL should do right now.
     *
     * - 'send'  -- no reason to hold this one back, send it normally.
     * - 'probe' -- the origin is suspended but its backoff interval has just elapsed; this is
     *              the one attempt allowed through to test whether the target is back. The
     *              caller's actual result (record_success / record_connection_failure) decides
     *              what happens next.
     * - 'skip'  -- the origin is suspended and either still inside its interval, or another
     *              probe for it is already in flight. The caller must not send anything; this
     *              function has already counted the skip.
     */
    function should_send(url) {
        const state = states.get(origin_of(url));
        if (!state || !state.suspended) return 'send';

        const t = now();
        if (t < state.suspend_until || state.probing) {
            state.skipped += 1;
            metrics.notificationsSkippedTotal.inc();
            return 'skip';
        }

        // The interval has elapsed and no probe is in flight -- this call becomes the probe.
        // Setting the flag here, before returning, is what makes a second notification arriving
        // a moment later (before this probe's axios call resolves) see probing === true and skip
        // instead of firing a second concurrent probe.
        state.probing = true;
        return 'probe';
    }

    /**
     * Records that an attempt to this URL got a response -- including a 4xx/5xx one. Per spec
     * ②, any response at all means the target is reachable, which is a different question from
     * whether the request it received was acceptable. Clears all failure/suspension state for
     * the origin.
     *
     * Returns null when there was nothing to recover from (the origin was never in trouble), or
     * `{ failures, skipped }` when it was, so the caller can log one recovery line.
     */
    function record_success(url) {
        const origin = origin_of(url);
        const state = states.get(origin);
        if (!state) return null;

        const had_trouble = state.failures > 0;
        if (state.suspended) metrics.notificationTargetsSuspended.dec();
        states.delete(origin);

        return had_trouble ? { failures: state.failures, skipped: state.skipped } : null;
    }

    /**
     * Records a connection failure -- an attempt that ended with no response object at all
     * (ECONNREFUSED, ENOTFOUND, EHOSTUNREACH, ECONNRESET, a timeout, ...). This is the only kind
     * of failure that counts toward suspension (spec ②); a target that answered with 4xx/5xx is
     * alive and must not reach this function.
     *
     * Returns everything the caller needs to decide what to log, so this module stays the only
     * place that interprets the state machine:
     *   - is_first_of_streak : true only for the first failure since the origin was last healthy
     *                          -- the caller's cue to WARN instead of DEBUG.
     *   - summary_due        : log_summary_interval_seconds have passed since the last summary
     *                          (or since the streak started, if there has been none yet) --
     *                          the caller's cue to also emit one roll-up WARN.
     *   - failures, skipped, first_failure_at, code : the figures that summary/recovery lines
     *                          report.
     */
    function record_connection_failure(url, code) {
        const origin = origin_of(url);
        let state = states.get(origin);
        if (!state) {
            state = new_state();
            states.set(origin, state);
        }

        // A failure on what should_send marked as a probe resolves the probe either way --
        // whether it goes on to re-suspend (below) or not, nothing else may treat this origin as
        // "a probe is still in flight" afterward.
        const was_probing = state.probing;
        state.probing = false;

        state.failures += 1;
        state.last_code = code;
        metrics.notificationsFailedTotal.inc({ reason: 'connection' });

        const t = now();
        const is_first_of_streak = state.failures === 1;
        let summary_due = false;
        if (is_first_of_streak) {
            state.first_failure_at = t;
            state.last_summary_at = t;
        } else if (t - state.last_summary_at >= cfg.log_summary_interval_seconds * 1000) {
            summary_due = true;
            state.last_summary_at = t;
        }

        // suspend_after_failures === 0 disables suspension entirely (spec ②) -- the state above
        // is still tracked purely for the logging rules in ①, which apply regardless.
        if (cfg.suspend_after_failures > 0) {
            if (was_probing) {
                // The probe itself failed: the target is still down, so double the interval
                // (capped) and go back to being suspended under it. Already counted as
                // suspended in the gauge from the original suspension -- a probe failing does
                // not change the count of currently-suspended origins.
                state.interval_s = Math.min(cfg.suspend_max_seconds, state.interval_s * 2);
                state.suspend_until = t + state.interval_s * 1000;
            } else if (!state.suspended && state.failures >= cfg.suspend_after_failures) {
                state.interval_s = cfg.suspend_initial_seconds;
                state.suspend_until = t + state.interval_s * 1000;
                state.suspended = true;
                metrics.notificationTargetsSuspended.inc();
            }
        }

        return {
            is_first_of_streak,
            summary_due,
            failures: state.failures,
            skipped: state.skipped,
            first_failure_at: state.first_failure_at,
            code,
        };
    }

    return { should_send, record_success, record_connection_failure };
}

// The config this module runs on in production: config/default.json always ships the full
// cse.notification_target_health block (node-config deep-merges a deployment's local.json over
// it), so config.has() below is expected to be true on every real deployment. The fallback to
// DEFAULT_CONFIG exists for the scenario the spec names explicitly -- an existing local.json that
// predates this feature and therefore does not mention the key at all -- and as a safety net
// should default.json ever stop carrying it.
function config_from_app_config() {
    const config = require('config');
    if (!config.has('cse.notification_target_health')) return DEFAULT_CONFIG;
    return config.get('cse.notification_target_health');
}

// The singleton cse/noti.js uses. Built lazily (not at require time) so that requiring this
// module in a unit test never touches the `config` package at all -- create({ cfg, now }) above
// is the entire surface those tests need.
let default_instance = null;
function get_default() {
    if (!default_instance) default_instance = create({ cfg: config_from_app_config() });
    return default_instance;
}

module.exports = { create, get_default, origin_of, DEFAULT_CONFIG };
