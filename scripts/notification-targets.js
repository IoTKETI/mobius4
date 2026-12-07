#!/usr/bin/env node
"use strict";
// Operator tool: find <subscription>s whose notification target (nu) is unreachable, and
// optionally clean up the ones that are unreachable on every nu they carry.
//
// This runs *outside* the CSE, over the standard oneM2M HTTP API, as an admin originator -- it
// is a client of mobius4, not a part of it. It never fabricates a notification: the only network
// activity against a target is a single TCP connect per origin (scheme+host+port), to answer
// "does anything listen here" without pretending to be a real delivery attempt.
//
// Why this exists: cse/noti-target-health.js (DEC-142) suspends a dead target's *future*
// notification attempts, but it has no way to reach back into an operator's existing
// <subscription> tree and clean up the ones pointed at a target that is never coming back. That
// judgement call -- "this subscription is now pointless, delete it" -- needs a human (or at
// least --yes) in the loop, which is what this script is for.
//
// Usage:
//   node scripts/notification-targets.js [options]
//   npm run notification-targets -- [options]
//
// Options:
//   --cse <url>      Base URL of the CSEBase resource, e.g. http://localhost:7599/Mobius.
//                     Default: derived from this process's own config (http.port, cse.csebase_rn).
//   --origin <id>    Originator to send every request as. Default: config cse.admin.
//   --timeout <ms>   TCP connect timeout per origin probe. Default: 3000.
//   --delete         Delete subscriptions whose nu were ALL probed and ALL came back
//                     unreachable. Without --yes this is a dry run: prints what would be
//                     deleted, deletes nothing.
//   --yes            Actually perform the deletion --delete asked for.
//   --json           Machine-readable output instead of the human-readable report.
//
// Exit codes:
//   0  no unreachable notification targets found
//   1  unreachable notification targets found (whether or not --delete removed them)
//   2  execution error (cannot reach the CSE, bad arguments, a delete request failed, ...)

const net = require("node:net");
const config = require("config");
const { origin_of } = require("../cse/noti-target-health");

const SUBSCRIPTION_TY = "23";
const RSC_DELETED = "2002";

// A deployment-bound sanity cap, not a real limit: a healthy CSE paginates with cse.discovery_limit
// and clears cnst once everything has been returned, so this should never be approached in
// practice. It exists so a server that -- through a bug -- never stops saying "partial" turns
// into a reported truncation instead of an infinite loop.
const MAX_DISCOVERY_PAGES = 1000;

function usage() {
  return [
    "Usage: node scripts/notification-targets.js [options]",
    "",
    "  --cse <url>      CSEBase base URL (default: derived from config http.port + cse.csebase_rn)",
    "  --origin <id>    Originator (default: config cse.admin)",
    "  --timeout <ms>   TCP connect timeout per origin (default: 3000)",
    "  --delete         Delete subscriptions whose nu are all probed and all unreachable",
    "                   (dry run unless --yes is also given)",
    "  --yes            Actually perform the --delete",
    "  --json           Machine-readable output",
    "",
    "Exit codes: 0 nothing unreachable, 1 unreachable targets found, 2 execution error.",
  ].join("\n");
}

function parseArgs(argv) {
  const opts = { cse: null, origin: null, timeout: 3000, delete: false, yes: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") { opts.help = true; continue; }
    if (arg === "--delete") { opts.delete = true; continue; }
    if (arg === "--yes") { opts.yes = true; continue; }
    if (arg === "--json") { opts.json = true; continue; }

    const takeValue = (name) => {
      if (arg.includes("=")) return arg.slice(arg.indexOf("=") + 1);
      const v = argv[++i];
      if (v === undefined) throw new Error(`${name} needs a value`);
      return v;
    };

    if (arg === "--cse" || arg.startsWith("--cse=")) { opts.cse = takeValue("--cse"); continue; }
    if (arg === "--origin" || arg.startsWith("--origin=")) { opts.origin = takeValue("--origin"); continue; }
    if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const raw = takeValue("--timeout");
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`--timeout must be a positive number of milliseconds, got '${raw}'`);
      }
      opts.timeout = n;
      continue;
    }

    // Refuse rather than ignore -- a typo must not silently fall back to a default the caller
    // did not ask for.
    throw new Error(`unrecognised argument '${arg}'. Run with --help for usage.`);
  }
  return opts;
}

