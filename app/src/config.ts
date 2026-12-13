function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name}`);
  return v;
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  db: {
    host: required("DB_HOST"),
    port: Number(process.env.DB_PORT ?? 5432),
    name: process.env.DB_NAME ?? "orders",
    user: required("DB_USER"),
    password: required("DB_PASSWORD"),
    // RDS PostgreSQL 15+ forces TLS. DB_SSL=false is for local development only.
    ssl: process.env.DB_SSL === "false" ? false : { rejectUnauthorized: false },
  },
  // Empty or unset = reads go to the primary. The Phase 6 remediation sets this
  // to the read replica endpoint.
  readHost: process.env.READ_DB_HOST || undefined,
  poolMax: Number(process.env.POOL_MAX ?? 10),
  seedOrders: Number(process.env.SEED_ORDERS ?? 500000),
};
