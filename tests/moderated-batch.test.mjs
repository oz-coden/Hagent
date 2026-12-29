import assert from "node:assert/strict";
import test from "node:test";
import { moderatedBatch } from "../examples/moderated-batch.mjs";

function example(...verdicts) {
  const calls = [];
  const api = moderatedBatch({
    apiKey: "mock",
    async fetch(url, init) {
      const path = new URL(url).pathname;
      calls.push(path);
      switch (path) {
        case "/v1/moderations": {
          const flagged = verdicts.shift();
          if (flagged === undefined) return new Response(null, { status: 503 });
          return Response.json({
            results: [
              {
                flagged,
                categories: { test: flagged },
                category_scores: { test: Number(flagged) },
              },
            ],
          });
        }
        case "/v1/files":
          assert.equal(init.body.get("purpose"), "batch");
          return Response.json({ id: "file-input" });
        case "/v1/batches/batch_1":
          return Response.json({
            id: "batch_1",
            endpoint: "/v1/responses",
            input_file_id: "file-input",
            output_file_id: "file-output",
            status: "completed",
          });
        case "/v1/files/file-output/content":
          return new Response(
            ["q-2", "q-1"]
              .map((custom_id) =>
                JSON.stringify({
                  custom_id,
                  response: {
                    status_code: 200,
                    body: {
                      status: "completed",
                      output: [
                        {
                          type: "message",
                          content: [
                            {
                              type: "output_text",
                              text: "answer-" + custom_id,
                            },
                          ],
                        },
                      ],
                    },
                  },
                }),
              )
              .join("\n"),
          );
        default:
          throw new Error("Unexpected path");
      }
    },
  });
  return { api, calls };
}

test("moderated example uploads only when every input passes, never auto-starts", async () => {
  const signal = new AbortController().signal;
  for (const verdicts of [[false, true], [false]]) {
    const { api, calls } = example(...verdicts);
    await assert.rejects(api.upload("model", signal), /blocked|unavailable/);
    assert.deepEqual(calls, ["/v1/moderations", "/v1/moderations"]);
  }
  const { api, calls } = example(false, false);
  assert.equal(await api.upload("demo", signal), "file-input");
  assert.deepEqual(calls, ["/v1/moderations", "/v1/moderations", "/v1/files"]);
});

test("moderated example checks file association and never emits an unchecked answer", async () => {
  const signal = new AbortController().signal;
  const { api, calls } = example(true, false);
  await assert.rejects(
    Array.fromAsync(api.read("batch_1", "file-other", signal)),
    /Unexpected/,
  );
  assert.deepEqual(calls, ["/v1/batches/batch_1"]);
  assert.deepEqual(
    await Array.fromAsync(api.read("batch_1", "file-input", signal)),
    [
      { customId: "q-2", status: "blocked" },
      { customId: "q-1", status: "allowed", text: "answer-q-1" },
    ],
  );
  await assert.rejects(
    api.read("batch_1", "file-input", signal).next(),
    /unavailable/,
  );
});
