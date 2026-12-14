import { Pool } from "pg";
import { config } from "./config.js";
// test comment to trigger codepipline
function makePool(host: string): Pool {
  return new Pool({
    host,
    port: config.db.port,
    database: config.db.name,
    user: config.db.user,
    password: config.db.password,
    ssl: config.db.ssl,
    max: config.poolMax,
  });
}

// Writes always go to the primary. Reads go to READ_DB_HOST when it is set.
export const writePool = makePool(config.db.host);
export const readPool = config.readHost ? makePool(config.readHost) : writePool;
export const readReplicaInUse = readPool !== writePool;
// Trigger test: a push that touches app/ should start the pipeline.
