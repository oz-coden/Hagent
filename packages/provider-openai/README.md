# @hargeness/provider-openai

Pass `openAI({ apiKey, api: 'responses' })` or `openAI({ apiKey, api: 'chat' })` to `createAgent({ provider, model: 'gpt-4.1', retention: ['no-store'] })`. Keep credentials on the server. Model requests can incur charges.

Text and quoted references are supported. The adapter requests `store: false`. This does not establish zero data retention. Tools use local function calls, with closed JSON Schema validation in Core. Providing `onText` enables streaming. Treat deltas as tentative. Use the final result for history.

Direct calls to `Provider.request` require a nonempty `ModelInput.run`. Use a distinct ID for each run and keep it stable through tool calls. The adapter accepts text and references only. Failed Responses events retain available generation and usage evidence.

See the [function calling guide](https://developers.openai.com/api/docs/guides/function-calling/) and [reasoning guide](https://developers.openai.com/api/docs/guides/reasoning/).
