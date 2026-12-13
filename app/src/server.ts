import express, { NextFunction, Request, Response } from "express";
import { config } from "./config.js";
import { readPool, writePool, readReplicaInUse } from "./db.js";
import { migrate } from "./migrate.js";

const app = express();
app.use(express.json());

let ready = false;

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

// Everything below needs the schema to exist.
app.use((_req, res, next) => {
  if (!ready) return void res.status(503).json({ error: "starting" });
  next();
});

app.get("/config", (_req, res) => {
  res.json({ readReplicaInUse, poolMax: config.poolMax });
});

app.get("/orders", async (req, res) => {
  const customerId = Number(req.query.customer_id);
  if (!Number.isInteger(customerId)) return void res.status(400).json({ error: "customer_id required" });
  const { rows } = await readPool.query(
    "SELECT id, customer_id, status, total_cents, created_at FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 50",
    [customerId],
  );
  res.json(rows);
});

app.get("/orders/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return void res.status(400).json({ error: "bad id" });
  const { rows } = await readPool.query(
    "SELECT id, customer_id, status, total_cents, created_at FROM orders WHERE id = $1",
    [id],
  );
  if (rows.length === 0) return void res.status(404).json({ error: "not found" });
  res.json(rows[0]);
});

app.post("/orders", async (req, res) => {
  const { customer_id, total_cents } = req.body ?? {};
  if (!Number.isInteger(customer_id) || !Number.isInteger(total_cents)) {
    return void res.status(400).json({ error: "customer_id and total_cents (integers) required" });
  }
  const { rows } = await writePool.query(
    "INSERT INTO orders (customer_id, status, total_cents) VALUES ($1, 'pending', $2) RETURNING id, customer_id, status, total_cents, created_at",
    [customer_id, total_cents],
  );
  res.status(201).json(rows[0]);
});

// Deliberately heavy read: aggregates a large slice of the orders table.
app.get("/reports/top-customers", async (req, res) => {
  const days = Math.min(Math.max(Number(req.query.days ?? 90) || 90, 1), 365);
  const { rows } = await readPool.query(
    `SELECT customer_id, count(*)::int AS orders, sum(total_cents)::bigint AS revenue_cents
     FROM orders
     WHERE created_at > now() - make_interval(days => $1)
     GROUP BY customer_id
     ORDER BY revenue_cents DESC
     LIMIT 20`,
    [days],
  );
  res.json(rows);
});

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error("request failed: " + err.message);
  res.status(500).json({ error: "internal error" });
});

app.listen(config.port, () => {
  console.log("orders-api listening on " + config.port);
  migrate()
    .then(() => {
      ready = true;
      console.log("ready");
    })
    .catch((e) => {
      console.error("migration failed: " + e.message);
      process.exit(1);
    });
});
