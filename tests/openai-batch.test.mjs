import assert from "node:assert/strict";
import test from "node:test";
import { openaiBatch, openaiBatchFile } from "@hagent/provider-openai";

const input = {
  model: "demo",
  instructions: "Short answer",
  maxOutputTokens: 128,
  requests: [
    { customId: "a", input: "a\n東京" },
    { customId: "b", input: "b" },
  ],
};
const job = {
  id: "batch_123",
  input_file_id: "file-1",
  endpoint: "/v1/responses",
  status: "completed",
  output_file_id: "file-2",
  error_file_id: "file-3",
  request_counts: { total: 2, completed: 1, failed: 1 },
};
const success = {
  custom_id: "b",
  error: null,
  response: {
    status_code: 200,
    body: {
      status: "completed",
      usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
      output: [
        { type: "reasoning" },
        { type: "message", content: [{ type: "output_text", text: "日本語" }] },
      ],
    },
  },
};
const expired = {
  custom_id: "a",
  response: null,
  error: { code: "batch_expired", message: "private" },
};

function mock(...replies) {
  const calls = [];
  const api = openaiBatch({
    apiKey: "stub",
    fetch: async (url, init) => {
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.get("authorization"), "Bearer stub");
      assert.ok(url.startsWith("https://api.openai.com/v1/"));
      calls.push({ path: url.split("/v1/")[1], ...init });
      const next = replies.shift();
      assert.notEqual(next, undefined, "Unexpected request");
      return next instanceof Response ? next : Response.json(next);
    },
  });
  return { api, calls };
}

test("prepare JSONL offline and split upload from paid creation", async () => {
  const file = openaiBatchFile(input);
  const lines = (await file.text()).trimEnd().split("\n").map(JSON.parse);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], {
    method: "POST",
    url: "/v1/responses",
    custom_id: "a",
    body: {
      model: "demo",
      instructions: "Short answer",
      max_output_tokens: 128,
      input: "a\n東京",
      store: false,
    },
  });
  const { api, calls } = mock(
    { id: "file-1" },
    { ...job, status: "validating" },
  );
  const fileId = await api.upload(input);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "files");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].body.get("purpose"), "batch");
  assert.equal(calls[0].headers.has("content-type"), false);
  const upload = calls[0].body.get("file");
  assert.equal(upload.name, "batch.jsonl");
  assert.equal(await upload.text(), await file.text());
  assert.equal((await api.create(fileId)).status, "validating");
  assert.equal(calls[1].path, "batches");
  assert.equal(calls[1].method, "POST");
  assert.deepEqual(JSON.parse(calls[1].body), {
    input_file_id: fileId,
    completion_window: "24h",
    endpoint: "/v1/responses",
  });
});

test("invalid input and cancellation before send never reach the network", async () => {
  const { api, calls } = mock();
  for (const override of [
    { requests: [] },
    { requests: Array(50001) },
    { model: " " },
    { requests: [input.requests[0], input.requests[0]] },
    { requests: [{ customId: " ", input: "x" }] },
    { requests: [{ customId: "x", input: "" }] },
    { maxOutputTokens: 0 },
    { maxOutputTokens: 2.5 },
  ])
    await assert.rejects(api.upload({ ...input, ...override }));
  await assert.rejects(api.create("file-1?x"), /Invalid/);
  await assert.rejects(api.retrieve("batch_1/../../files"), /Invalid/);
  await assert.rejects(api.cancel("file-1"), /Invalid/);
  await assert.rejects(api.upload(input, AbortSignal.abort()), {
    name: "AbortError",
  });
  assert.equal(calls.length, 0);
});

test("inspect status, retrieve validation errors and request cancellation without polling", async () => {
  const { api, calls } = mock(
    { ...job, status: "in_progress" },
    { ...job, status: "in_progress" },
    { ...job, status: "cancelling" },
    {
      ...job,
      status: "failed",
      errors: { data: [{ line: 1, code: "invalid", message: "private" }] },
    },
  );
  const active = await api.retrieve(job.id);
  assert.deepEqual(active.counts, job.request_counts);
  assert.equal((await api.cancel(job.id)).status, "cancelling");
  assert.deepEqual((await api.retrieve(job.id)).errors, [
    { code: "invalid", line: 1 },
  ]);
  assert.deepEqual(
    calls.map((c) => [c.method ?? "GET", c.path]),
    [
      ["GET", "batches/batch_123"],
      ["GET", "batches/batch_123"],
      ["POST", "batches/batch_123/cancel"],
      ["GET", "batches/batch_123"],
    ],
  );
});

