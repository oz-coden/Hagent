// Test preload. No fallback to the original URL.
import assert from "node:assert/strict";
const http = globalThis.fetch;
globalThis.fetch = (url, options) => {
  const path =
    process.env.TEST_PROVIDER === "openai-responses"
      ? "responses"
      : "chat/completions";
  assert.equal(url, "https://api.openai.com/v1/" + path);
  assert.match(process.env.TEST_PORT, /^\d+$/);
  return http("http://127.0.0.1:" + process.env.TEST_PORT, options);
};
