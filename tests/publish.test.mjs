import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hasPowerShell = !spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).error;
let publicationSkip = hasPowerShell ? false : "PowerShell is unavailable";
if (process.platform === "win32" && !publicationSkip) {
  const shellPath = spawnSync("git", ["var", "GIT_SHELL_PATH"], { encoding: "utf8" });
  if (shellPath.status === 0) {
    const shell = spawnSync(shellPath.stdout.trim(), ["-c", "exit 0"], { timeout: 5000 });
    if (shell.status !== 0) publicationSkip = "Git's shell cannot start in this Windows environment";
  }
}

test("publisher preserves committed additions and deletions and refuses dirty trees", {
  skip: publicationSkip, timeout: 120000,
}, () => {
  // Keep Git subprocess paths outside platform-virtualized temporary folders.
  const temp = fs.mkdtempSync(path.join(root, ".publish-test-"));
  const checkout = path.join(temp, "checkout");
  const remote = path.join(temp, "remote.git");
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: temp, encoding: "utf8", timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const publishEnv = { ...process.env };
  delete publishEnv.NODE_TEST_CONTEXT;
  const publish = () => spawnSync("pwsh", ["-NoProfile", "-File", path.join(checkout, "scripts", "publish-github.ps1")], {
    cwd: temp, encoding: "utf8", timeout: 20000, env: publishEnv,
  });
  try {
    git("init", "--bare", remote);
    git("init", "-b", "maintenance-test", checkout);
    git("-C", checkout, "config", "user.name", "Harness test");
    git("-C", checkout, "config", "user.email", "harness-test@example.invalid");
    git("-C", checkout, "config", "commit.gpgsign", "false");
    git("-C", checkout, "remote", "add", "origin", remote.replaceAll("\\", "/"));
    fs.mkdirSync(path.join(checkout, "scripts"));
    fs.mkdirSync(path.join(checkout, "tests"));
    fs.copyFileSync(path.join(root, "scripts", "publish-github.ps1"), path.join(checkout, "scripts", "publish-github.ps1"));
    fs.writeFileSync(path.join(checkout, "tests", "fixture.test.mjs"), 'import test from "node:test"; test("fixture", () => {});\n');
    fs.writeFileSync(path.join(checkout, "old.txt"), "old");
    git("-C", checkout, "add", ".");
    git("-C", checkout, "commit", "-m", "Fixture initial");
    let result = publish();
    assert.equal(result.status, 0, result.stderr);
    const initial = git("--git-dir", remote, "rev-parse", "refs/heads/maintenance-test");
    fs.unlinkSync(path.join(checkout, "old.txt"));
    fs.writeFileSync(path.join(checkout, "new.txt"), "new");
    result = publish();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /commit your changes/);
    assert.equal(git("--git-dir", remote, "rev-parse", "refs/heads/maintenance-test"), initial);
    git("-C", checkout, "add", "-A");
    git("-C", checkout, "commit", "-m", "Fixture update");
    result = publish();
    assert.equal(result.status, 0, result.stderr);
    const files = git("--git-dir", remote, "ls-tree", "-r", "--name-only", "refs/heads/maintenance-test").split(/\r?\n/);
    assert.ok(files.includes("new.txt"));
    assert.ok(!files.includes("old.txt"));
    assert.equal(git("--git-dir", remote, "rev-parse", "refs/heads/maintenance-test"), git("-C", checkout, "rev-parse", "HEAD"));

    fs.writeFileSync(path.join(checkout, "tests", "fixture.test.mjs"), 'import test from "node:test"; test("fixture", () => { throw new Error("fixture failure"); });\n');
    git("-C", checkout, "add", "-A");
    git("-C", checkout, "commit", "-m", "Fixture failing test");
    const beforeFailure = git("--git-dir", remote, "rev-parse", "refs/heads/maintenance-test");
    result = publish();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Tests failed/);
    assert.equal(git("--git-dir", remote, "rev-parse", "refs/heads/maintenance-test"), beforeFailure);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
