import { writePool } from "./db.js";
import { config } from "./config.js";

const CUSTOMERS = 5000;

// Creates the schema and seeds synthetic data on first start.
// An advisory lock makes this safe when several tasks start at once.
export async function migrate(): Promise<void> {
  const client = await writePool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(424242)");
    await client.query(`
      CREATE TABLE IF NOT EXISTS customers (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orders (
        id BIGSERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        status TEXT NOT NULL,
        total_cents INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    const { rows } = await client.query("SELECT count(*)::int AS n FROM orders");
    if (rows[0].n === 0) {
      console.log(`Seeding ${CUSTOMERS} customers and ${config.seedOrders} orders...`);
      await client.query(
        `INSERT INTO customers (name, email)
         SELECT 'Customer ' || g, 'customer' || g || '@example.com' FROM generate_series(1, $1) g`,
        [CUSTOMERS],
      );
      await client.query(
        `INSERT INTO orders (customer_id, status, total_cents, created_at)
         SELECT 1 + (random() * ($1 - 1))::int,
                (ARRAY['pending','paid','shipped','delivered'])[1 + (random() * 3)::int],
                500 + (random() * 50000)::int,
                now() - random() * interval '365 days'
         FROM generate_series(1, $2) g`,
        [CUSTOMERS, config.seedOrders],
      );
      console.log("Seed complete");
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(424242)").catch(() => {});
    client.release();
  }
}