for (const status of ["completed", "expired", "cancelled"]) {
  test("join output and error files by customId for " + status, async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(success) + "\r\n");
    const output = new Response(
      new ReadableStream({
        start(c) {
          for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
          c.close();
        },
      }),
    );
    const { api, calls } = mock(
      { ...job, status },
      output,
      new Response(JSON.stringify(expired)),
    );
    const items = await Array.fromAsync(api.results(job.id));
    assert.deepEqual(
      items.map((i) => i.customId),
      ["b", "a"],
    );
    assert.equal(items[0].text, "日本語");
    assert.equal(items[0].usage.totalTokens, 7);
    assert.deepEqual(items[1], {
      customId: "a",
      ok: false,
      statusCode: null,
      code: "batch_expired",
    });
    assert.deepEqual(
      calls.map((c) => c.path),
      ["batches/batch_123", "files/file-2/content", "files/file-3/content"],
    );
  });
}

test("refusal, incomplete output and HTTP failures never expose partial text", async () => {
  const items = [
    {
      custom_id: "1",
      response: {
        status_code: 400,
        body: { error: { code: "bad_request", message: "private" } },
      },
    },
    {
      custom_id: "2",
      response: {
        status_code: 200,
        body: { ...success.response.body, status: "incomplete" },
      },
    },
    {
      custom_id: "3",
      response: {
        status_code: 200,
        body: {
          ...success.response.body,
          output: [
            ...success.response.body.output,
            { type: "message", content: [{ type: "refusal", refusal: "no" }] },
          ],
        },
      },
    },
  ];
  const { api } = mock(
    {
      ...job,
      output_file_id: null,
      request_counts: { total: 3, failed: 1, completed: 2 },
    },
    new Response(items.map((i) => JSON.stringify(i)).join("\n")),
  );
  const results = await Array.fromAsync(api.results(job.id));
  assert.deepEqual(
    results.map((r) => r.code),
    ["bad_request", "incomplete", "refusal"],
  );
  assert.ok(results.every((r) => !r.ok && !("text" in r)));
  assert.equal(results[1].usage.totalTokens, 7);
});

test("reject malformed or incomplete files and duplicate IDs across files", async () => {
  for (const [first, second, reason] of [
    [JSON.stringify(success), JSON.stringify(success), /Duplicate/],
    ["{private", "", /Invalid model JSON/],
    [JSON.stringify(success), "", /Missing batch results/],
    ["{}", "", /non-empty/],
  ]) {
    const { api } = mock(job, new Response(first), new Response(second));
    await assert.rejects(Array.fromAsync(api.results(job.id)), reason);
  }
});

test("no file reads on invalid, failed or unfinished jobs", async () => {
  for (const change of [
    { status: "cancelling" },
    { status: "failed" },
    { status: "unknown" },
    { endpoint: "/v1/embeddings" },
    { id: "batch_other" },
    { output_file_id: "file-x/../../secret" },
  ]) {
    const { api, calls } = mock({ ...job, ...change });
    await assert.rejects(Array.fromAsync(api.results(job.id)));
    assert.equal(calls.length, 1);
  }
});

test("HTTP errors do not retry creation or include the response body", async () => {
  const { api, calls } = mock(new Response("private", { status: 429 }));
  await assert.rejects(api.create("file-1"), {
    message: "OpenAI Batch HTTP 429",
  });
  assert.equal(calls.length, 1);
  await assert.rejects(mock(job).api.create("file-other"), /mismatch/);
});

test("iteration can stop after one row without requesting other files", async () => {
  const { api, calls } = mock(
    job,
    new Response(JSON.stringify(success) + "\n{bad"),
  );
  for await (const item of api.results(job.id)) {
    assert.equal(item.text, "日本語");
    break;
  }
  assert.equal(calls.length, 2);
});

test("an aborted download does not return buffered remaining rows", async () => {
  const controller = new AbortController();
  const { api } = mock(
    job,
    new Response(
      [success, expired].map((i) => JSON.stringify(i)).join("\n") + "\n",
    ),
  );
  const rows = api.results(job.id, controller.signal);
  assert.equal((await rows.next()).value.customId, "b");
  controller.abort();
  await assert.rejects(rows.next(), { name: "AbortError" });
});

