// Single trusted operator. Supply a Provider and a database path from the host.
import { serveWeb } from "@hargeness/interface-web";
import { sqlite } from "@hargeness/storage-sqlite";
import { accounting } from "@hargeness/accounting";
import { memory, memoryTools } from "@hargeness/memory";

export async function start({ path, provider, model, price }) {
  const db = sqlite(path);
  try {
    const ledger = accounting(db.table("charges"));
    const notes = memory({ scope: "operator" }, db.table("notes"));
    const web = await serveWeb({
      store: db.table("conversations"),
      onError: console.error,
      agent({ conversationId, taskId }) {
        return {
          model,
          tools: memoryTools(notes, ["search", "save"]),
          provider: ledger.wrap(provider, () => ({
            limits: [
              { key: "operator" },
              {
                key: "day:" + new Date().toISOString().slice(0, 10),
                calls: 100,
              },
              { key: "conversation:" + conversationId },
              { key: "task:" + taskId, calls: 10 },
            ],
            price,
          })),
        };
      },
    });
    return {
      url: web.url,
      ledger,
      notes,
      async close() {
        await web.close();
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
