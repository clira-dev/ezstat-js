# ezstat

A tiny, dependency-free JavaScript/TypeScript client for **[EzStat](https://ezstat.dev/?ref=npm)**, a simple hosted metrics API that is drop-in StatHat compatible.

```bash
npm install github:clira-dev/ezstat-js   # npm package coming soon
```
```js
import { EzStat } from "ezstat";
const ez = new EzStat(process.env.EZSTAT_API_KEY);

await ez.count("signups");             // +1 (stat is created on first write)
await ez.value("checkout latency ms", 142);
await ez.batch([
  { stat: "a", count: 1 },
  { stat: "b", value: 1.6, t: 1700000000, ikey: "id-1" },
]);
const stats = await ez.listStats();
const series = await ez.getStat("signups", { from: new Date(Date.now() - 864e5) });
```
- Single writes use the StatHat-compatible form `POST https://api.ezstat.dev/ez`. `batch` sends JSON `{"ezkey","data":[{stat, count|value, t?, ikey?}]}`. A batch is all-or-nothing.
- By default a rejected write still returns HTTP 200 with `{status:"error", msg:"..."}` (for example past the datapoint quota). The client treats that as a failure and throws `EzStatError` with the `msg`. Pass `{ strict: true }` to send `X-EzStat-Strict: 1`, which turns those rejections into real HTTP errors (429 when the datapoint quota is exceeded).
- There is no alerts API in this client. Manage alerts in the dashboard, or through the MCP server on paid plans.
- Reads use the v1 API with a Bearer key. v1 error bodies are `{error: string}`.
- Stat names: up to 128 characters of letters, numbers, spaces, `.`, `_` and `-`.
- Runs in Node 18+, Bun, Deno, edge runtimes and browsers. Don't ship a secret key to browsers.
- Using AI agents? MCP is on paid plans: `npx ezstat-mcp-server` or https://mcp.ezstat.dev.

Plans: Free $0 (no card, limited free spots; 10 stats, 300k datapoints/month, 30-day retention), Indie $19, Pro $49, Scale $99 a month. Docs: https://ezstat.dev/docs

MIT licensed.
