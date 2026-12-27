// Preload in the npm 11.21.3 "trust list --json" child only. Leave both
// terminals attached for npm's browser/2FA flow. Do not collect prompts.
if (
  process.send &&
  process.argv[2] === "trust" &&
  process.argv[3] === "list" &&
  process.argv.includes("--json")
) {
  const records = [];
  process.on("output", (level, payload) => {
    if (level === "standard" && payload) {
      const { type, repository, file, environment, permissions } =
        JSON.parse(payload);
      records.push({ type, repository, file, environment, permissions });
    }
    // npm emits no standard record for an empty list. Require a successful
    // JSON flush instead of interpreting missing output as a grant to write.
    if (level === "flush" && payload?.json && !payload.jsonError)
      process.send(records);
  });
}
