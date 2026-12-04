import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { getPaths } from "../dist/config.js";
import { planStartupInstall } from "../dist/startup.js";

test("installed plist launches Node directly with Homebrew available to children", () => {
  if (process.platform !== "darwin") return;
  const plan = planStartupInstall(getPaths("/tmp/guildscribe & home"));
  const parsed = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
    input: plan.plist,
    encoding: "utf8",
  });
  assert.equal(parsed.status, 0, parsed.stderr);
  const plist = JSON.parse(parsed.stdout);
  assert.equal(plist.ProgramArguments[0], process.execPath);
  assert.match(plist.ProgramArguments[1], /\/dist\/index\.js$/);
  assert.deepEqual(plist.ProgramArguments.slice(2), ["--home", "/tmp/guildscribe & home", "daemon", "run"]);
  const child = spawnSync(plist.ProgramArguments[0], ["-p", "process.env.PATH"], {
    env: plist.EnvironmentVariables,
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(child.stdout.trim().split(":"), [
    "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin",
  ]);
});
