// Builds the AgentCore Runtime code package into ../build/agent:
//   app.js        our code + Strands + AWS SDK clients, bundled (ESM)
//   node_modules  bedrock-agentcore and zod, which load @fastify/* plugins dynamically and so cannot be bundled
// Terraform zips this folder and uploads it to S3.
import { build } from "esbuild";
import { execSync } from "child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";

const out = "../build/agent";
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: ["src/app.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outfile: `${out}/app.js`,
  external: ["bedrock-agentcore", "zod"],
  banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
});

const pkg = JSON.parse(readFileSync("package.json", "utf-8"));
writeFileSync(`${out}/package.json`, JSON.stringify({
  name: "aiops-agent",
  type: "module",
  dependencies: { "bedrock-agentcore": pkg.dependencies["bedrock-agentcore"], zod: pkg.dependencies.zod },
}, null, 2));
execSync("npm install --omit=dev --no-audit --no-fund --no-package-lock", { cwd: out, stdio: "inherit" });
console.log("Built", out);
