// HTTP load generator for the orders-api demo: read-heavy traffic with a few writes.
// Usage: BASE_URL=http://<alb-dns> npx tsx loadtest/load.ts [--clients 30] [--seconds 180]
// Env alternatives: CLIENTS, SECONDS. Ctrl-C stops early and prints the summary.

export type Kind = "report" | "orders-list" | "order" | "write";

// Read-heavy mix: mostly the expensive report, a trickle of writes.
export const MIX: Array<[Kind, number]> = [
  ["report", 0.6],
  ["orders-list", 0.25],
  ["order", 0.1],
  ["write", 0.05],
];

export function pickKind(r: number): Kind {
  let acc = 0;
  for (const [kind, p] of MIX) {
    acc += p;
    if (r < acc) return kind;
  }
  return MIX[MIX.length - 1][0];
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

const CUSTOMERS = 5000;
const rnd = (n: number) => 1 + Math.floor(Math.random() * n);

function request(base: string, kind: Kind): Promise<Response> {
  const signal = AbortSignal.timeout(30_000);
  switch (kind) {
    case "report":
      return fetch(`${base}/reports/top-customers?days=${[30, 90, 180, 365][rnd(4) - 1]}`, { signal });
    case "orders-list":
      return fetch(`${base}/orders?customer_id=${rnd(CUSTOMERS)}`, { signal });
    case "order":
      return fetch(`${base}/orders/${rnd(500000)}`, { signal });
    case "write":
      return fetch(`${base}/orders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ customer_id: rnd(CUSTOMERS), total_cents: 500 + rnd(50000) }),
        signal,
      });
  }
}

interface Sample { ms: number; ok: boolean; kind: Kind }

async function main() {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const base = (process.env.BASE_URL ?? "").replace(/\/$/, "");
  if (!base) { console.error("Set BASE_URL, e.g. http://<alb-dns-name>"); process.exit(1); }
  const clients = Number(arg("clients") ?? process.env.CLIENTS ?? 30);
  const seconds = Number(arg("seconds") ?? process.env.SECONDS ?? 180);

  const all: Sample[] = [];
  let window: Sample[] = [];
  const started = Date.now();
  let stop = false;
  process.on("SIGINT", () => { stop = true; });

  console.log(`Load: ${clients} clients for ${seconds}s against ${base}`);

  const worker = async () => {
    while (!stop && Date.now() - started < seconds * 1000) {
      const kind = pickKind(Math.random());
      const t0 = performance.now();
      let ok = false;
      try {
        const res = await request(base, kind);
        await res.arrayBuffer();
        ok = res.status < 400;
      } catch { /* timeout or connection error counts as a failure */ }
      const s = { ms: performance.now() - t0, ok, kind };
      all.push(s);
      window.push(s);
    }
  };

  const ticker = setInterval(() => {
    const w = window; window = [];
    const lat = w.map((s) => s.ms).sort((a, b) => a - b);
    const t = ((Date.now() - started) / 1000).toFixed(0).padStart(4);
    console.log(
      `t=${t}s  rps=${(w.length / 5).toFixed(1).padStart(6)}  errors=${w.filter((s) => !s.ok).length}` +
      `  p50=${percentile(lat, 50).toFixed(0)}ms  p95=${percentile(lat, 95).toFixed(0)}ms  max=${(lat[lat.length - 1] ?? 0).toFixed(0)}ms`,
    );
  }, 5000);

  await Promise.all(Array.from({ length: clients }, worker));
  clearInterval(ticker);

  const elapsed = (Date.now() - started) / 1000;
  console.log(`\nDone: ${all.length} requests in ${elapsed.toFixed(0)}s (${(all.length / elapsed).toFixed(1)} rps), ${all.filter((s) => !s.ok).length} errors`);
  for (const [kind] of MIX) {
    const lat = all.filter((s) => s.kind === kind).map((s) => s.ms).sort((a, b) => a - b);
    if (lat.length) console.log(`  ${kind.padEnd(12)} n=${String(lat.length).padStart(6)}  p50=${percentile(lat, 50).toFixed(0)}ms  p95=${percentile(lat, 95).toFixed(0)}ms`);
  }
}

if (require.main === module) main();
