// Run one step at a time. Upload and read send text to the moderation service.
import { pathToFileURL } from "node:url";
import { openaiBatch, openaiBatchFile } from "@hagent/provider-openai";
import { openaiModeration } from "@hagent/moderation";

const requests = [
  { customId: "q-1", input: "何日くらいで届きますか？" },
  { customId: "q-2", input: "サイズ交換はできますか？" },
];

// Only the host supplies instructions, model, and identifiers.
export function moderatedBatch({ apiKey, fetch }) {
  const batch = openaiBatch({ apiKey, fetch });
  const classify = openaiModeration({ apiKey, fetch });

  return {
    async upload(model, signal) {
      const input = {
        model,
        instructions:
          "問い合わせを「配送」「返品」「その他」に分類してください。",
        maxOutputTokens: 128,
        requests,
      };
      openaiBatchFile(input);
      for (const { input: text } of requests) {
        const check = await classify(text, { stage: "input", signal });
        if (check.flagged) throw new Error("Input blocked");
      }
      // A blocked or unavailable check stops the entire upload.
      return batch.upload(input, signal);
    },
    create: batch.create,
    recover: batch.recover,
    async *read(batchId, fileId, signal) {
      const job = await batch.retrieve(batchId, signal);
      if (job.inputFileId !== fileId) throw new Error("Unexpected input file");
      const expected = new Set(requests.map((row) => row.customId));
      for await (const item of batch.results(batchId, signal)) {
        const { customId } = item;
        if (!expected.delete(customId)) throw new Error("Unexpected result ID");
        if (!item.ok) {
          yield { customId, status: "failed" };
          continue;
        }
        const check = await classify(item.text, { stage: "output", signal });
        yield check.flagged
          ? { customId, status: "blocked" }
          : { customId, status: "allowed", text: item.text };
      }
      for (const customId of expected) yield { customId, status: "missing" };
    },
  };
}

async function main([action, fileId, batchId]) {
  const api = moderatedBatch({ apiKey: process.env.OPENAI_API_KEY });
  const signal = AbortSignal.timeout(120_000);
  switch (action) {
    case "upload":
      console.log(await api.upload(process.env.MODEL, signal));
      break;
    case "create":
      console.log((await api.create(fileId, signal)).id);
      break;
    case "recover": {
      const result = await api.recover(fileId, signal);
      console.log(result.status === "found" ? result.job.id : result.status);
      break;
    }
    case "read":
      if (!fileId || !batchId) throw new Error("Missing file or batch ID");
      for await (const row of api.read(batchId, fileId, signal))
        console.log(row.customId, row.status);
      break;
    default:
      throw new Error("Expected upload, create, recover or read");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv.slice(2));