function defaultCseBaseUrl() {
  return `http://localhost:${config.get("http.port")}/${config.get("cse.csebase_rn")}`;
}

// Splits a CSEBase URL into the host root (scheme+host+port) and the CSEBase's own resource
// name. Needed because discovery returns structuredIDs that already start with that same
// resource name (e.g. "Mobius/room/sub7") -- the right way to address one of them is
// hostRoot + "/" + sid, not cseBaseUrl + "/" + sid, which would repeat the CSEBase segment.
function splitCseBaseUrl(url) {
  const u = new URL(url);
  const hostRoot = `${u.protocol}//${u.host}`;
  const resourcePath = u.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!resourcePath) {
    throw new Error(
      `--cse must include the CSEBase's resource name, e.g. http://host:port/Mobius -- got '${url}'`
    );
  }
  return { hostRoot, resourcePath };
}

let rqiSeq = 0;
function nextRqi() { return `nts-${process.pid.toString(36)}-${++rqiSeq}`; }

// A minimal oneM2M HTTP request -- enough for RETRIEVE/DELETE/discovery, nothing this script
// does not need. test/helpers/onem2m.js is the test-suite's version of the same idea; this one
// is kept separate because it has to run against an arbitrary already-running deployment (a real
// --cse URL), not a child process this file controls.
async function onem2mRequest(hostRoot, { method, to, originator, query }) {
  const qs = query ? `?${new URLSearchParams(query)}` : "";
  const url = `${hostRoot}/${String(to).replace(/^\/+/, "")}${qs}`;
  const headers = {
    "X-M2M-Origin": originator,
    "X-M2M-RI": nextRqi(),
    "X-M2M-RVI": config.get("cse.versions")[0],
    Accept: "application/json",
  };
  let res;
  try {
    res = await fetch(url, { method, headers });
  } catch (err) {
    throw new Error(`request to ${url} failed: ${err.message}`);
  }
  const raw = await res.text();
  let body = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
  // cnst/cnot (Content Status / Content Offset, TS-0001:8.1.3) ride as headers, matching
  // bindings/http.js's X-M2M-CTS/X-M2M-CTO.
  return {
    status: res.status,
    rsc: res.headers.get("x-m2m-rsc"),
    cnst: res.headers.get("x-m2m-cts"),
    cnot: res.headers.get("x-m2m-cto"),
    body,
    raw,
  };
}

function urils(res) {
  const u = res.body && res.body["m2m:uril"];
  if (Array.isArray(u)) return u;
  if (typeof u === "string") return [u];
  return [];
}

// cse/hostingCSE.js's discovery_core only has room to notice "there is more" when the request's
// own lim is strictly below the server's cse.discovery_limit (its per-type DB fetch cap is
// min(skip+lim+1, discovery_limit) -- fetching the "+1" that partial detection depends on needs
// skip+lim+1 to still fit under that cap). Leaving lim unset makes the server default it to
// discovery_limit itself, which leaves no room for that "+1" and a result over the cap comes
// back silently un-flagged as partial instead of truncated. So this script always sends an
// explicit lim comfortably below the default discovery_limit (200) -- a deployment would have to
// configure discovery_limit below this page size for that gap to reopen, which is far below its
// documented default and not a configuration this script can discover from the outside.
const DISCOVERY_PAGE_SIZE = 100;

