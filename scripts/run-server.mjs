import { spawn } from "node:child_process";

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error("Usage: node scripts/run-server.mjs <node-args...>");
  process.exit(1);
}

const env = { ...process.env };
const hasProxy = Boolean(
  env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy,
);

// Node's built-in fetch ignores HTTP(S)_PROXY unless NODE_USE_ENV_PROXY=1 is
// set before startup. Enable it automatically when a proxy env var is present,
// unless the caller explicitly opted out with NODE_USE_ENV_PROXY=0.
if (hasProxy && env.NODE_USE_ENV_PROXY === undefined) {
  env.NODE_USE_ENV_PROXY = "1";
}

const child = spawn(process.execPath, args, { stdio: "inherit", env });

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (!child.killed) child.kill(sig);
  });
}

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
