// These paths and commands belong to the operator, never to the model.
import { readFile } from "node:fs/promises";

async function serverConfig(path) {
  try {
    const {
      namespace,
      allow,
      transport,
      protocol,
      timeoutMs,
      maxPages,
      messageBytes,
      catalogBytes,
      resultBytes,
    } = JSON.parse(await readFile(path, "utf8"));
    if (
      !transport ||
      typeof namespace !== "string" ||
      !namespace ||
      !Array.isArray(allow) ||
      !allow.length
    )
      throw Error();
    return {
      selection: { namespace, allow },
      connection: {
        transport,
        protocol,
        timeoutMs,
        maxPages,
        messageBytes,
        catalogBytes,
        resultBytes,
      },
    };
  } catch {
    throw Error(
      "Expected a trusted --mcp JSON file with transport, namespace and a non-empty allow list",
    );
  }
}

export async function withExtensions(values, base, signal, run) {
  const tools = [...base],
    sessions = [];
  try {
    if (values.files !== undefined) {
      const { fileTools, readOperations, writeOperations } =
        await import("@hagent/tool-files");
      const writable = values["write-files"];
      tools.push(
        ...(await fileTools({
          root: values.files,
          operations: writable
            ? [...readOperations, ...writeOperations]
            : readOperations,
        })),
      );
      if (writable)
        console.error(
          "[files] ファイルの作成と編集を許可 " + JSON.stringify(values.files),
        );
    } else if (values["write-files"])
      throw Error("--write-files requires --files");
    for (const path of values.mcp ?? []) {
      const { selection, connection } = await serverConfig(path);
      const { connectMcp } = await import("@hagent/mcp-client");
      const session = await connectMcp({ ...connection, signal });
      sessions.push(session);
      tools.push(...session.tools(selection));
    }
    if (new Set(tools.map((tool) => tool.name)).size !== tools.length)
      throw Error("Duplicate tool name");
    return await run(tools);
  } finally {
    await Promise.allSettled(sessions.map((session) => session.close()));
  }
}