// Walks every page of fu=1&ty=23 discovery under the CSEBase. A page is "partial" exactly when
// the response carries cnst=1 (cse/hostingCSE.js fu1_discovery); cnot then names the ofst to
// resume at. Stops and reports truncation rather than looping forever if that never clears.
async function discoverSubscriptionSids(hostRoot, resourcePath, originator, { pageSize = DISCOVERY_PAGE_SIZE } = {}) {
  const sids = [];
  let ofst;
  for (let page = 0; page < MAX_DISCOVERY_PAGES; page++) {
    const query = { fu: "1", ty: SUBSCRIPTION_TY, lim: String(pageSize) };
    if (ofst !== undefined) query.ofst = String(ofst);
    const res = await onem2mRequest(hostRoot, { method: "GET", to: resourcePath, originator, query });
    if (res.rsc !== "2000") {
      throw new Error(`discovery of <subscription>s failed: rsc=${res.rsc} status=${res.status} body=${res.raw.slice(0, 300)}`);
    }
    sids.push(...urils(res));
    if (res.cnst !== "1") return { sids, truncated: false };
    ofst = res.cnot;
  }
  return { sids, truncated: true };
}

async function retrieveSub(hostRoot, sid, originator) {
  const res = await onem2mRequest(hostRoot, { method: "GET", to: sid, originator });
  if (res.rsc !== "2000") {
    throw new Error(`RETRIEVE of ${sid} failed: rsc=${res.rsc} status=${res.status}`);
  }
  const sub = (res.body && res.body["m2m:sub"]) || {};
  return { nu: Array.isArray(sub.nu) ? sub.nu : [], ri: sub.ri, lt: sub.lt };
}

async function retrieveNu(hostRoot, sid, originator) {
  return (await retrieveSub(hostRoot, sid, originator)).nu;
}

// What a subscription looked like when its targets were probed. Deletion is only allowed while
// the live resource still matches it: same resource (ri), not modified since (lt), same nu set.
function sameSnapshot(a, b) {
  const set = (nu) => JSON.stringify([...nu].sort());
  return a.ri === b.ri && a.lt === b.lt && set(a.nu) === set(b.nu);
}

// Only an absolute http(s) URL is something this script can meaningfully dial. Everything else a
// <subscription>'s nu is allowed to hold -- an AE-ID, a resource path, an mqtt:// URI -- is a
// different delivery path this script does not fabricate traffic for; those come back
// "not-probed", not "unreachable". A value this is not even a URL at all also lands here (the
// URL constructor throwing is the signal, not a special case).
function classifyNu(value) {
  try {
    const u = new URL(value);
    if (u.protocol === "http:" || u.protocol === "https:") {
      return { kind: "http", origin: origin_of(value) };
    }
  } catch {
    // not an absolute URL
  }
  return { kind: "not-probed" };
}