test("cancel checks identity, endpoint and optional file before any write", async () => {
  for (const change of [
    { id: "batch_wrong" },
    { endpoint: "/v1/embeddings" },
    { input_file_id: "file-other" },
    { status: "unknown" },
  ]) {
    const { api, calls } = mock({ ...job, status: "in_progress", ...change });
    await assert.rejects(
      api.cancel({ id: job.id, inputFileId: job.input_file_id }),
    );
    assert.deepEqual(
      calls.map((c) => c.method ?? "GET"),
      ["GET"],
    );
  }
  const { api, calls } = mock(new Response(null, { status: 403 }));
  await assert.rejects(api.cancel(job.id), /403/);
  assert.equal(calls.length, 1);
});

test("cancel skips inactive jobs and checks the identity after the request", async () => {
  for (const status of [
    "completed",
    "expired",
    "cancelled",
    "cancelling",
    "failed",
    "finalizing",
  ]) {
    const { api, calls } = mock({ ...job, status });
    assert.equal((await api.cancel(job.id)).status, status);
    assert.deepEqual(
      calls.map((c) => c.method ?? "GET"),
      ["GET"],
    );
  }
  const { api, calls } = mock(
    { ...job, status: "validating" },
    { ...job, status: "cancelling", input_file_id: "file-2" },
  );
  await assert.rejects(
    api.cancel({ id: job.id, inputFileId: "file-1" }),
    /mismatch/,
  );
  assert.deepEqual(
    calls.map((c) => c.method ?? "GET"),
    ["GET", "POST"],
  );
});

test("aborting between preflight and cancel prevents the POST", async () => {
  const controller = new AbortController();
  let calls = 0;
  const api = openaiBatch({
    apiKey: "stub",
    fetch: async () => {
      calls++;
      controller.abort();
      return Response.json({ ...job, status: "in_progress" });
    },
  });
  await assert.rejects(api.cancel(job.id, controller.signal), {
    name: "AbortError",
  });
  assert.equal(calls, 1);
});

const other = { ...job, id: "batch_other", endpoint: "/v1/embeddings" };
const page = (data, has_more = false) => ({
  data,
  has_more,
  last_id: data.at(-1)?.id ?? null,
});

test("list paginates on the raw page and skips unrelated endpoints", async () => {
  const { api, calls } = mock(page([other], true), page([job]));
  const first = await api.list();
  assert.deepEqual(first, { jobs: [], nextAfter: other.id });
  const next = await api.list({ limit: 1, after: first.nextAfter });
  assert.equal(next.jobs[0].id, job.id);
  assert.equal(next.nextAfter, null);
  assert.deepEqual(
    calls.map((c) => c.path),
    ["batches?limit=20", "batches?limit=1&after=batch_other"],
  );
  for (const options of [
    { limit: 0 },
    { limit: 101 },
    { limit: 2.5 },
    { after: "batch_x?" },
  ])
    await assert.rejects(api.list(options));
  assert.equal(calls.length, 2);
});

test("a lost create response can be recovered by file without a second POST", async () => {
  const { api, calls } = mock(
    new Response(null, { status: 504 }),
    page([other], true),
    page([job]),
  );
  await assert.rejects(api.create("file-1"), /504/);
  const recovered = await api.recover("file-1");
  assert.equal(recovered.status, "found");
  assert.equal(recovered.job.id, job.id);
  assert.deepEqual(
    calls.map((c) => c.method ?? "GET"),
    ["POST", "GET", "GET"],
  );
});

test("unmatched and ambiguous batches never pick a job or resend", async () => {
  const { api, calls } = mock(
    page([other, job]),
    page([job], true),
    page([{ ...job, id: "batch_2" }]),
  );
  assert.deepEqual(await api.recover("file-other"), { status: "not_found" });
  assert.deepEqual(await api.recover("file-1"), {
    status: "ambiguous",
    ids: [job.id, "batch_2"],
  });
  assert.ok(calls.every((c) => !c.method));
  await assert.rejects(api.recover("invalid"), /Invalid/);
  await assert.rejects(api.recover("file-1", AbortSignal.abort()), {
    name: "AbortError",
  });
  assert.equal(calls.length, 3);
});

test("malformed pages, partial scans and cursor loops cannot look like recovery", async () => {
  for (const pages of [
    [{ has_more: false }],
    [{ data: [] }],
    [page([], true)],
    [page([{ id: "batch_x" }])],
    [page([job], true), new Response(null, { status: 429 })],
    [page([job], true), page([other], true), page([job], true)],
    [page([job], true), page([job], true)],
  ]) {
    const { api, calls } = mock(...pages);
    await assert.rejects(
      api.recover("file-1"),
      /Invalid|Expected|Repeated|429/,
    );
    assert.ok(calls.every((c) => !c.method));
  }
});
