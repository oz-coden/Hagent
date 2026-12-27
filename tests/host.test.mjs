import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtemp,
  rm,
  readFile,
  writeFile,
  symlink,
  mkdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { shell } from "@hagent/tool-shell";
import { discoverSkills, skillTool } from "@hagent/skills";

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "hagent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
test("discover YAML, select, read latest body and contain references", async (t) => {
  const dir = await temp(t);
  const root = join(dir, "selected");
  await mkdir(root);
  const meta =
    "---\r\nname: selected\r\ndescription: >-\r\n  a: b\r\n  test\r\nallowed-tools: shell\r\nmetadata:\r\n  author: example\r\n---\r\n";
  await writeFile(join(root, "SKILL.md"), meta + "private");
  await writeFile(join(dir, "outside"), "data");
  await symlink("../outside", join(root, "outside"));
  const [skill] = await discoverSkills(dir);
  assert.equal(skill.description, "a: b test");
  assert.equal(skill.metadata.author, "example");
  const tool = skillTool([skill]);
  assert.doesNotMatch(tool.description, /private|shell/);
  await writeFile(join(root, "SKILL.md"), meta + "latest");
  assert.match(await skill.read(), /latest/);
  for (const path of ["../outside", join(dir, "outside"), "outside", "."])
    await assert.rejects(skill.read(path));
  await writeFile(join(root, "SKILL.md"), meta.replace("selected", "mismatch"));
  await assert.rejects(discoverSkills(dir));
  await mkdir(join(dir, "valid"));
  await writeFile(
    join(dir, "valid/SKILL.md"),
    meta.replace("selected", "valid"),
  );
  assert.deepEqual(
    (await discoverSkills(dir, ["valid"])).map((s) => s.name),
    ["valid"],
  );
  await assert.rejects(discoverSkills(dir, ["missing"]), /Unknown skill/);
  await assert.rejects(discoverSkills(dir, ["selected"]), /Invalid SKILL/);
});
test(
  "shell reports exit, output caps, deadlines and cancels descendants",
  { timeout: 10000 },
  async (t) => {
    const cwd = await temp(t);
    const tool = shell({ cwd, maxBytes: 4, env: { VALUE: "hello" } });
    const controller = new AbortController();
    const run = (command) => tool.execute({ command }, controller);
    const out = await run('printf "$VALUE"; printf oops >&2; exit 7');
    assert.deepEqual(out, {
      code: 7,
      signal: null,
      timedOut: false,
      stdout: "hell",
      stderr: "oops",
      truncated: true,
    });
    const timeout = await shell({ cwd, timeoutMs: 100 }).execute(
      { command: "sleep 20" },
      controller,
    );
    assert.equal(timeout.timedOut, true);
    const pending = run("(sleep 0.5; touch late)& echo ok > ready; wait");
    for (let i = 0; i < 100; i++) {
      if (await readFile(join(cwd, "ready"), "utf8").catch(() => "")) break;
      await wait(10);
    }
    assert.equal((await readFile(join(cwd, "ready"), "utf8")).trim(), "ok");
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    await wait(600);
    await assert.rejects(readFile(join(cwd, "late")), { code: "ENOENT" });
  },
);

