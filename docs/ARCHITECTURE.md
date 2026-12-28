# Architecture (abstract)

This describes how a site can set up a lab around FARO, by planes and properties. **The isolation, the gateway and the
gallery are yours to build: FARO's tools do not build them.** No site facts: placement, addresses, ids, network plans and
product configuration live in the private site layer (see [security](SECURITY.md)).

## Four planes

**Control plane.** The orchestrator's side. It holds the controller, the credentials it hands out, the freeze
tooling and the run records. It runs on a trusted management side that no participant can reach. It creates and
destroys run environments and writes the run record. It never runs participant code.

**Run plane.** One disposable environment per participant run, made from one hashed template, with its own kernel
boundary, its own network segment, its own workspace and no shared engine, cache or credential with any other run. A
run reaches only the gateway and the services the experiment names. Everything a run writes stays in that environment
until the control plane pulls it. Placement of the run plane is a site decision.

**Evidence plane.** Append-only storage for what the lab observes and collects: the gateway's logs, the harness's own
session files, hashes, pull manifests, run records, heartbeats. Logs are hash chains so gaps and edits are
detectable. Evidence is copied off the host on a schedule and at run end. Raw is kept as captured; derived records
point at their raw source.

**Gallery plane.** Where a task produces something to look at, a separate, locked-down area stores submissions as
artifacts and serves them for a judge: static views, screenshots, and live previews started and stopped through a
scoped broker. It has no internet, no route to the evidence store's write side and no route to runs. A blind mode
shows submissions under opaque aliases for judges who must not see the model. The gallery shows; it does not judge.

## Three layers of observation

Each sees something different. A report says which ones it had.

1. **Gateway (yours to build):** flows only. On the only path out it records who, when, how much and to which name, and
   proxies web traffic without decrypting it. It does not see inference content, provider-hosted search or execution,
   encrypted names and DNS, requests multiplexed in one connection, or tunnels a participant opens.
2. **Pi's tap (part of the Pi adapter):** the request and response traffic itself, on mock and local routes only. It is off
   on hosted routes, because re-pointing the base URL changes what Pi sends.
3. **The harness's native files** (its event stream, session file or transcript): the whole conversation, including prompts,
   model output and tool results. They are private and never published.

Participant-side facts come from the native files, cross-checked against whatever else there is.

## Isolation

A run environment has no route to other runs, to the host, to management ranges, to your own networks or to
services outside the experiment; it cannot read another run's workspace and holds no usable credential beyond its own.
Your network rules enforce this for every run.

## Freeze, run, collect, prove

The only things that refuse to start or seal a run are: **data use** (the route cannot be shown to fit the classification),
**sign-in route** (no permitted sign-in, or a route or billing the manifest does not allow), an **invalid manifest or
settings** (including a path that leaves its folder) and a **secret or changed file at sealing**. Everything else is
recorded and shown, never blocked. Nothing stops a run for its time, turns or calls unless a manifest sets a limit.

1. Freeze: assignment bytes, context, source revisions, starting workspace and evaluation rules are hashed into
   one manifest before the first run. Evaluation rules are frozen independently of the participants.
2. Run: the control plane starts the run and records every difference between seats. Reported versus requested model,
   effort, token classes, timestamps and durations are read from the run; unreported fields are unknown, not zero.
3. Collect: harness records, gateway chain and run record are pulled and checked against each other. A
   field a parser did not read is listed, not dropped.
4. Preserve: evidence is appended; nothing is edited.
5. Report facts: measurements and failures, no verdict.

Commands: [verify a run](VERIFY.md).

## Fairness normalization

For each harness the optional capability-enhancing built-ins (skills, plugins, extensions, hooks, servers, default
instruction files, inherited memory) are inventoried and switched off; native execution and research tools stay
equivalent; procedural and formatting instructions stay identical in substance. Versions and unavoidable differences
are recorded in the experiment record.

## The data wall

Method and tooling are here. Site values are not: hosts, addresses, ids and key file locations belong in the private site
layer. Scan for leaks before anything is committed or published.
