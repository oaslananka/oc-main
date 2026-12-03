import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
for (const dir of ["src", "test", "scripts"]) for (const file of readdirSync(dir)) {
  if (!file.endsWith(".mjs")) continue;
  const result = spawnSync(process.execPath, ["--check", dir + "/" + file], { stdio: "inherit" });
  if (result.error || result.status !== 0) process.exit(1);
}
