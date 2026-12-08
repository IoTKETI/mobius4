# Upgrading Mobius4

Everything here applies **only when upgrading an existing deployment**. A clean
install on the current version needs none of it — follow
[docs/installation.md](installation.md) instead.

Two kinds of thing live here:

- **Required steps** — a DB migration, a new prerequisite. The upgrade is not
  finished until these are done.
- **Known upgrade problems** — failures that happen *because* something from the
  old version is still around. The source tree is correct; the environment is
  stale.

Sections are newest first, matching [CHANGELOG.md](../CHANGELOG.md). Upgrading
across several versions means working **upward from your current version** and
applying each section in turn.

For what changed in a release and why, read the CHANGELOG. This document only
answers "what do I have to *do* about it."

---

## v4.22.4

**Nothing to do, but your effective keep-alive changes.** `cse.keep_alive_timeout` never worked --
it was assigned to the wrong property name, so the server ran on the 5-second default no matter
what the setting said. It works now, which means a deployment carrying the shipped default of 60
goes from holding idle connections 5 seconds to holding them 60.

That is what the setting always claimed. If 5 seconds was what you wanted, set it explicitly:

```json
"cse": { "keep_alive_timeout": 5 }
```

If clients were losing sessions mid-conversation, this is why, and raising the value is now the
fix it always looked like it would be.

## v4.22.3

**Nothing to do.** Two new settings with the defaults that were already in effect:

```json
"cse": { "notification_timeout_seconds": 3, "forwarding_timeout_seconds": 10 }
```

Forwarding had no timeout before, so this bounds something that was previously unbounded. If you
forward to a CSE that is legitimately slow to answer, raise `forwarding_timeout_seconds` — the
Originator now gets `5103 TARGET_NOT_REACHABLE` after it expires rather than waiting.

## v4.22.2

### Required only if you create `<subscription>` resources with `notificationContentType`

**Two combinations that used to be accepted are now refused with `4000`.**

`TS-0001:9.6.8` table 9.6.8-4 says which content types each event type allows. Only the `net=8` row
was checked before; the rest were accepted and then ignored, so a subscription with an invalid pair
has been running without the content type doing anything. Check yours:

| `notificationEventType` | allowed `notificationContentType` |
| :--- | :--- |
| 1 (update) | 1 All Attributes, 2 Modified Attributes, 3 ResourceID |
| 2, 3, 4 (delete, child create, child delete) | 1 All Attributes, 3 ResourceID |
| 8 (missing data) | 5 TimeSeries notification |

A subscription asking for more than one event type needs a content type valid for all of them.

### What arrives changes, for two content types

`nct=2` now sends the attributes that **changed**, not the ones the request named — so a
notification that used to carry only `lbl` now also carries `lt`, and `st` on the types that have
one. `nct=3` now sends `{"m2m:uri": "..."}` instead of the whole resource; a client that was
reading the resource out of an `nct=3` notification was getting something the specification does
not promise, and needs updating.

Notifications for `nct=2` (and `nct=5`) now also carry `subscribedTo`.

### Nothing to do otherwise

`?atrl=` partial retrieve now returns only the attributes named, which is what it always claimed
to do. A forwarded DELETE no longer carries an empty body.

## v4.22.1

**Nothing to do**, but read this if you forward requests between CSEs.

Two things on the wire changed, and both are corrections toward the specification. The forwarded
`To` now keeps the target CSE-ID and is carried as `/~/{CSE-ID}/{path}` (`TS-0009:6.2.2.1`) rather
than as a CSE-relative path. And the forwarded request now carries the Originator's own Request
Identifier instead of one prefixed with `forwarding_`, which is also what comes back in the
response.

If anything downstream was matching on the old shapes — a proxy keyed on the path, or a log filter
looking for `forwarding_` — it needs updating. A conforming CSE is unaffected: both forms are what
the specification asks for.

## v4.22.0

**Nothing to do.** Two additions, neither of which changes an existing deployment.

If you have a script or a habit that runs `docker run <image> <something>` expecting it to start
the CSE and ignore the argument, it will now run the argument instead. That form previously started
a CSE and created an administrator identity as a side effect, so it is unlikely to be something you
relied on — but it is the one behaviour that changed.

`--entrypoint node` still works exactly as before.

## v4.21.0

**Nothing to do.** `scripts/reset-resources.js` is new and does nothing unless you run it. No
migration, no configuration change, and the deployment image is unchanged — the script is a
test-environment tool and is not copied into it.

## v4.20.1

**Nothing to do**, but worth knowing: if a notification target was rejecting your notifications,
this is a likely cause. `X-M2M-RVI` was missing from every HTTP notification, and a receiver that
validates request parameters is entitled to refuse one without it. Nothing on your side changes.

## v4.20.0

### Required: run the migration

```bash
psql -d "$MOBIUS4_DB" -f db/migrations/v4.20.0.sql
```

It adds two nullable columns to `sub` and alters nothing. They hold the window state of a
`missingData` subscription; a deployment that never creates one leaves them NULL forever. A fresh
install needs nothing — `db/init.js` creates the columns.

Running the CSE without the migration breaks `<subscription>` handling: the model declares the two
columns, so every query against `sub` fails.

### Nothing else to do

`notificationEventType` 8 and the `missingData` condition are new, and `notificationContentType` is
now refused outside 1–5. Anything sending `nct` outside that range was having it ignored, so no
behaviour that worked stops working — but a client that ignored the response code will now see a
failure it was already getting no benefit from.

## v4.19.0

### Required only if you create `<subscription>` resources with `enc.om`

`operationMonitor` is now refused with `4000`. It was accepted before and read by nothing, so any
filtering you believed it was doing was not happening — the subscription notified on everything.
Remove `om` from the request. If you were relying on the filtering, there is no replacement: the
condition is not implemented, and this release stops pretending otherwise.

The same applies to `notificationEventType` values this CSE does not implement (5, 6, 7, 8), which
now return `5001` instead of being accepted. Such a subscription never fired a notification, so
nothing that used to work stops working — but a client that ignored the response code and assumed
success will now see the failure it was already experiencing.

### Recommended if you use `<flexContainer>` specializations

Mandatory attributes are now enforced on CREATE — but only for entries that say which attributes
are mandatory, and a registry built before this release says nothing about it. **Rebuild the
registry to turn enforcement on:**

```bash
node scripts/build-specializations.js
```

Nothing breaks if you do not: an old registry keeps behaving exactly as it did. Reading a missing
mandatory flag as "everything is mandatory" would have refused resources that were valid a moment
before the upgrade, so the absence means "nothing is mandatory" instead.

After rebuilding, a CREATE that omits a mandatory attribute is refused `4000`, and a mandatory
attribute can no longer be deleted with `null` on UPDATE. Check your XSDs before rebuilding:
**an attribute is mandatory unless it says `minOccurs="0"`** — an omitted `minOccurs` means 1.