// One TCP connect, nothing more -- never a POST, so this can never be mistaken by the target for
// a real notification. A plain connect (not an HTTP request) answers "is anything listening on
// this origin" without caring whether that something speaks oneM2M at all.
function probeOrigin(origin, timeoutMs) {
  return new Promise((resolve) => {
    const u = new URL(origin);
    const port = u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80);
    let settled = false;
    // URL.hostname keeps the brackets around an IPv6 literal ("[::1]"); net wants the bare
    // address. Passed through as-is it fails name resolution (ENOTFOUND), which would report a
    // listening IPv6 target as unreachable and make its subscriptions eligible for --delete.
    const host = u.hostname.replace(/^\[(.*)\]$/, "$1");
    const socket = net.createConnection({ host, port });
    const finish = (reachable) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(reachable);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

// Gathers the full report: every <subscription>'s nu, classified and (for the http(s) ones)
// probed by origin. Does not touch --delete at all -- that is a decision main() makes from this
// result, so a caller that only wants the report (e.g. a test) can call this without risking a
// DELETE.
async function run(opts) {
  const originator = opts.origin || config.get("cse.admin");
  const cseBaseUrl = opts.cse || defaultCseBaseUrl();
  const { hostRoot, resourcePath } = splitCseBaseUrl(cseBaseUrl);

  const { sids, truncated } = await discoverSubscriptionSids(hostRoot, resourcePath, originator);

  const subscriptions = [];
  for (const sid of sids) {
    const snapshot = await retrieveSub(hostRoot, sid, originator);
    subscriptions.push({ sid, snapshot, entries: snapshot.nu.map((value) => ({ value, ...classifyNu(value) })) });
  }

  // One probe per distinct origin, not per subscription or per nu entry -- several
  // subscriptions, or several nu entries on the same subscription, routinely share a server.
  const origins = new Map(); // origin -> reachable (bool, once probed)
  for (const sub of subscriptions) {
    for (const entry of sub.entries) {
      if (entry.kind === "http" && !origins.has(entry.origin)) origins.set(entry.origin, null);
    }
  }
  await Promise.all(
    [...origins.keys()].map(async (origin) => origins.set(origin, await probeOrigin(origin, opts.timeout)))
  );
  for (const sub of subscriptions) {
    for (const entry of sub.entries) {
      if (entry.kind === "http") entry.reachable = origins.get(entry.origin);
    }
  }

  const originReport = [...origins.entries()].map(([origin, reachable]) => ({
    origin,
    reachable,
    subscriptions: subscriptions
      .filter((s) => s.entries.some((e) => e.kind === "http" && e.origin === origin))
      .map((s) => s.sid),
  }));

  const notProbed = [];
  for (const sub of subscriptions) {
    for (const entry of sub.entries) {
      if (entry.kind === "not-probed") notProbed.push({ sid: sub.sid, nu: entry.value });
    }
  }

  const unreachableOrigins = originReport.filter((o) => !o.reachable).map((o) => o.origin);
  const affectedSubscriptions = subscriptions.filter((s) =>
    s.entries.some((e) => e.kind === "http" && e.reachable === false)
  );

  // Eligible for --delete: every nu was an absolute http(s) URL (nothing "not-probed") and every
  // one of those origins is unreachable. A subscription with zero nu is left alone -- nothing
  // was actually probed for it, so "all unreachable" cannot honestly be claimed.
  const eligibleForDelete = subscriptions.filter((s) =>
    s.entries.length > 0 &&
    s.entries.every((e) => e.kind === "http") &&
    s.entries.every((e) => e.reachable === false)
  );

  return {
    hostRoot,
    cseBaseUrl,
    originator,
    truncated,
    subscriptionsChecked: subscriptions.length,
    origins: originReport,
    notProbed,
    unreachableOrigins,
    affectedSubscriptions,
    eligibleForDelete,
  };
}

async function deleteSubscriptions(hostRoot, originator, subs) {
  const results = [];
  for (const s of subs) {
    // Eligibility was decided from a RETRIEVE taken before probing, and probing every origin can
    // take a while. Re-read just before deleting and skip anything that changed in between -- a
    // repointed nu was never probed. oneM2M has no conditional DELETE, so a change landing between
    // this re-read and the DELETE itself is still possible; this narrows the window to one round
    // trip instead of the whole run.
    let current;
    try {
      current = await retrieveSub(hostRoot, s.sid, originator);
    } catch (err) {
      results.push({ sid: s.sid, rsc: null, ok: false, skipped: true, reason: `re-read failed: ${err.message}` });
      continue;
    }
    if (!s.snapshot || !sameSnapshot(s.snapshot, current)) {
      results.push({ sid: s.sid, rsc: null, ok: false, skipped: true, reason: "changed since it was probed" });
      continue;
    }
    const res = await onem2mRequest(hostRoot, { method: "DELETE", to: s.sid, originator });
    results.push({ sid: s.sid, rsc: res.rsc, ok: res.rsc === RSC_DELETED });
  }
  return results;
}

function toPublic(result) {
  return {
    cseBaseUrl: result.cseBaseUrl,
    originator: result.originator,
    subscriptionsChecked: result.subscriptionsChecked,
    discoveryTruncated: result.truncated,
    origins: result.origins,
    notProbed: result.notProbed,
    summary: {
      unreachableOrigins: result.unreachableOrigins.length,
      affectedSubscriptions: result.affectedSubscriptions.length,
    },
    delete: result.deleteOutcome || null,
  };
}

function printReport(result) {
  console.log(`CSE base      ${result.cseBaseUrl}`);
  console.log(`originator    ${result.originator}`);
  console.log(
    `subscriptions ${result.subscriptionsChecked}` + (result.truncated ? " (discovery truncated -- see below)" : "")
  );
  console.log("");

  if (result.origins.length === 0) {
    console.log("No absolute http(s) notification targets found.");
  } else {
    for (const o of result.origins) {
      console.log(`${o.reachable ? "REACHABLE  " : "UNREACHABLE"} ${o.origin}`);
      for (const sid of o.subscriptions) console.log(`    ${sid}`);
    }
  }

  if (result.notProbed.length > 0) {
    console.log("");
    console.log("Not probed (nu is not an absolute http(s) URL):");
    for (const { sid, nu } of result.notProbed) console.log(`    ${sid}  nu=${nu}`);
  }

  console.log("");
  console.log(
    `Summary: ${result.unreachableOrigins.length} unreachable origin(s), ` +
    `${result.affectedSubscriptions.length} affected subscription(s)`
  );
  if (result.truncated) {
    console.log(`WARNING: discovery was truncated after ${MAX_DISCOVERY_PAGES} pages -- results may be incomplete.`);
  }

  if (result.deleteOutcome) {
    console.log("");
    const d = result.deleteOutcome;
    if (d.mode === "dry-run") {
      if (d.wouldDelete.length === 0) {
        console.log("--delete: nothing eligible (dry run).");
      } else {
        console.log(`--delete (dry run): would delete ${d.wouldDelete.length} subscription(s):`);
        for (const sid of d.wouldDelete) console.log(`    ${sid}`);
      }
    } else {
      if (d.results.length === 0) {
        console.log("--delete --yes: nothing eligible.");
      } else {
        const ok = d.results.filter((r) => r.ok).length;
        console.log(`--delete --yes: deleted ${ok}/${d.results.length} subscription(s):`);
        for (const r of d.results) {
          if (r.skipped) console.log(`    SKIP ${r.sid} (${r.reason})`);
          else console.log(`    ${r.ok ? "OK  " : "FAIL"} ${r.sid} rsc=${r.rsc}`);
        }
      }
    }
  }
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`notification-targets: ${err.message}`);
    return 2;
  }
  if (opts.help) {
    console.log(usage());
    return 0;
  }

  let result;
  try {
    result = await run(opts);
  } catch (err) {
    console.error(`notification-targets: ${err.message}`);
    return 2;
  }

  if (opts.delete) {
    if (result.eligibleForDelete.length === 0) {
      result.deleteOutcome = opts.yes
        ? { mode: "applied", results: [] }
        : { mode: "dry-run", wouldDelete: [] };
    } else if (!opts.yes) {
      result.deleteOutcome = { mode: "dry-run", wouldDelete: result.eligibleForDelete.map((s) => s.sid) };
    } else {
      try {
        const results = await deleteSubscriptions(result.hostRoot, result.originator, result.eligibleForDelete);
        result.deleteOutcome = { mode: "applied", results };
      } catch (err) {
        console.error(`notification-targets: deletion failed: ${err.message}`);
        return 2;
      }
    }
  }

  if (opts.json) {
    console.log(JSON.stringify(toPublic(result), null, 2));
  } else {
    printReport(result);
  }

  return result.unreachableOrigins.length > 0 ? 1 : 0;
}

module.exports = {
  parseArgs, usage, classifyNu, splitCseBaseUrl, defaultCseBaseUrl,
  onem2mRequest, discoverSubscriptionSids, retrieveNu, retrieveSub, probeOrigin,
  run, deleteSubscriptions, toPublic, main,
};

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`notification-targets: unexpected error: ${err.stack || err.message}`);
      process.exit(2);
    }
  );
}
