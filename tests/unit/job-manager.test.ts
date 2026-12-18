import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleShellStatus } from "../../src/mcp/tools/shell-status.js";
import { clearJobsForTests, cancelJob, cancelJobByPid, cleanupOldPersistedJobsForTests, getJob, setJobRetentionTtlForTests, setPersistedJobRetentionForTests, startJob } from "../../src/shell/job-manager.js";
import type { ProjectConfig } from "../../src/types.js";

let projectRoot = "";

const project: ProjectConfig = {
  projectId: "test",
  displayName: "Test",
  hostRoot: "",
  sandboxRoot: "",
  sandboxType: "host",
  defaultShell: "/bin/bash",
  defaultTimeoutSeconds: 30,
  maxTimeoutSeconds: 300,
  networkPolicy: "ask",
  writePolicy: "confirm",
  approvalMode: "catastrophic_only",
  deniedPaths: [],
  redactionProfile: "default",
};

function touchFile(path: string, time: Date): void {
  utimesSync(path, time, time);
}

function getFileExists(path: string): boolean {
  return existsSync(path);
}

async function waitForJobCompletion(jobId: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const job = getJob(jobId);
    if (job?.status && job.status !== "running") {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Job ${jobId} did not complete in time`);
}

describe("job retention", () => {
  it("retains final diagnostics after the main output cap and pages UTF-8 without stalling", async () => {
    const result = startJob(project, `node -e 'process.stdout.write("x".repeat(9*1024*1024)+"\\nFINAL-DIAGNOSTIC\\n")'`);
    if ("error" in result) throw new Error(result.error);
    await waitForJobCompletion(result.id);
    const tail = JSON.parse((await handleShellStatus({ job_id: result.id, output: "tail", max_bytes: 128 })).content[0].text);
    expect(tail.stdout).toContain("FINAL-DIAGNOSTIC");
    expect(tail.stdout_truncated).toBe(true);
    const unicode = startJob(project, `printf '\u65e5\u672c\u8a9e'`);
    if ("error" in unicode) throw new Error(unicode.error);
    await waitForJobCompletion(unicode.id);
    const first = JSON.parse((await handleShellStatus({ job_id: unicode.id, max_bytes: 4 })).content[0].text);
    expect(first.stdout).toBe("\u65e5");
    const second = JSON.parse((await handleShellStatus({ job_id: unicode.id, max_bytes: 4, cursor: first.cursor })).content[0].text);
    expect(second.stdout_delta).toBe("\u672c");
  });
  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), "job-manager-test-"));
    project.hostRoot = projectRoot;
    project.sandboxRoot = projectRoot;
    project.deniedPaths = [];
    clearJobsForTests();
    setJobRetentionTtlForTests(50);
    setPersistedJobRetentionForTests(7 * 24 * 60 * 60 * 1000);
  });

  afterEach(() => {
    clearJobsForTests();
    setJobRetentionTtlForTests(5 * 60 * 1000);
    setPersistedJobRetentionForTests(7 * 24 * 60 * 60 * 1000);
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = "";
    }
  });

  it("blocks forbidden-classified async commands even in catastrophic_only mode", () => {
    project.deniedPaths = [".env"];

    const result = startJob(project, "cat .env");

    expect("error" in result).toBe(true);
    expect("error" in result ? result.error : "").toContain("Forbidden command");
  });

  it("keeps completed jobs available after the in-memory TTL expires", async () => {
    const result = startJob(project, "echo retained");
    if ("error" in result) {
      throw new Error(result.error);
    }
    const jobId = result.id;

    await waitForJobCompletion(jobId);
    const completed = getJob(jobId);
    expect(completed).toBeDefined();
    expect(completed!.status).not.toBe("running");
    expect(completed!.stdout).toContain("retained");

    await new Promise((resolve) => setTimeout(resolve, 75));
    const persisted = getJob(jobId);
    expect(persisted).toBeDefined();
    expect(persisted!.status).toBe(completed!.status);
    expect(persisted!.stdout).toContain("retained");
    expect(persisted!.process).toBeUndefined();
  });

  it("injects and redacts a command-scoped runtime credential", async () => {
    const result = startJob(
      project,
      `printf '%s' "$BWS_ACCESS_TOKEN"`,
      "Verify scoped credential",
      30,
      false,
      "bitwarden",
      { BWS_ACCESS_TOKEN: "keychain-token" }
    );
    if ("error" in result) throw new Error(result.error);

    await waitForJobCompletion(result.id);
    const completed = getJob(result.id)!;
    expect(completed.stdout).toBe("[REDACTED]");
    expect(completed.stdout).not.toContain("keychain-token");
    expect(completed.redactions).toContainEqual({ type: "runtime_credential", count: 1 });
    expect(completed.credentialScope).toBe("bitwarden");
  });

  it("keeps job histories private and tightens older persisted files", async () => {
    const started = startJob(project, "echo retained-output");
    if ("error" in started) throw new Error(started.error);
    await waitForJobCompletion(started.id);
    const directory = process.env.LOCAL_DEV_MCP_JOB_STORE_DIR!;
    const path = join(directory, started.id + ".json");
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);

    chmodSync(directory, 0o755);
    chmodSync(path, 0o644);
    cleanupOldPersistedJobsForTests();
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("cleans up persisted jobs older than seven days", () => {
    const jobsDir = process.env.LOCAL_DEV_MCP_JOB_STORE_DIR!;
    const oldPath = join(jobsDir, "old.json");
    const freshPath = join(jobsDir, "fresh.json");
    const now = Date.now();

    mkdirSync(jobsDir, { recursive: true });
    writeFileSync(oldPath, "{}", "utf-8");
    writeFileSync(freshPath, "{}", "utf-8");

    const eightDaysAgo = new Date(now - 8 * 24 * 60 * 60 * 1000);
    const oneDayAgo = new Date(now - 24 * 60 * 60 * 1000);
    touchFile(oldPath, eightDaysAgo);
    touchFile(freshPath, oneDayAgo);

    cleanupOldPersistedJobsForTests(now);

    expect(getFileExists(oldPath)).toBe(false);
    expect(getFileExists(freshPath)).toBe(true);
  });

  it("returns persisted job output through shell.status after the in-memory TTL expires", async () => {
    const result = startJob(project, "echo status-persisted");
    if ("error" in result) {
      throw new Error(result.error);
    }
    const jobId = result.id;

    await waitForJobCompletion(jobId);
    await new Promise((resolve) => setTimeout(resolve, 75));

    const statusResult = await handleShellStatus({ job_id: jobId });
    expect(statusResult.isError).toBeUndefined();

    const payload = JSON.parse(statusResult.content[0].text);
    expect(payload.job_id).toBe(jobId);
    expect(payload.status).toBe("succeeded");
    expect(payload.stdout).toContain("status-persisted");
  });

  it("returns only output after a reused shell.status cursor", async () => {
    const result = startJob(project, "printf 'first\nsecond\n'");
    if ("error" in result) throw new Error(result.error);
    await waitForJobCompletion(result.id);

    const initial = JSON.parse((await handleShellStatus({ job_id: result.id })).content[0].text);
    expect(initial.stdout).toContain("first");
    expect(initial.cursor).toMatch(/^\d+:\d+$/);

    const replay = JSON.parse((await handleShellStatus({ job_id: result.id, cursor: "0:0" })).content[0].text);
    expect(replay.stdout_delta).toBe(initial.stdout);
    expect(replay.command).toBeUndefined();

    const empty = JSON.parse((await handleShellStatus({ job_id: result.id, cursor: replay.cursor })).content[0].text);
    expect(empty.stdout_delta).toBe("");
    expect(empty.stderr_delta).toBe("");
  });

  it("long-polls shell.status until output changes", async () => {
    const result = startJob(project, "sleep 0.2; printf 'later-output\n'");
    if ("error" in result) throw new Error(result.error);

    const started = Date.now();
    const status = await handleShellStatus({ job_id: result.id, cursor: "0:0", wait_ms: 3000 });
    const elapsed = Date.now() - started;
    const body = JSON.parse(status.content[0].text);

    expect(body.stdout_delta).toContain("later-output");
    expect(elapsed).toBeGreaterThanOrEqual(100);
    await waitForJobCompletion(result.id);
  });

  it("waits for new tail output instead of immediately returning the old tail", async () => {
    const result = startJob(project, `exec node -e 'const fs = require("fs"); console.log("first"); const timer = setInterval(() => { if (fs.existsSync("release")) { clearInterval(timer); console.log("second"); } }, 20);'`);
    if ("error" in result) throw new Error(result.error);
    try {
      const initial = await handleShellStatus({ job_id: result.id, output: "tail", cursor: "0:0", wait_ms: 2000 });
      expect(JSON.parse(initial.content[0].text).stdout_delta).toContain("first");
      const nextPromise = handleShellStatus({ job_id: result.id, output: "tail", wait_ms: 2000 });
      await new Promise(resolve => setTimeout(resolve, 150));
      writeFileSync(join(projectRoot, "release"), "");
      const next = await nextPromise;
      expect(JSON.parse(next.content[0].text).stdout).toContain("second");
    } finally {
      if (getJob(result.id)?.status === "running") cancelJob(result.id);
      await waitForJobCompletion(result.id);
    }
  });

  it("detects new tail output even after the retained prefix is capped", async () => {
    const result = startJob(project, `exec node -e 'const fs = require("fs"); process.stdout.write("x".repeat(9*1024*1024)+"\\nFIRST-TAIL\\n"); const timer = setInterval(() => { if (fs.existsSync("release")) { clearInterval(timer); console.log("NEW-TAIL"); setInterval(() => {}, 1000); } }, 20);'`);
    if ("error" in result) throw new Error(result.error);
    try {
      const deadline = Date.now() + 2000;
      while (!getJob(result.id)?.stdoutTail?.includes("FIRST-TAIL") && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const initial = JSON.parse((await handleShellStatus({ job_id: result.id, output: "tail", max_bytes: 128 })).content[0].text);
      expect(initial.stdout_truncated).toBe(true);
      expect(initial.stdout).toContain("FIRST-TAIL");
      const started = Date.now();
      const nextPromise = handleShellStatus({ job_id: result.id, output: "tail", cursor: initial.cursor, wait_ms: 3000, max_bytes: 128 });
      await new Promise(resolve => setTimeout(resolve, 150));
      writeFileSync(join(projectRoot, "release"), "");
      const next = JSON.parse((await nextPromise).content[0].text);
      expect(next.stdout_delta).toContain("NEW-TAIL");
      expect(next.cursor).toBe(initial.cursor);
      expect(next.status).toBe("running");
      expect(Date.now() - started).toBeLessThan(2500);
    } finally {
      cancelJob(result.id);
      await waitForJobCompletion(result.id);
    }
  });

  it("does not return prematurely for output=none when logs arrive", async () => {
    const result = startJob(project, "printf 'running-log'; sleep 0.3; printf 'final-log'");
    if ("error" in result) throw new Error(result.error);
    const status = JSON.parse((await handleShellStatus({ job_id: result.id, output: "none", wait_ms: 2000 })).content[0].text);
    expect(status.status).toBe("succeeded");
    expect(status.stdout).toBe("");
    expect(status.has_more).toBe(true);
    const final = JSON.parse((await handleShellStatus({ job_id: result.id, cursor: status.cursor })).content[0].text);
    expect(final.stdout_delta).toBe("running-logfinal-log");
  });

  it.each(["canceled", "timeout"] as const)("publishes %s only after final SIGTERM diagnostics", async reason => {
    const script = `process.on("SIGTERM", () => { setTimeout(() => { console.error("final diagnostic"); process.exit(7); }, 250); }); console.log("ready"); setInterval(() => {}, 1000);`;
    const result = startJob(project, `exec node -e '${script}'`, undefined, reason === "timeout" ? 1.2 : undefined, reason === "canceled");
    if ("error" in result) throw new Error(result.error);
    try {
      const ready = JSON.parse((await handleShellStatus({ job_id: result.id, wait_ms: 2000 })).content[0].text);
      expect(ready.stdout).toContain("ready");
      if (reason === "canceled") {
        expect(cancelJob(result.id)).toBe(true);
        expect(getJob(result.id)?.status).toBe("running");
        expect(cancelJob(result.id)).toBe(false);
      }
      const status = JSON.parse((await handleShellStatus({ job_id: result.id, output: "none", wait_ms: 2000 })).content[0].text);
      expect(status.status).toBe(reason);
      expect(status.exit_code).toBe(7);
      expect(status.finished_at).toBeTruthy();
      const final = JSON.parse((await handleShellStatus({ job_id: result.id })).content[0].text);
      expect(final.stderr).toContain("final diagnostic");
      expect(final.exit_code).toBe(7);
    } finally {
      if (getJob(result.id)?.status === "running") cancelJob(result.id);
      await waitForJobCompletion(result.id);
    }
  });

  it("lets long-running jobs exceed the normal timeout", async () => {
    const result = startJob(
      project,
      `node -e "setTimeout(() => { console.log('long-done') }, 120)"`,
      undefined,
      0.02,
      true
    );
    if ("error" in result) throw new Error(result.error);

    expect(result.longRunning).toBe(true);
    expect(result.pid).toBeTypeOf("number");
    await waitForJobCompletion(result.id);

    const completed = getJob(result.id);
    expect(completed?.status).toBe("succeeded");
    expect(completed?.stdout).toContain("long-done");
  });

  it("cancels a managed background job by pid", async () => {
    const result = startJob(
      project,
      `node -e "setInterval(() => {}, 1000)"`,
      undefined,
      undefined,
      true
    );
    if ("error" in result) throw new Error(result.error);
    if (result.pid === undefined) throw new Error("missing pid");

    const canceled = cancelJobByPid(result.pid);
    expect(canceled?.id).toBe(result.id);

    await waitForJobCompletion(result.id);
    expect(getJob(result.id)?.status).toBe("canceled");
  });

  it("exposes running stdout through shell.status", async () => {
    const result = startJob(project, `node -e "console.log('live-output'); setTimeout(() => {}, 500)"`);
    if ("error" in result) {
      throw new Error(result.error);
    }

    const jobId = result.id;
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      const job = getJob(jobId);
      if (job?.stdout.includes("live-output")) {
        expect(job.status).toBe("running");
        expect(job.stderr).toBe("");
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(getJob(jobId)?.stdout).toContain("live-output");
    expect(cancelJob(jobId)).toBe(true);

    const endDeadline = Date.now() + 2000;
    while (Date.now() < endDeadline) {
      const job = getJob(jobId);
      if (job && job.status !== "running") {
        expect(job.status).toBe("canceled");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    throw new Error(`Job ${jobId} did not cancel in time`);
  });
});
