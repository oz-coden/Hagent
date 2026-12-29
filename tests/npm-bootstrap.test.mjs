import assert from "node:assert/strict";
import test from "node:test";
import { deliver } from "../scripts/npm-release.mjs";
import {
  configure,
  registrations,
  registrationStatus,
  repository,
  reservation,
  workflow,
} from "../scripts/npm-registration.mjs";

const tag = "v0.2.18";
const targets = registrations(tag);
const [a, b] = targets;
const reserved = (name) => ({
  name,
  "dist-tags": { latest: "0.0.0-stage" },
  versions: { "0.0.0-stage": {} },
});
const publisher = {
  type: "github",
  repository,
  file: workflow,
  permissions: ["createPackage", "createStagedPackage"],
};
const pending = (packageName) => ({
  packageName,
  version: reservation,
  tag: "bootstrap",
});

test("only reviewed names, versions and archives can publish over npm placeholders", async () => {
  assert.deepEqual(
    targets.map((p) => p.name),
    ["@hagent/mcp-client", "@hagent/tool-files"],
  );
  const sent = [];
  await deliver(targets, "publish", reserved, (p) => sent.push(p), tag);
  assert.deepEqual(sent, targets);
  for (const [pack, read, release] of [
    [a, reserved, "v0.2.19"],
    [a, () => null, tag],
    [a, () => reserved(b.name), tag],
    [a, (name) => ({ ...reserved(name), versions: {} }), tag],
    [
      a,
      (name) => ({ ...reserved(name), "dist-tags": { latest: "0.0.0" } }),
      tag,
    ],
    [
      a,
      (name) => ({
        ...reserved(name),
        versions: { "0.0.0-stage": {}, "0.0.1": {} },
      }),
      tag,
    ],
    [{ ...a, version: "0.1.1" }, reserved, tag],
    [{ ...a, name: "@hagent/core" }, reserved, tag],
    [{ ...a, integrity: "changed" }, reserved, tag],
  ]) {
    await assert.rejects(
      deliver([b, pack], "publish", read, assert.fail, release),
      /Stage and approve/,
    );
  }
});

test("preview distinguishes missing names, reservations and the exact published release", () => {
  assert.equal(registrationStatus(a, null), "missing");
  assert.equal(registrationStatus(a, reserved(a.name)), "reserved");
  const visible = {
    name: a.name,
    "dist-tags": { latest: a.version },
    versions: { [a.version]: { dist: { integrity: a.integrity } } },
  };
  assert.equal(registrationStatus(a, visible), "published");
  for (const changed of [
    { name: b.name },
    { integrity: "wrong" },
    { version: "0.1.1" },
  ])
    assert.throws(
      () => registrationStatus({ ...a, ...changed }, visible),
      /Unexpected/,
    );
});

function operator() {
  const stages = new Map(),
    publishers = new Map(),
    changes = [];
  return {
    stages,
    publishers,
    changes,
    cli: {
      stages: (name) => stages.get(name) ?? [],
      publishers: (name) => publishers.get(name) ?? [],
      reserve(name) {
        changes.push(["reserve", name]);
        stages.set(name, [pending(name)]);
      },
      trust(name) {
        changes.push(["trust", name]);
        publishers.set(name, [publisher]);
      },
    },
  };
}
const entries = targets.map((p) => ({ ...p, status: "missing" }));

test("registration resumes after interruption and stale public metadata without duplicate writes", async () => {
  const { changes, cli } = operator();
  await assert.rejects(
    configure(entries, {
      ...cli,
      trust(name) {
        cli.trust(name);
        throw Error("interrupted");
      },
    }),
    /interrupted/,
  );
  assert.deepEqual(changes, [
    ["reserve", a.name],
    ["reserve", b.name],
    ["trust", a.name],
  ]);
  await configure(entries, cli);
  await configure(
    entries.map((p) => ({ ...p, status: "reserved" })),
    cli,
  );
  assert.deepEqual(changes, [
    ["reserve", a.name],
    ["reserve", b.name],
    ["trust", a.name],
    ["trust", b.name],
  ]);
  await configure(
    entries.map((p) => ({ ...p, status: "published" })),
    {},
  );
});

test("all existing stages and grants are checked before reserving another name", async () => {
  const secondReserved = [entries[0], { ...entries[1], status: "reserved" }];
  for (const conflict of [
    [],
    [pending(a.name)],
    [{ ...pending(b.name), version: "0.1.0" }],
    [{ ...pending(b.name), tag: "latest" }],
    [pending(b.name), pending(b.name)],
  ]) {
    const { stages, changes, cli } = operator();
    stages.set(b.name, conflict);
    await assert.rejects(configure(secondReserved, cli), /bootstrap|stage/);
    assert.deepEqual(changes, []);
  }
  for (const wrong of [
    { repository: "example/other" },
    { type: "gitlab" },
    { file: "other.yml" },
    { environment: "other" },
    { permissions: ["createStagedPackage"] },
    { permissions: ["createPackage", "updateDistTag"] },
  ]) {
    const { stages, publishers, changes, cli } = operator();
    stages.set(b.name, [pending(b.name)]);
    publishers.set(b.name, [{ ...publisher, ...wrong }]);
    await assert.rejects(configure(secondReserved, cli), /Review/);
    assert.deepEqual(changes, []);
  }
});

test("no publisher grant for an unconfirmed stage and no success until a grant is visible", async () => {
  const { cli, changes } = operator();
  await assert.rejects(
    configure(entries, { ...cli, reserve() {} }),
    /Reservation not visible/,
  );
  assert.deepEqual(changes, []);
  await assert.rejects(
    configure(entries, { ...cli, trust() {} }),
    /Publisher not visible/,
  );
  assert.deepEqual(changes, [
    ["reserve", a.name],
    ["reserve", b.name],
  ]);
});

test("publisher inspection reads only completed trust records and ignores interactive prompts", async (t) => {
  const { listPublishers } = await import("../scripts/bootstrap-npm.mjs");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "hagent-publisher-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = join(dir, "fixture.mjs");
  const inspect = () =>
    listPublishers(fixture, dir, a.name, "http://127.0.0.1/");
  const flush = 'process.emit("output","flush",{json:true});';
  await writeFile(
    fixture,
    'process.emit("output","buffer","synthetic prompt");' + flush,
  );
  assert.deepEqual(await inspect(), []);
  await writeFile(
    fixture,
    'process.emit("output","standard",JSON.stringify(' +
      JSON.stringify({ ...publisher, id: "unused" }) +
      "));" +
      flush,
  );
  assert.deepEqual(await inspect(), [publisher]);
  await writeFile(
    fixture,
    'process.emit("output","flush",{json:true,jsonError:true});',
  );
  await assert.rejects(inspect(), /Could not verify/);
});

test("v0.2.20 permits only the reviewed moderation archive over a reservation", async () => {
  const release = "v0.2.20";
  const packs = registrations(release);
  assert.deepEqual(packs.map(({ name, version }) => [name, version]), [
    ["@hagent/moderation", "0.1.0"],
  ]);
  const sent = [];
  await deliver(packs, "publish", reserved, (p) => sent.push(p), release);
  assert.deepEqual(sent, packs);
  for (const [candidate, version] of [
    [{ ...packs[0], integrity: "changed" }, release],
    [packs[0], "v0.2.21"],
    [a, release],
  ]) {
    await assert.rejects(
      deliver([candidate], "publish", reserved, assert.fail, version),
      /Stage and approve/,
    );
  }
});
