const path = require("node:path");
require("dotenv").config({ path: path.join(__dirname, ".env"), quiet: true });
const express = require("express");
const broker = require("./chainflip");

const app = express();
const exchanges = new Map();

app.use(express.json({ limit: "32kb" }));

app.get("/currencies", async (_req, res) => res.json(await broker.getCurrencies()));

app.get("/pairs", async (_req, res) => res.json(await broker.getPairMap()));

app.post("/quote", async (req, res) => {
  const { estimate } = await broker.quote(req.body || {});
  res.json(estimate);
});

app.post("/exchange", async (req, res) => {
  const endpoint = process.env.CHAINFLIP_API_BASE_URL || "";
  if (endpoint.replace(/\/$/, "") !== "https://perseverance.chainflip-broker.io") {
    return res.status(403).json({ error: "The review server opens deposit channels on testnet only." });
  }
  const exchange = await broker.createExchange(req.body || {});
  exchanges.set(exchange.id, exchange);
  res.status(201).json(exchange);
});

app.get("/exchange/:id", async (req, res) => {
  const current = exchanges.get(req.params.id);
  if (!current) return res.status(404).json({ error: "Exchange not found." });
  const next = await broker.refreshExchangeStatus(current);
  if (exchanges.get(req.params.id) === current) exchanges.set(req.params.id, next);
  res.json(exchanges.get(req.params.id));
});

app.use((error, _req, res, _next) => {
  res.status(error.status || 500).json({ error: error.status ? error.message : "Unexpected server error." });
});

if (require.main === module) {
  app.listen(Number(process.env.PORT || 3000), "127.0.0.1", () => console.log("Chainflip review server ready."));
}

module.exports = app;