The shipped `parkingBlock` example declares all six attributes `minOccurs="0"`, so rebuilding its
registry changes nothing.

### Nothing to do otherwise

The `attribute` (`atr`) condition, the ten value comparisons (`crb` `cra` `ms` `us` `sts` `stb`
`exb` `exa` `sza` `szb`) and `filterOperation` (`fo`) are all new, and each changes behaviour only
for subscriptions that set it. Existing `<subscription>` resources carry none of them and receive
exactly the notifications they received before. There is no migration and no DB schema change.

If you had worked around the old `4000` refusals by polling, you can replace that with a
subscription now.

## v4.18.0

### Required only if you added `<flexContainer>` specializations by hand

`config/specializations.json` is now generated from `config/specializations.manifest.json` by
`node scripts/build-specializations.js`, and the build **overwrites** it. If you edited it by hand,
move each entry into the manifest before the first build — point `xsd` at the XSD that defines it.

The build refuses to drop a `cnd` that the old registry had, so a first run that would lose one
stops and names it rather than deleting it. Nothing is written when it stops.

The build does **not** need a Node toolchain on the host — the deployment image carries the script.
A Docker deployment runs it in a throwaway container with this checkout's `config/` mounted over the
image's, so the generated registry lands in the checkout; then rebuild the image and restart, which
copies `config/` back in. The command, and the ownership check to make first on Linux, are in
[docs/examples/specializations/](examples/specializations/#under-docker).

**One entry changed in this repository's own registry.** The `parkingBlock` example's attribute list
now comes from `docs/examples/specializations/parkingBlock.xsd` rather than from the hand-written
JSON. The XSD at `http://developers.iotocean.org/schema/parkingBlock.xsd` is not in the repository
and could not be reproduced, so the example XSD stands in for it. If you rely on that `cnd`, put
your own XSD in the manifest.

Nothing else changes: the registry format is the same and `cse/specialization.js` is untouched, so
a deployment that does not use `<flexContainer>` has nothing to do.

---

## v4.17.1

### Required only if a client creates `<dataset>` or `<datasetFragment>` directly

No migration and no configuration change. One behaviour is **narrower** than before:

- **A client CREATE of `<dataset>` (ty=106) or `<datasetFragment>` (ty=107) is now refused 4005.**
  `TR-0071:7.2.3.2` and `7.2.3.3` define both as created by the Hosting CSE from an
  `<mlDatasetPolicy>`, with no Create procedure over the API — but nothing enforced it, so a client
  that got the parent type right was answered 2001. If you have tooling that seeds datasets this
  way, it must create the `<mlDatasetPolicy>` and let the CSE build them.

Everything else is a refusal turning into a *better* refusal, or a request that used to fail
starting to work:

- Clearing a `<container>`'s `mni`, `mbs`, `mia`, `acpi`, `lbl` or `loc` with `null` **now works**;
  it used to be answered 4000. `mni`/`mbs`/`mia` fall back to the deployment default rather than
  becoming unbounded — if you want them unbounded, that is not what `null` does.
- `<semanticDescriptor>` and `<dynamicAuthorizationConsultation>` requests answer **5001
  NOT_IMPLEMENTED** instead of 5000. A client retrying on 5xx should stop retrying on 5001.
- MQTT requests on an `xml` or `cbor` topic get a **5001 refusal on the json response topic**
  instead of silence.
- A `<dataset>` the CSE creates now notifies `<CSEBase>` subscribers watching for `ty=106`
  children, as `<datasetFragment>` already did. A subscriber that filtered on `chty` will start
  seeing these.
- **Error responses that used to have an empty body now carry `m2m:dbg`** — 404, 405 and 406 over
  POST, PUT and DELETE. `X-M2M-RSC` is unchanged, so a client reading the code is unaffected; one
  that asserts `Content-Length: 0` on these will need updating. GET's 404 already behaved this way.

---

## v4.17.0

### Nothing required

No migration, no configuration change, and nothing existing behaves differently. The CSE subscribes
to one additional MQTT topic pair (`/oneM2M/reg_req` and `/oneM2M/reg_resp`, `TS-0010:6.4.4`); every
topic that worked before works the same way.

Two things to know if you plan to use it:

- **It accepts registration only** — `<AE>` and `<remoteCSE>` creation. Any other operation sent
  there is refused with 4005 OPERATION_NOT_ALLOWED. If you want a general-purpose request channel,
  that is `/oneM2M/req`, unchanged.
- **It does not authenticate.** `TS-0010:6.4.4` calls the topic's originator segment a
  Credential-ID, but this CSE has no authentication layer, so the segment is an opaque string used
  only to address the response. Reaching the topic proves nothing about who is asking — treat it
  exactly as you treat `X-M2M-Origin` over HTTP.

---

## v4.16.2

### Nothing required, but check your resource names

No migration and no configuration change. What changes is that `<latest>`, `<oldest>` and
`<fanOutPoint>` now work under a parent whose `resourceName` begins with `la`, `ol` or `fopt`
— they answered 404 / RSC 4004 before.

If you worked around this by renaming a resource (`lamp` → `led`, say) so that `.../la` would
resolve, the rename is no longer needed. Undoing it is optional and changes nothing either way.

Nothing that worked before stops working: a child named `later` is still an ordinary child, not
`la` with a leftover, and `grp/fopt/la` is still the group's `<fanOutPoint>` with `la` as the
relative path.

---

## v4.16.0

### Required: DB migration

`<timeSeries>` (ty=29) and `<timeSeriesInstance>` (ty=30) add two tables, and the same migration
also adds 29/30 to your existing `<CSEBase>`'s `supportedResourceType` — `db/init.js` only writes
that from `config/default.json` when it creates the `<CSEBase>` row for the first time, so an
upgraded deployment would otherwise gain working `<timeSeries>` support while `supportedResourceType`
kept reporting that it does not exist. The update is additive (any `srt` values you added yourself
are kept) and safe to run more than once. Apply:

```bash
psql -U <db_user> -d mobius4 -f db/migrations/v4.16.0.sql
```

The change is backward compatible — existing resources and tables are untouched, aside from the
`srt` addition above.

Back up first:

```bash
pg_dump -U <db_user> -d mobius4 -F c -f mobius4_backup_$(date +%Y%m%d).dump
```

### Known limitation, not an upgrade step

Missing-data detection records into `missingDataList`/`missingDataCurrentNr` but does not
notify — `notificationEventType=8` and the `missingData` condition on `<subscription>` are not
built. There is nothing to configure around this; it is a capability gap, not a migration
concern.

---

## v4.15.1

### Required only if your client relies on child resources arriving oldest first

Discovery and `rcn=4`/`rcn=8` now return child resources **newest first**. Nothing in oneM2M ever
specified an order (`TS-0001:8.1.2` has no sort condition), and the old oldest-first sequence was a
side effect of a query that had no `ORDER BY` — so a client that depended on it was depending on
an accident, but it may well have been depending on it.

**Nothing to do if you read `<latest>`, or if you sort the results yourself.**

**If you took the first result as the oldest** — a common way to walk a `<container>` forward in
time — take the last one instead, or page from the end with `ofst`.

**If you compare timestamps yourself, know where the order stops being about age.**
`<contentInstance>`s are exact, because `stateTag` separates instances that share a
`creationTime`. Anything else created inside the same second falls in name order instead, since
nothing recorded says which of the two is younger. The sequence is stable either way.

**If you paginate with `ofst` and cache pages across requests**, drop the cache once on upgrade.
The order changed, so a page fetched before the upgrade does not line up with one fetched after.

No migration and no configuration change: the ordering is applied by the query, and existing rows
already carry every column it sorts on.

---

## v4.15.0

### Required: DB migration

`db/migrations/v4.15.0.sql` touches the AI/ML tables only. A deployment that has never created
an `<mlModel>`, `<modelRepo>`, `<modelDeployment>` or `<dataset>` has nothing at risk in it, but
still has to run it — later releases assume the schema it produces.

**`<mlModel>`'s stored bytes change type, and a bad row stops the migration.** `mmd.mmd` becomes
`BYTEA`, converted with `decode(mmd, 'base64')`. Until this release nothing checked that the
stored text was valid base64, so a row that is not will fail the migration outright rather than
decode to garbage. That is deliberate — silently storing rubbish is worse — but it means the
migration can stop partway on a database that has been accepting arbitrary content. Check first:

```sql
SELECT ri FROM mmd WHERE mmd !~ '^[A-Za-z0-9+/]*={0,2}$' OR length(mmd) % 4 <> 0;
```

Any row this returns has to be corrected or deleted before the migration will run.

`mlModelSize` (`mms`) changes value as a consequence: it used to measure the base64 *text*, which
inflates by 4/3, so `mms` and the `currentByteOfModels`/`maxByteOfModels` budget it feeds were
about a third larger than the model actually is. After the migration they report the real size.
A deployment that tuned `maxByteOfModels` against the inflated figure is now roughly a third
more permissive than it intended.

The migration also drops three columns (`mrp.mmd_list`, `mdp.dpm_list`, `dts.dsf_list`) that
duplicated the parent-child link already held in `lookup`, and adds five `<mlModel>` attributes.
None of that needs anything from you.

### Not required, but read it if you use `<modelDeployment>`

CREATE can now reject a deployment whose model is incompatible with the target — it could not
before, because the two descriptor attributes it compares did not exist. A deployment that never
sets them sees no change.

### Nothing required: the administrator bypasses access control again

The short-circuit removed in [§ v4.6.0 below](#v460) is back. `cse.admin` is granted every
operation before any `<accessControlPolicy>` is read, on every resource regardless of policy,
creator or `acpi`.

**No migration, no configuration change.** The admin `<accessControlPolicy>` is still created
at startup and still evaluated for anyone else it names, so a deployment that did the v4.6.0
migration keeps working exactly as it did.

Two things you may now be able to undo:

- If you named `cb_admin_acp` in every resource's `accessControlPolicyIDs` to keep the
  administrator's reach, you no longer have to. Removing it is optional and changes nothing for
  the administrator either way.
- If you were writing to the `acpi` column in PostgreSQL by hand to recover resources the
  administrator had been locked out of — resources created with no `acpi`, which no request
  could repair — that is what this change exists to end.

One thing to check instead: **`cse.admin` is now a full bypass, so its blast radius is wider
than the admin policy's was.** If you had come to rely on the policy bounding what the identity
could do, it no longer does. Everything [§ v4.6.0 below](#v460) says about treating the value
as a credential applies with more force.

---

## v4.14.0

### Required only if your client computes `ofst` itself: the offset filter is 1-based

`ofst=1` now means "start at the first result" rather than "skip one result", per
`TS-0004:7.3.3.17.15` ("An offset of 1 shall indicate the first direct child resource") and
`TS-0001:8.1.2` ("The offset shall start at 1"). Every `X-M2M-CTO` the CSE emits is one higher than
it was.

**Nothing to do if you echo `X-M2M-CTO` back as `ofst`** — the value and its meaning changed
together, so the round trip lands where it always did. This is the usage
[§ v4.10.0 below](#v4100) already asks for.

**If you add `lim` to a counter of your own**, subtract one from the result, or switch to echoing
`X-M2M-CTO`. Left alone, each page after the first now repeats one result (`rcn=4`/`rcn=8`: one
subtree) instead of starting after the last one. It repeats rather than skips, so no data goes
missing and a client that keys on resource ID is unaffected in practice.

One case gets strictly better: for `rcn=4`/`rcn=8`, `X-M2M-CTO` could previously be `0`, and
sending `ofst=0` back is refused with 4000. That value no longer occurs.

### Worth knowing: an expired resource now stops working before it is deleted

If you rely on `expirationTime` as a lease — set a short `et` so that a crash cannot leave a
resource behind — the behaviour during the window between expiry and deletion has changed:

- An expired `<subscription>` **no longer publishes notifications**. Previously it kept notifying
  until the sweep ran, by default up to a day later.
- An obsolete `<contentInstance>` is **no longer returned by `<latest>`/`<oldest>`** and is not
  among `rcn=4`/`rcn=8` children. A `<container>` whose instances are all obsolete answers
  `<latest>` with 4004, the same as one that never had any.
- Because `maxInstanceAge` is enforced by capping `et` (since v4.9.0), the second point means `mia`
  now applies to reads too. **A `<container>` with a short `mia` can start answering `<latest>` with
  4004 where it used to return stale content.** If you were reading content older than the `mia` you
  configured, raise `mia` or drop it.

An expired resource is still retrievable at its own address and still appears in `fu=1` discovery
until the sweep removes it. The whole boundary is tabulated in
[docs/configuration.md § expirationTime](configuration.md#expirationtime).

### Worth knowing: the sweep now runs at startup

`expired_resource_cleanup` was scheduled with an interval only, so its first run came a full
interval after boot. A deployment restarting more often than that never swept. The first boot on
this version therefore deletes everything that expired while the old version was skipping the
sweep, which can be a much larger batch than a day's worth. It runs in the background and does not
delay readiness, but expect the accompanying database load once.

---

## v4.13.0

### Required: DB migration

`<AE>` gains the `ontologyRef` attribute, which needs a new column. A clean
install does not need this — `db/init.js` creates the column — but an existing
database does:

```bash
psql -d mobius4 -f db/migrations/v4.13.0.sql
```

The migration is `ALTER TABLE ae ADD COLUMN IF NOT EXISTS "or" VARCHAR(255)`. It
does not rewrite existing rows and changes no behaviour by itself: every `<AE>`
that already exists gets `or = NULL`, which is what "the attribute is not
present" already meant. It is safe to run twice.

### Worth knowing: a fanout over an empty group now fails instead of succeeding

A RETRIEVE (or any operation) sent to `<group>/fopt` when the group has no
members used to answer **2000** with an empty `m2m:agr`. It now answers **4109
NO_MEMBERS**, which is what `TS-0004:7.4.14.2.4` requires.

If a client treats "2000 with nothing in it" as normal — polling a group that is
filled in later, for instance — it will start seeing an error status. The fix on
the client side is to treat 4109 as "not yet", not as a failure.

### Worth knowing: `memberTypeValidated` can now be false, and members are no longer silently dropped

Before this release, a `<group>` member hosted on another CSE was dropped at
creation time and the group still reported `memberTypeValidated` = true. Those
members are already gone from the stored `memberIDs`, and this release does not
go back and repair them — re-send the CREATE, or an UPDATE carrying the full
member list, for any group that was meant to span CSEs. Nothing to do if you have
never put a remote member in a group, which is the common case: it did not work.

Two consequences for clients:

- `memberTypeValidated` may now be **false**, which previously never appeared. It
  means the CSE could not reach some member's Hosting CSE and has not judged
  those members yet. The members are in the group regardless.
- A `<group>` CREATE or UPDATE naming a member whose type the CSE is not allowed
  to read is now rejected with **5105 RECEIVER_HAS_NO_PRIVILEGE** rather than
  quietly dropping that member.

### Worth knowing: forwarded Response Status Codes are numbers

In an aggregated fanout response (`m2m:agr`/`m2m:rsp`), a member response coming
from another CSE used to carry `rsc` as a JSON string (`"2000"`) while a local
one carried a number (`2000`). Both are numbers now, matching the `xs:integer`
type in TS-0004. A client that compared `rsc` against a string literal for
forwarded members must compare against a number.

---

## v4.11.0

### Worth knowing: `contentSize` values change, and with them what `mbis`/`mbs` refuse

`contentSize` counted JavaScript string units (`length * 2`), not bytes. It now counts UTF-8
bytes, as `TS-0001:9.6.7` requires.

```
"abc"          3 bytes    was 6    now 3
"0123456789"  10 bytes    was 20   now 10
"한글"          6 bytes    was 4    now 6
```

**Nothing needs migrating.** Existing `<contentInstance>` rows keep the `cs` they were stored
with, and a container's `cbs` is the sum of those, so a container's figure is a mix of old and new
until its instances turn over.

**Two things to check before upgrading:**

- A container sitting close to its `maxByteSize` ceiling may evict differently for a while, since
  `cbs` is compared against `mbs` and half the values were inflated.
- Requests that used to be refused will now succeed. If any client depends on a
  `maxByteSizePerInstance` refusal as a size guard, its effective limit has roughly doubled for
  ASCII content — halve the configured value to keep the previous behaviour.

Structured content is measured as its JSON form. Which serialization the standard means is
undefined and remains an open question.

### Worth knowing: a database failure now answers 5000

During a database outage requests came back 4004 "target resource does not exist", for resources
that existed. They now answer 5000 INTERNAL_SERVER_ERROR (`TS-0004:6.6.2`, `6.6.3.6`).

**Check your client's error handling.** A client that treats 4004 as "it is not there, create it"
was being led into recreating live resources; a client that does not retry 4xxx was giving up on
a condition that would have cleared. Both are correct behaviours against the new code and wrong
against the old.

The create path (previously 4000) and the `<CSEBase>` retrieve (previously **4103 access denied**)
changed with it.

### Worth knowing: `/health` can now fail

It reads one row from the database before answering, and returns `503` with
`{"status":"unavailable","db":"unreachable"}` when it cannot.

If you have an external monitor treating any non-200 from `/health` as an incident, it will now
see incidents it previously missed — that is the point. If you were using `/health` as a liveness
probe specifically (restart only when the process is gone), it is no longer the right endpoint for
that: it now reports readiness.

Compose already used this endpoint as the container healthcheck, so no compose change is needed.

### Worth knowing: `<subscription>` now sets `creator` by itself

Where `notificationURI` is not the Originator, `creator` is filled in automatically
(`TS-0004:7.4.8.2.1`) and carried in notifications as `m2m:sgn.cr` (`TS-0004:7.5.1.2.2`).

If a notification consumer validates the set of members it receives strictly, it will now see one
more.

**A request can no longer set `creator` to another entity's identity** — that is refused with
4000. Sending an empty value to mean "fill it in for me" still works, as does sending your own ID.
This closes a privilege path: on a resource that defines `accessControlPolicyIDs` but has none
set, the creator holds full control.

### Optional: database pool settings on the container

`db.pool.connectionTimeoutMs` default is raised from 2000 to 5000. `DB_POOL_MAX`,
`DB_POOL_CONNECTION_TIMEOUT_MS` and `DB_POOL_STATEMENT_TIMEOUT_MS` can now be set in `.env`. Unset
values fall through to `config/default.json` as before.

## v4.10.0

### Required if any client sends `rcn=4` or `rcn=8`: update the response parser

Child resources are now nested inside their own parent. A parser written for the old flat shape
finds no children and reports an empty result — it does not raise.

```jsonc
// 4.9.0 and earlier — every descendant at the top level, grouped by type
{"m2m:cnt": {"rn": "sensors",
   "m2m:cnt": [{"rn": "humid01"}, {"rn": "temp01"}],
   "m2m:cin": [{"rn": "h1"}, {"rn": "t1"}, {"rn": "t2"}]}}

// 4.10.0 — each resource under the parent that owns it
{"m2m:cnt": {"rn": "sensors",
   "m2m:cnt": [{"rn": "humid01", "m2m:cin": [{"rn": "h1"}]},
               {"rn": "temp01",  "m2m:cin": [{"rn": "t1"}, {"rn": "t2"}]}]}}
```

Walk the tree recursively instead of reading one flat array per type. The parent-child
relationship no longer has to be reconstructed from `pi`.

**Nothing else is affected.** Plain retrieves (`rcn=1` or no `rcn`), discovery (`fu=1`, still a
flat `m2m:uril`), notifications and CREATE/UPDATE/DELETE responses are unchanged. To find out
whether this applies to you, grep your client for `rcn=4`, `rcn=8`, `rcn%3D4`, or a
`resultContent` of 4 or 8.

### Required if you paginate `rcn=4`/`rcn=8`: stop computing `ofst` yourself

`ofst` now counts **direct children** for these two values (it still counts resources for `fu=1`
discovery), because a nested result cannot be resumed in the middle of a subtree without
duplicating the parent or orphaning its children.

Send back the `X-M2M-CTO` value from the previous response rather than adding `lim` to your own
counter. Computing it yourself now skips or repeats whole subtrees, silently.

### Worth knowing: a large subtree can make a request return no children

`lim` now cuts on subtree boundaries, because `TS-0001:8.1.2` requires that a direct child whose
descendants cannot all be included is left out entirely.

The consequence to plan for is **one direct child whose own subtree is larger than `lim`**.
Retrieving an `<AE>` that has a `<container>` holding 250 `<contentInstance>`s makes that
container's subtree 251 resources; it does not fit in the default `lim` of 200, so it is dropped
whole and the `<AE>` comes back with no children at all — where 4.9.0 returned 200 of them.
Raising `ofst` does not help; only a larger `lim` does.

Retrieving that `<container>` directly is fine: its 250 children are 250 subtrees of one resource
each, and 200 of them fit.

The response body gives no clue when this happens, so the server logs a warning:

```
rcn=4/8 returned no children: the first subtree is larger than lim
```

### Worth knowing: `rcn=5` and `rcn=6` do something now

Both used to be ignored — they returned the target's attributes with RSC 2000, exactly like
`rcn=1`, so a client asking which children existed was told "none", successfully. If you worked
around that by falling back to `fu=1` discovery, the fallback is no longer needed:

- `rcn=5` adds a `ch` array of `{"nm", "typ", "val"}` to the target's representation. The member
  is omitted, not empty, when there are no children.
- `rcn=6` returns `m2m:rrl` with an `rrf` array and no representation of the target.
- `drt=2` makes `val` an unstructured ID.

### Worth knowing: truncated child-resource results now say so

`X-M2M-CTS` (Content Status; `1` means partial) and `X-M2M-CTO` (Content Offset) are set whenever
`lim` truncates an `rcn=4/5/6/8` result. Previously a truncated result was indistinguishable from
a complete one. A client that inferred "fewer than `lim` means done" can keep working, but reading
these headers is both cheaper and correct.

## v4.9.0

### Required if you have an existing database: add the `mbis` column

```bash
psql -U "$DB_USER" -d "$DB_NAME" -f db/migrations/v4.9.0.sql
```

Adds `cnt.mbis` (`maxByteSizePerInstance`). Fast — no default value, no rewrite of existing
rows. Skip this if you are on Docker Compose and using its bundled database with a fresh
volume; `db/init.js` creates the column directly for a new deployment.

### Worth knowing: `maxInstanceAge` is now actually enforced

`TS-0004:7.4.7.2.1` step 2 e) requires a `<container>`'s `maxInstanceAge` to cap the
`expirationTime` of its `<contentInstance>` children. It never did before this release — `mia`
was stored and returned but nothing compared it against `et`.

If a container's `mia` was left at the deployment default, this now costs at most about a day
off what its content instances' lifetime would otherwise have been: the default moved from 30
days to 365 days in the same release that turns enforcement on, specifically so that a
container left at its defaults keeps behaving the way it did before (the 365-day default and
the previous 12-calendar-month `et` default can differ by up to a day, only in date ranges
that include 29 February).

If a container's `mia` was set explicitly to something narrower than that, its content
instances now actually get the shorter lifetime that attribute always claimed to promise. If
that is not what you want, widen or clear `mia` on that container (see the known issue below —
clearing it back to "no limit" does not currently work).

**Known issue, not fixed in this release**: sending `null` to clear `mni`, `mbs` or `mia` on a
`<container>` UPDATE does not work — the request is rejected with 4000 before the code that
would reset it ever runs. If you were relying on this to remove a limit, it has never actually
done so; set an explicit wide value instead.

---

## v4.7.0

### Required if you serve HTTPS: turn it on and say where the files are

The listener is now optional and **off by default**. Before this release it started
unconditionally, reading `certs/ca.crt`, `certs/wdc.key` and `certs/wdc.crt` at module
load with no condition and no error handling — a deployment without those files could
not start, and one with them had no way to turn TLS off.

After upgrading, a deployment that was serving HTTPS serves **only plain HTTP** until
`config/local.json` says otherwise:

```jsonc
{
  "https": {
    "enabled": true,
    "port": 7580,
    "key":  "certs/server.key",     // your own key
    "cert": "certs/server.crt",     // your own certificate
    "chain": ""                     // intermediate CA bundle, if your issuer gives one
  }
}
```

The old hardcoded paths are gone, so the values above are the defaults rather than
what you had. Point them wherever your files are; absolute paths work.

If `https.enabled` is true and a file cannot be read, Mobius4 **stops** instead of
serving plain HTTP, naming the setting that pointed at it. Check the startup log after
the first restart — `HTTPS server listening` or `HTTPS is disabled`.

Full procedure for obtaining, installing and replacing a certificate: [docs/tls.md](tls.md).

### Your clients are no longer asked for a certificate

The listener used to set `requestCert: true` and `rejectUnauthorized: true`. Clients
that present a certificate still connect — it is simply ignored now.

If you were treating that requirement as authentication, it was not: nothing in
Mobius4 ever read the certificate, so the handshake proved possession of a CA-signed
certificate and never that the holder was the originator named in `X-M2M-Origin`. Any
client with a certificate from your CA could act as any AE, including the
administrator. Replace that assumption with network-level access control (firewall,
reverse proxy, or mTLS terminated in front of Mobius4) together with oneM2M
`<accessControlPolicy>` resources.

### Treat the keys this repository used to ship as disclosed

`certs/` is deleted from the source tree and gitignored. Two private keys were in it —
`certs/wdc.key` (the server key) and `certs/SAE1.key` (a sample client key) — and both
remain in the git history, where anyone with a clone can read them.

- If your deployment serves `wdc.crt`, issue a new certificate and key ([docs/tls.md](tls.md)).
- If any client still holds `SAE1.key` and it is used for anything, reissue it.

Nothing else changes. No DB migration, no configuration is newly required for a
deployment that does not use HTTPS.

---

## v4.6.5

Nothing is required. No DB migration, no new configuration. Two things are worth
checking, both of them workarounds you may now be able to undo.

### If you worked around `<contentInstance>` resources being unreadable

Before this release, a `<contentInstance>` under a `<container>` carrying an
`accessControlPolicyIDs` was refused to **every** originator, the administrator
included, and was dropped from discovery results without an error. Deployments
hit by this tended to work around it in one of two ways:

- **Leaving `acpi` off the containers** that hold content instances, so that the
  creator-comparison fallback governed them instead. Those containers can now
  carry a policy. Note the consequence of adding one: a resource with a policy is
  no longer governed by its creator, so whoever was reaching it through the
  creator fallback needs to be named in the policy.
- **Setting `cse.allow_discovery_for_any: true`**, which skips access control for
  discovery entirely. See below — there is now a better reason to turn it off.

If you were not affected — no `<accessControlPolicy>` on the containers holding
content instances — nothing about your deployment changes.

### If you set `cse.allow_discovery_for_any: true` for speed

That setting exists to skip discovery's access-control filter, and skipping it
used to be worth a great deal: the filter evaluated every matching resource
one at a time, which measured 18 requests per second over a container holding
150 content instances.

The filter now decides once per policy holder rather than once per resource, and
the same measurement is 614 requests per second. The speed argument for turning
access control off has largely gone.

The setting is a conformance decision, not a performance knob: `TS-0004:6.3.4.2.29`
defines 32 = DISCOVERY, so with it on, the DISCOVERY bit in every
`<accessControlPolicy>` stops meaning anything and any originator can enumerate
the resource tree (identifiers and structure — `fu=1` returns `m2m:uril` only, so
content is still protected). If it is on purely for throughput, this is the
release to turn it back off. The default is, and remains, `false`.

---

## v4.6.3

### Only if you raised `db.pool.max`: halve it

`db.pool.max` used to be applied by each of the two connection pools this process runs
separately, so the setting bought twice the connections it named — a process with `max: 30`
was measured holding 53. It is now the **process-wide total**, split between the pools.

If `config/local.json` overrides `db.pool.max`, the same value now opens **half** as many
connections as before. Halve your override to keep the behaviour you had, or leave it and use
the smaller number — the size buys very little either way: 10 connections per pool reached
3,069 requests per second against 3,139 for 30.

If you never overrode it there is nothing to do. The default moves from 30 to 20, which is
fewer connections than the old default actually opened.

### Worth knowing before you run more than one instance

The number of instances a PostgreSQL server can carry is bounded by
`max_connections / db.pool.max`. The default `max_connections` is 100, so at `db.pool.max: 20`
that is five instances. Before this release the arithmetic was invisible — the setting said 30
and opened 60, so a second instance already exceeded the default and failed with
`too many clients`.

Nothing else changes. No DB migration, no configuration is newly required.

---

## v4.6.1

Nothing to do on the server: no configuration change, no DB migration. One thing
to check on the **client** side.

### Check: the group fanout response member is `m2m:rsp`

A fanout retrieve (`.../<grp>/fopt`) returns the aggregated response as

```jsonc
{ "m2m:agr": { "m2m:rsp": [ /* one response primitive per member */ ] } }
```

The member used to be delivered as plain `rsp`, without the `m2m:` prefix, while
an issue on the conformance tester side was being worked around. `rsp` is
`m2m:responsePrimitive` in the TS-0004 symbol table, so it carries the prefix the
same way the surrounding `m2m:agr` envelope does, and it is now emitted that way.

A client that reads `agr.rsp` gets `undefined` and should read `agr["m2m:rsp"]`.
Nothing inside the CSE consumes this key, so no server-side state is affected.

---

## v4.6.0

Two required steps, and they have to be done together. **Mobius4 will not start
until the first one is done**, by design.

### Required: choose an administrator identity

`cse.admin` names an identity that the administrator `<accessControlPolicy>`
grants every operation to. Up to v4.5.1 it had a working default, `SM`, which is
published in this repository — anyone who could reach the port and send
`X-M2M-Origin: SM` had full control of the CSE, including DELETE, over plain HTTP
as much as over TLS.

There is now no default. Add the key to `config/local.json`:

```jsonc
{
  "cse": {
    "admin": "pick-something-unique-to-this-deployment"
  }
}
```

Treat the value as a credential, not a name. Startup refuses to continue when it
is missing, blank, or `SM`, and warns when it is `Superuser` — the placeholder
printed in `config/local.json.example`, which is no more secret than `SM` is.

A refusal looks like this, and the process exits with status 1:

```
FATAL: cse.admin is not set. Set it to an identity unique to this deployment in
config/local.json (see config/local.json.example).
```

### Required: DB migration

Configuration alone is not enough. `db/init.js` writes the administrator identity
into the database when it first creates the `<CSEBase>` and the default
`<accessControlPolicy>`, and never rewrites them — so the old value survives in
every resource's `creator` fields and in that policy's `privileges`. Without the
migration the new administrator cannot modify the default policy through the
standard path.

Edit `new_admin` in **both** `DO` blocks of the migration to the value you just
configured, then apply it:

```bash
psql -d mobius4 -v ON_ERROR_STOP=1 -f db/migrations/v4.6.0.sql
```

It runs as a single transaction and is idempotent — a second run reports zero
rows changed rather than doing anything twice. If you miss the second block, the
migration stops with a clear error and commits nothing.

**A clean install needs neither step's migration** — only the configuration.
`db/init.js` creates the administrator policy itself on an empty database.

### What changes for you

The administrator no longer bypasses access control. It reaches a resource
through a policy that names it, or through the creator fallback when the resource
carries no `accessControlPolicyIDs` at all. Two consequences are worth checking
against your own data before upgrading:

- A resource whose policy list names only the default policy is **no longer
  deletable or updatable by the administrator**. That policy grants `acop` 35 —
  create, retrieve, discovery — and nothing else.
- A resource created by someone else with no policy list at all is governed by
  the creator fallback, and the administrator is not the creator.

The migration attaches the new administrator policy to every resource that
already carries a policy list. Resources with an **empty** list are deliberately
left alone: giving them one would switch them from the creator fallback to policy
evaluation, and their creator would lose the update and delete rights it has
today.

### Known upgrade problem: resource names that are now invalid

`resourceName` is now checked against its ABNF (`TS-0004:6.2.4`). A name must
start with a letter or a digit; `-`, `.` and `_` are allowed from the second
character onwards, and `@` is not allowed at all. Names that violate this are
refused at CREATE with RSC 4000 where they previously returned 2001.

**Existing resources are not touched** and stay readable. This release also fixes
a defect that made a name beginning with `_` unreachable by its hierarchical path
— created successfully, then answering 4004 to both retrieve and delete — so if
you have such names, this is the version in which you can finally delete them.

To find them before upgrading:

```sql
SELECT sid FROM lookup WHERE rn !~ '^[a-zA-Z0-9][-._a-zA-Z0-9]*$';
```

Clients that mint names from a template are the ones to check: a prefix like
`_tmp` or an identifier containing `@` will start failing.

---

## v4.5.1

### Test prerequisite: `mosquitto`

Only relevant if you run the test suite. The suite now covers the MQTT binding
and starts its own broker, so `mosquitto` must be installed:

```bash
brew install mosquitto        # macOS
sudo apt install -y mosquitto # Debian/Ubuntu
```

Only the **binary on `PATH`** is required. Unlike running Mobius4 itself, the
tests need no running instance and no `mosquitto.conf` — they spawn a broker on
a free port and shut it down afterwards. See [test/README.md](../test/README.md).

Nothing to do for a runtime upgrade.

---

## v4.5.0

### Required: DB migration

`<flexContainer>` (ty=28) adds a table. Apply:

```bash
psql -U <db_user> -d mobius4 -f db/migrations/v4.5.0.sql
```

The change is backward compatible — existing resources are untouched.

Back up first:

```bash
pg_dump -U <db_user> -d mobius4 -F c -f mobius4_backup_$(date +%Y%m%d).dump
```

---

## v4.4.1

This release added Node 24 support. Node 22 remains supported
(`engines: { node: ">=22" }`), so no runtime change is forced — but if you *do*
move to Node 24, the problem below is the one you are most likely to hit.

<a id="utils-isregexp"></a>
### `TypeError: Utils.isRegExp is not a function` on Node 24

```
TypeError: Utils.isRegExp is not a function
    at _clone (node_modules/config/lib/config.js:1217:22)
    at Config.cloneDeep (node_modules/config/lib/config.js:1255:10)
    ...
Node.js v24.x
```

`config` 1.x calls `util.isRegExp`, which Node 24 removed, so the server cannot
start. v4.4.1 fixed this by moving to `config` 3.3.12.

Seeing it after upgrading means **the fix is in your source tree but an old
`config` is still installed**. The code is fine; `node_modules` is stale.

#### Identify the installed version from the stack trace

The offending call sits on a different line in each release, so the crash names
its own cause:

| Line of `Utils.isRegExp(parent)` | Installed version |
|---|---|
| 1217 | 1.31.0 |
| 1087 | 2.0.2 |
| 1008 | 3.3.11 |
| *(absent)* | **3.3.12+ — this is what you want** |

#### Diagnose

Both causes need the same fix, but they tell you different things about your
checkout:

```bash
git branch --show-current
node -e "console.log('required :', require('./package.json').dependencies.config)"
node -e "console.log('installed:', require('./node_modules/config/package.json').version)"
git status --short
```

- `required` is `^1.30.0` → **you are on a branch that predates v4.4.1.**
  `git pull` updates the branch you are on, not `master`, so a stale branch stays
  stale — and `npm install` then correctly installs the old `config` that
  branch's `package.json` asks for. This is the common case, and it is why the
  upgrade can look like it silently failed.
- `required` is `^3.3.12` but `installed` is `1.31.0` → the branch is right and
  the install did not take.
- `package.json` shows as modified → a local edit is overriding the pinned
  version.

#### Fix

Commit or stash any work in progress first — this changes branches.

```bash
git checkout master
git pull
rm -rf node_modules
npm ci
```

Use `npm ci`, not `npm install`: it installs exactly what `package-lock.json`
pins and rebuilds `node_modules` from scratch, which is what clears a
mismatched tree.

#### Verify

```bash
node -v                                                                        # v24.x
node -e "console.log(require('./node_modules/config/package.json').version)"    # 3.3.12
```

---

## v4.4.0

### Required: DB migration

Schema changes including a **destructive** one (the `cnt.cin_list` column is
dropped). Read the dedicated guide before running anything:

**[DB Migration Guide — v4.4.0](migration-v4.4.0.md)** — covers the dropped
column, a widened column, eight new indexes, step-by-step instructions, and the
rollback procedure.

---

## Adding to this document

When a release introduces something an upgrader must do — or a failure mode that
only bites people coming from an older version — add a section here rather than
burying it in the CHANGELOG. The CHANGELOG explains *what changed and why*; this
document is the actionable counterpart, and it is what the version-history table
in [README.md](../README.md) points at.

A good section states the symptom in the form the user will actually see it (an
exact error message, a specific failure), then the diagnosis, then the fix, then
how to confirm it worked.

## v4.22.5

Nothing required. No migration, no configuration change.

One behaviour changes on retrieval. A `<subscription>` created without
`notificationContentType` on a `<timeSeries>` with `notificationEventType` 8
("Report on missing data points") now stores and returns `nct: 5`, the default
`TS-0001` table 9.6.8-4 gives that event type. It previously returned `1`, a
value the same table marks n/a for it. Notifications were already being sent as
TimeSeries notifications, so nothing about what arrives at a notification target
changes — only what a RETRIEVE of the subscription reports.

Subscriptions created before this version keep the value stored at creation
time. If you have one and want the retrieved value corrected, recreate it, or
UPDATE it with `nct: 5` explicitly.

## v4.23.0

**Run `db/migrations/v4.23.0.sql`, and run it exactly once.**

```
psql -U <user> -d <database> -f db/migrations/v4.23.0.sql
```

`periodicInterval`, `periodicIntervalDelta` and `missingDataDetectTimer` on `<timeSeries>` are now
read as milliseconds. They were read as seconds up to v4.22.5. The migration multiplies the stored
values by 1000, so every existing `<timeSeries>` keeps the interval it was created with.

**Skip it and periods become a thousand times shorter.** A `<timeSeries>` created with
`pei: 300` — five minutes — would be read as 300 ms, and its missing-data sweep would declare a
gap roughly three times a second, filling `missingDataList` continuously.

**Run it twice and they become a million times longer.** Check before running:

```sql
SELECT ri, pei, peid, mdt FROM ts WHERE pei IS NOT NULL LIMIT 5;
```

Values that read as plausible second counts — single or double digits, or a few hundred — have not
been migrated. Values in the thousands already have.

### What changes for clients

A resource created with `pei: 300` now retrieves as `pei: 300000`. The interval is the same five
minutes; only the unit of the number has changed. Any client that hardcodes `periodicInterval`,
`periodicIntervalDelta` or `missingDataDetectTimer` when creating a `<timeSeries>` must multiply
its values by 1000.

If you set `default.timeSeries.mdt_default` or `default.timeSeries.peid_default` in
`config/local.json`, multiply those by 1000 as well. The shipped default moved from `60` to
`60000` — the same one minute.

## v4.24.0

Nothing required. No migration, and the one new setting is off by default, so an existing
deployment behaves exactly as it did.

To use subscription verification, put this in `config/local.json` and restart:

```json
{"cse": {"subscription_verification": true}}
```

Read "Turning on subscription verification" in `docs/how-to.md` first. The short version: with it
on, creating a `<subscription>` whose `notificationURI` names a oneM2M resource ID is refused
`5204` unless that target answers a verification NOTIFY with `2000`. Subscriptions whose
`notificationURI` is a plain `http://` or `mqtt://` URL are unaffected either way.

One behaviour changes whether or not you enable it. An incoming NOTIFY that carries
`verificationRequest` used to be answered `2000` without its payload being read; it is now checked
against the privileges the standard requires and may be answered `4101`, `5205` or `4000`. Ordinary
notifications are unaffected.

## v4.24.1

Nothing required. No migration, no configuration change.

One setting changes meaning. `cse.missing_data_sweep_interval_seconds` used to be how often the
missing-data sweep ran; it is now **the longest the sweep will sleep**. The sweep books each pass
from the data, so a gap is detected at `expected dataGenerationTime + missingDataDetectTimer`
whatever this is set to.

If you lowered it to make detection prompt — a common workaround, since the shipped 30 seconds made
a `<timeSeries>` with a `periodicInterval` of a few seconds look like detection was broken — you can
put it back. Lowering it no longer affects detection latency. What it still bounds is how long a
newly created or edited `<timeSeries>` can wait before the sweep notices it exists, so a very large
value delays that.

## v4.24.2

Nothing required. No migration, no configuration change.

If you are on v4.24.1, upgrade: that release fixed missing-data detection only for a
`<timeSeries>` created within the first quarter-second of the CSE starting. On a CSE that had been
running, detection was still late by up to `cse.missing_data_sweep_interval_seconds` — the same
symptom v4.24.1 was meant to fix.

## v4.24.3

Nothing required. No migration, no configuration change. Only deployments running with
`cse.subscription_verification` set are affected at all.

The Subscription Verification notification now carries `subscriptionReference`, naming the
`<subscription>` about to be created. `TS-0004` table 6.3.5.13-1 makes it mandatory on every
notification; without it, a receiver that validates the notification data type rejects the request,
and the subscription creation is then refused `5204`.

## v4.24.4

Nothing required. A `<subscription>` that sends `notificationContentType` as a JSON string
(`"nct": "3"`) is now accepted instead of being refused with a message that named a valid
combination as invalid. Sending it as a number, which is what oneM2M's JSON serialization calls
for, behaves exactly as before.

## v4.24.5

**Read this if any `notificationURI` in your deployment names a resource** (`Mobius/ae1`) rather
than a URL (`http://host/notify`). Nothing else changes.

Such a notification used to be posted to the target `<AE>`'s `pointOfAccess` with no path, so the
receiver saw a Notify whose `To` was `/`. `TS-0004:7.5.1.2.2` requires `To` to be the
`notificationURI`, and `TS-0009:6.2.2.1` carries it as the request-URI path — so the notification
now arrives at `<poa>/Mobius/ae1` instead of `<poa>/`.

A oneM2M receiver expects exactly that and reads its `To` from it. **A non-oneM2M endpoint
registered as an `<AE>`'s `pointOfAccess` will now see a path it did not see before**, and may
answer 404. If you have one, either give the `<subscription>` the endpoint's URL as its
`notificationURI` — a URL target is unchanged by this release — or make the endpoint accept the
path.

MQTT notifications now carry `to` in the primitive; they carried none before.

The rest is logging only.

To see the notifications this CSE sends, set `logging.level` to `debug` in `config/local.json` and
look for `notification primitive sent` — it carries the full message, the target, and the same
Request Identifier the receiver sees in `X-M2M-RI`.

Notifications that could not be delivered now warn, so they appear at the default level. Three
cases that previously left no trace at all: a `notificationURI` that is not a resolvable resource
ID, one naming a resource with no `pointOfAccess`, and one where no access point accepted the
notification. `docs/logging-guide.md` lists the fields.

## v4.25.0

**Run `db/migrations/v4.25.0.sql` before starting v4.25.0.**

```
psql -U <user> -d <database> -f db/migrations/v4.25.0.sql
```

It adds the `dcse` (`descendantCSEs`) column to the `csr` table. **Skip it and every request that
touches a `<remoteCSE>` fails** — creating, retrieving and updating one, and forwarding to another
CSE — because the code now reads that column. Existing rows get no value, which is what they
behaved as. The statement uses `IF NOT EXISTS`, so running it twice is harmless.

**Check `cse.poa` (Docker: `CSE_POA`) before upgrading.** Every entry must now be a URL with a
scheme and a host — `http://192.0.2.10:7599`, not `192.0.2.10:7599`. A deployment carrying a value
without a scheme, or an empty list, **will not start**; the log says which value and why. The
accepted schemes are `http`, `https`, `mqtt`, `mqtts`, `coap`, `coaps`, `ws`, `wss`.

**Expect the `<CSEBase>` to change on first start.** Its `pointOfAccess`,
`supportedReleaseVersions` and `contentSerialization` are now set from `cse.poa`, `cse.versions`
and `cse.serializations` at every start, and its `supportedResourceType` from the types this
version implements — a `<CSEBase>` created before v4.5.0 gains `28` (`<flexContainer>`).
`cse.supported_resource_types` is no longer read; if your `config/local.json` sets it, delete it
(the CSE starts anyway and warns). A deployment whose configuration changed since the
`<CSEBase>` was created sees the new values — that is the point. Changes are logged at info with
the previous value. If you edited those attributes in the database by hand, the configuration
overwrites them.

### What changes for clients

- A CSE registering with `descendantCSEs` (`dcse`) is accepted; it used to be refused `4000`.
- `contentSerialization` sent as a media type (`application/json` and so on) is stored and
  returned in the short form (`json`). An unknown value is refused `4000` with a message naming it.
- Requests addressed to a CSE that is a descendant of a registered CSE are forwarded instead of
  answered `4004`.
- **MN-CSE and ASN-CSE deployments** (`cse_type` 2 or 3) now send their registrar an UPDATE of their
  own `<remoteCSE>` whenever a CSE registers with them or goes away, and send requests for CSEs they
  do not know up to the registrar. A registrar that refuses the UPDATE only produces a warning in
  this CSE's log.

## v4.25.1

Nothing required. Two access-control decisions change:

- An Update that sets `accessControlPolicyIDs` on a resource that had none now succeeds for the
  resource's creator (`2004`) and is refused for anyone else (`4103`). It used to fail with `5000`
  for everyone but the administrator.
- If `accessControlPolicyIDs` lists an `<accessControlPolicy>` that has since been deleted, the
  remaining policies still decide. A request one of them grants used to be refused `4103`.

## v4.25.2

Nothing required. No migration, no mandatory configuration change. Two things look different:

- A notification target that is down is logged once per streak (with periodic summaries) instead
  of once per notification with the full HTTP client error, and after three consecutive connection
  failures it is temporarily suspended (see
[docs/how-to.md](how-to.md#what-happens-when-a-notification-target-is-down) for what that means
for a deployment with a target that is actually down).
- A notification addressed to an `<AE>` whose first `pointOfAccess` is down now reaches the next
  one in the list. It used to be lost.

New optional config block, `cse.notification_target_health` in `config/local.json` — omit it
entirely and these defaults apply:

```json
{"cse": {"notification_target_health": {
  "suspend_after_failures": 3, "suspend_initial_seconds": 30,
  "suspend_max_seconds": 600, "log_summary_interval_seconds": 300
}}}
```

New script, `npm run notification-targets`, for finding and optionally deleting `<subscription>`s
whose notification target is unreachable. Nothing to run as part of the upgrade itself — it is an
operator tool, used when you choose to.
