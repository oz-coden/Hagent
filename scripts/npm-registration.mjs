import assert from "node:assert/strict";

export const registry = "https://registry.npmjs.org/";
export const repository = "oz-coden/Hagent";
export const workflow = "npm-publish.yml";
export const reservation = "0.0.0-bootstrap.0";
const placeholder = "0.0.0-stage";

// Only reviewed first releases may publish over an npm name reservation.
// An absent package or a version bump alone never opts a package in.
export function registrations(tag) {
  if (tag === "v0.2.20") {
    return [
      {
        name: "@hagent/moderation",
        version: "0.1.0",
        integrity:
          "sha512-342PcAQMar8ixPt278nzFwHmuJPXgFKDNJZspo4HH9ot2BeL6vZzkV5Nm6+Y/9RmN45e7/RkfkBUJOQGyVLrzA==",
      },
    ];
  }
  if (tag !== "v0.2.18") return [];
  return [
    {
      name: "@hagent/mcp-client",
      version: "0.1.0",
      integrity:
        "sha512-h3vuUDEbGXjcIf/GLJ4F1rmDBQaTbyJiZ0X8Ap4qHiRKZMbPZvDpLNwFEt5rVM0XhYkkMCSkQGF91mh+Kka7HQ==",
    },
    {
      name: "@hagent/tool-files",
      version: "0.1.0",
      integrity:
        "sha512-JJn55YuylQXf3OOdlo2EZoamBTHNl8rEo9uylbU0tFvmMPTLug3FXksD9I9kDcJtPrUSiCaBLrfhzMeXGTH54Q==",
    },
  ];
}

function isPlaceholder(name, data) {
  return (
    data?.name === name &&
    Object.keys(data.versions ?? {}).length === 1 &&
    Object.hasOwn(data.versions, placeholder) &&
    Object.values(data["dist-tags"] ?? {}).every(
      (version) => version === placeholder,
    )
  );
}

export function reservedForRelease(tag, pack, data) {
  return (
    registrations(tag).some(
      (p) =>
        p.name === pack.name &&
        p.version === pack.version &&
        p.integrity === pack.integrity,
    ) && isPlaceholder(pack.name, data)
  );
}

export function registrationStatus(pack, data) {
  if (data === null) return "missing";
  if (isPlaceholder(pack.name, data)) return "reserved";
  if (
    data.name === pack.name &&
    data["dist-tags"]?.latest === pack.version &&
    data.versions?.[pack.version]?.dist?.integrity === pack.integrity
  )
    return "published";
  throw Error("Unexpected npm version or archive for " + pack.name);
}

function pending(name, stages) {
  assert(
    Array.isArray(stages) && stages.length <= 1,
    "Check pending stages for " + name,
  );
  if (!stages.length) return false;
  const stage = stages[0];
  assert(
    stage?.packageName === name &&
      stage.version === reservation &&
      stage.tag === "bootstrap",
    "Conflicting stage for " + name,
  );
  return true;
}

function trusted(name, records) {
  assert(Array.isArray(records));
  if (!records.length) return false;
  const entry = records[0];
  assert(
    records.length === 1 &&
      entry?.type === "github" &&
      entry.repository === repository &&
      entry.file === workflow &&
      !entry.environment &&
      Array.isArray(entry.permissions) &&
      entry.permissions.includes("createPackage") &&
      entry.permissions.every(
        (p) => p === "createPackage" || p === "createStagedPackage",
      ),
    "Review the existing trusted publisher for " +
      name +
      ". No permissions were replaced.",
  );
  return true;
}

// A failed request can have taken effect. Never retry a write automatically.
export async function configure(entries, cli) {
  const reserve = [],
    setup = [];
  for (const { name, status } of entries) {
    if (status === "published") continue;
    const staged = pending(name, await cli.stages(name));
    if (status === "missing" && !staged) reserve.push(name);
    else {
      assert(staged, "Cannot verify a pending bootstrap for " + name);
      if (trusted(name, await cli.publishers(name))) continue;
    }
    setup.push(name);
  }
  for (const name of reserve) {
    await cli.reserve(name);
  }
  for (const name of setup) {
    assert(
      pending(name, await cli.stages(name)),
      "Reservation not visible. Rerun to verify " + name,
    );
    if (!trusted(name, await cli.publishers(name))) {
      await cli.trust(name);
      assert(
        trusted(name, await cli.publishers(name)),
        "Publisher not visible. Rerun to verify " + name,
      );
    }
  }
}