let nextCall = 0;
function call(name, args) {
  return {
    index: 0,
    type: "function",
    id: "call-" + ++nextCall,
    function: { name, arguments: JSON.stringify(args) },
  };
}
async function launch(t, handler, args = [], provider = "openai") {
  const requests = [];
  const server = createServer(async (req, res) => {
    req.setEncoding("utf8");
    let body = "";
    for await (const b of req) body += b;
    requests.push(JSON.parse(body));
    const delta = handler(requests.length);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (provider === "openai-responses") {
      res.end(
        "data: " +
          JSON.stringify({
            type: "response.completed",
            response: { status: "completed", output: delta },
          }) +
          "\n\n",
      );
      return;
    }
    const frame = {
      choices: [
        {
          index: 0,
          delta,
          finish_reason: delta.tool_calls ? "tool_calls" : "stop",
        },
      ],
    };
    res.write("data: " + JSON.stringify(frame) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const child = spawn(
    process.execPath,
    [
      "--import",
      "./tests/loopback.mjs",
      "examples/develop.mjs",
      "--provider",
      provider,
      "--model",
      "offline",
      ...args,
      "足し算の関数を実装し、テストして",
    ],
    {
      env: {
        PATH: process.env.PATH,
        TEST_PORT: String(server.address().port),
        TEST_PROVIDER: provider,
        OPENAI_API_KEY: "fake",
      },
      timeout: 15000,
    },
  );
  let out = "",
    err = "";
  child.stdout.setEncoding("utf8").on("data", (s) => {
    out += s;
  });
  child.stderr.setEncoding("utf8").on("data", (s) => {
    err += s;
  });
  const [code] = await once(child, "close");
  return { requests, code, out, err };
}
test("CLI to local SSE to Skill and actual code edit/test to final answer", async (t) => {
  const dir = await temp(t);
  await writeFile(
    join(dir, "add.test.mjs"),
    "import {add} from './add.mjs';import assert from 'node:assert/strict';assert.equal(add(1,2),3)",
  );
  const steps = [
    call("read_skill", { name: "review-tests" }),
    call("read_skill", {
      name: "review-tests",
      path: "references/checklist.md",
    }),
    call("shell", {
      command:
        "test -z \"$OPENAI_API_KEY\" && echo 'export const add=(a,b)=>a+b' > add.mjs && node --test add.test.mjs",
    }),
  ];
  const result = await launch(
    t,
    (i) => (i <= 3 ? { tool_calls: [steps[i - 1]] } : { content: "検証完了" }),
    [
      "--shell",
      "--cwd",
      dir,
      "--skills",
      "examples/skills",
      "--skill",
      "review-tests",
    ],
  );
  assert.equal(result.code, 0, result.err);
  assert.equal(result.out, "検証完了\n");
  const [a, b, c, d] = result.requests;
  assert.equal(a.messages.at(-1).content, "足し算の関数を実装し、テストして");
  assert.doesNotMatch(JSON.stringify(a), /checklist.md|境界値/);
  assert.match(b.messages.at(-1).content, /checklist.md/);
  assert.match(c.messages.at(-1).content, /境界値/);
  const output = JSON.parse(d.messages.at(-1).content);
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, /add.test.mjs/);
  assert.match(await readFile(join(dir, "add.mjs"), "utf8"), /a\+b/);
});
test("CLI selects Responses and returns real shell output with the call ID", async (t) => {
  const result = await launch(
    t,
    (i) =>
      i === 1
        ? [
            {
              type: "function_call",
              name: "shell",
              call_id: "check",
              arguments: JSON.stringify({ command: "printf ok" }),
            },
          ]
        : [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "done" }],
            },
          ],
    ["--shell", "--cwd", await temp(t), "--max-turns", "2"],
    "openai-responses",
  );
  assert.equal(result.code, 0, result.err);
  assert.equal(result.out, "done\n");
  const last = result.requests[1].input.at(-1);
  assert.equal(last.type, "function_call_output");
  assert.equal(last.call_id, "check");
  assert.equal(JSON.parse(last.output).stdout, "ok");
});
test("the CLI does not install shell implicitly", async (t) => {
  const r = await launch(t, () => ({
    tool_calls: [call("shell", { command: "echo disabled" })],
  }));
  assert.equal(r.code, 1);
  assert.equal(r.requests[0].tools, undefined);
  assert.match(r.err, /Unknown tool: shell/);
});

test("CLI combines a real stdio MCP server and scoped file tools without Shell", async (t) => {
  const root = await temp(t);
  const config = join(await temp(t), "mcp.json");
  await writeFile(
    config,
    JSON.stringify({
      transport: {
        type: "stdio",
        command: process.execPath,
        args: ["tests/mcp-fixture.mjs"],
      },
      namespace: "demo",
      allow: ["math.add"],
    }),
  );
  const steps = [
    call("demo__math_add", { value: 41 }),
    call("write_file", { path: "result.txt", text: "42" }),
    call("read_file", { path: "result.txt" }),
  ];
  const result = await launch(
    t,
    (i) =>
      i <= steps.length ? { tool_calls: [steps[i - 1]] } : { content: "ready" },
    ["--files", root, "--write-files", "--mcp", config],
  );
  assert.equal(result.code, 0, result.err);
  assert.equal(result.out, "ready\n");
  assert.deepEqual(
    result.requests[0].tools.map((t) => t.function.name),
    [
      "list_files",
      "read_file",
      "search_files",
      "write_file",
      "edit_file",
      "make_directory",
      "demo__math_add",
    ],
  );
  assert.deepEqual(
    JSON.parse(result.requests[1].messages.at(-1).content).text,
    ["42"],
  );
  assert.equal(
    JSON.parse(result.requests[3].messages.at(-1).content).text,
    "42",
  );
  assert.equal(await readFile(join(root, "result.txt"), "utf8"), "42");
});
