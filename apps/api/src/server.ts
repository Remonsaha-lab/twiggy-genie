import { accounts } from "./auth/accounts.js";
import { startOrderSimulator } from "./commerce/orders.js";
import type { ErrorRequestHandler } from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { authenticate, evalProfile, issueToken } from "./auth/eval.js";
import { catalogueServer } from "./mcp/tools.js";

const app = createMcpExpressApp();
app.use("/api/account",accounts);
app.get("/health", (_req, res) => res.json({ status: "ok" }));

app.post("/api/eval/token", async (req, res) => {
  const parsed = evalProfile.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid profile", fields: parsed.error.issues.map(i => i.path.join(".")) });
    return;
  }
  const token = await issueToken(parsed.data);
  res.set("Cache-Control", "no-store").status(201).json({ token });
});

app.all("/mcp", async (req, res) => {
  const profile = await authenticate(req.get("Authorization"));
  res.set("Cache-Control", "no-store");
  if (!profile) {
    res.set("WWW-Authenticate", 'Bearer realm="twiggy"').status(401).json({ error: "Valid bearer token required" });
    return;
  }
  if (req.method !== "POST") {
    res.set("Allow", "POST").status(405).end();
    return;
  }
  const server = catalogueServer(profile);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once("close", () => { void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

const onError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) { next(err); return; }
  if (err.type === "entity.parse.failed" || err.type === "entity.too.large") {
    res.status(err.status).json({ error: "Invalid request body" });
    return;
  }
  console.error("Request failed:", err.name);
  res.status(500).json({ error: "Internal server error" });
};
app.use(onError);
const listener = app.listen(Number(process.env.PORT ?? 4000), "127.0.0.1", () => {
  const simulator = startOrderSimulator();
  listener.once("close", () => clearInterval(simulator));
});
