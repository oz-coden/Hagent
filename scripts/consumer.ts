// Compiled against installed archives with no ambient Node.js types.
import { run, type Provider, type Tool } from "@hargeness/core";
import { cli } from "@hargeness/interface-cli";
import { openai, openaiResponses } from "@hargeness/provider-openai";
import { openrouter } from "@hargeness/provider-openrouter";
import { gemini } from "@hargeness/provider-gemini";
import { shell } from "@hargeness/tool-shell";
import { discoverSkills, skillTool } from "@hargeness/skills";

export async function checkTypes() {
  const providers: Provider[] = [
    openai,
    openaiResponses,
    openrouter,
    gemini,
  ].map((create) => create({ apiKey: "test" }));
  const tools: Tool[] = [
    shell({ env: { LANG: "C", OPTIONAL: undefined } }),
    skillTool(await discoverSkills("skills", ["review-tests"])),
  ];
  for (const provider of providers) {
    const options = { provider, model: "test", tools };
    const result = await run("first", options);
    await cli("next", { ...options, history: result.messages });
  }
}
