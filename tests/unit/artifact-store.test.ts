import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ARTIFACT_ROOT, ARTIFACT_TMP, artifactLifetime, ensureArtifactDirectory, preserveTemporaryArtifact, reserveScreenshot, sweepArtifacts } from "../../src/artifacts/store.js";
import { applyWorkingDirectory } from "../../src/project/working-directory.js";
import type { ProjectConfig } from "../../src/types.js";

const DAY = 86400000;
let root: string;
let outside: string;
let project: ProjectConfig;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "artifact-store-"));
  outside = mkdtempSync(join(tmpdir(), "artifact-outside-"));
  project = {
    projectId: "alpha", displayName: "Alpha", hostRoot: root, sandboxRoot: root,
    sandboxType: "host", defaultShell: "/bin/bash", defaultTimeoutSeconds: 30,
    maxTimeoutSeconds: 300, networkPolicy: "ask", writePolicy: "allow",
    approvalMode: "catastrophic_only", deniedPaths: [], redactionProfile: "default",
  };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});
function age(path: string, now: number, days: number) {
  const time = new Date(now - days * DAY);
  utimesSync(path, time, time);
}
async function saved(kind: "computer" | "mobile" | "uploads" | "staging", name: string, scope = project) {
  const dir = await ensureArtifactDirectory(scope, kind);
  const path = join(dir, name);
  writeFileSync(path, name, { mode: 0o600 });
  return path;
}

describe("managed artifact lifecycle", () => {
  it("only expires managed temporary files and never touches legacy or shared files", async () => {
    const now = Date.now();
    const old = await saved("computer", "old.png");
    const fresh = await saved("mobile", "fresh.png");
    const upload = await saved("uploads", "upload.txt");
    const expiredUpload = await saved("uploads", "old.txt");
    const part = await saved("uploads", ".local-dev-upload-dead.part");
    const stage = await saved("staging", "stale.png");
    for (const path of [old, part, stage]) age(path, now, 2);
    age(fresh, now, 0.5);
    age(upload, now, 6);
    age(expiredUpload, now, 8);
    const shared = await preserveTemporaryArtifact(project, ARTIFACT_TMP + "/computer/old.png", 1024);
    age(join(root, shared), now, 100);
    mkdirSync(join(root, "generated/uploads"), { recursive: true });
    const legacy = join(root, "generated/uploads/legacy.txt");
    writeFileSync(legacy, "legacy");
    age(legacy, now, 100);
    expect(await sweepArtifacts([project], now)).toMatchObject({ removed: 4, failures: 0 });
    for (const path of [old, expiredUpload, part, stage]) expect(existsSync(path)).toBe(false);
    for (const path of [fresh, upload, legacy, join(root, shared)]) expect(existsSync(path)).toBe(true);
    expect(readFileSync(join(root, shared), "utf8")).toBe("old.png");
  });

  it("publishes screenshots only when complete, retains permissions and skips active staging writes", async () => {
    const artifact = await reserveScreenshot(project, "computer", "window");
    try {
      writeFileSync(artifact.stagingPath, "png");
      expect(existsSync(artifact.absolutePath)).toBe(false);
      age(artifact.stagingPath, Date.now(), 2);
      expect((await sweepArtifacts([project])).removed).toBe(0);
      await artifact.commit();
      expect(existsSync(artifact.stagingPath)).toBe(false);
      expect(statSync(artifact.absolutePath).mode & 0o777).toBe(0o600);
      const lifetime = artifactLifetime(artifact.relativePath, statSync(artifact.absolutePath).mtimeMs);
      expect(lifetime.temporary).toBe(true);
      expect(Date.parse(lifetime.expires_at!)).toBeGreaterThan(Date.now() + 23 * 3600000);
    } finally { await artifact.discard(); }
  });

  it("deduplicates delivery and keeps the original filename", async () => {
    await saved("uploads", "report.txt");
    const source = ARTIFACT_TMP + "/uploads/report.txt";
    const first = await preserveTemporaryArtifact(project, source, 1024);
    const second = await preserveTemporaryArtifact(project, source, 1024);
    expect(first).toBe(second);
    expect(first).toMatch(/\/shared\/[a-f0-9]{64}\/report\.txt$/);
    expect(artifactLifetime(first, Date.now())).toEqual({ temporary: false, expires_at: null });
  });

  it("discovers previously used workdirs without scanning the project tree", async () => {
    mkdirSync(join(root, ".worktree/feature"), { recursive: true });
    const scoped = applyWorkingDirectory(project, ".worktree/feature");
    const old = await saved("mobile", "old.png", scoped);
    age(old, Date.now(), 2);
    const baseRelative = ".worktree/feature/" + ARTIFACT_TMP + "/mobile/old.png";
    const preserved = await preserveTemporaryArtifact(project, baseRelative, 1024);
    expect(preserved).toContain(".worktree/feature/" + ARTIFACT_ROOT + "/shared/");
    expect((await sweepArtifacts([project])).removed).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(root, preserved))).toBe(true);
  });

  it("does not follow symlinks or adopt an unmanaged existing store", async () => {
    const outsideFile = join(outside, "private.txt");
    writeFileSync(outsideFile, "outside");
    age(outsideFile, Date.now(), 10);
    mkdirSync(join(root, ".local-dev-mcp"));
    symlinkSync(outside, join(root, ARTIFACT_ROOT));
    await expect(ensureArtifactDirectory(project, "uploads")).rejects.toThrow();
    await sweepArtifacts([project]);
    expect(readFileSync(outsideFile, "utf8")).toBe("outside");
    rmSync(join(root, ARTIFACT_ROOT));
    mkdirSync(join(root, ARTIFACT_ROOT, "tmp/uploads"), { recursive: true });
    const unmanaged = join(root, ARTIFACT_TMP, "uploads", "user.txt");
    writeFileSync(unmanaged, "user");
    age(unmanaged, Date.now(), 10);
    await expect(ensureArtifactDirectory(project, "uploads")).rejects.toThrow();
    await sweepArtifacts([project]);
    expect(readFileSync(unmanaged, "utf8")).toBe("user");
  });

  it("skips symlink files and symlinked category directories in an initialized store", async () => {
    const dir = await ensureArtifactDirectory(project, "computer");
    const other = join(outside, "private.png");
    writeFileSync(other, "outside");
    age(other, Date.now(), 10);
    symlinkSync(other, join(dir, "alias.png"));
    symlinkSync(outside, join(root, ARTIFACT_TMP, "mobile"));
    await sweepArtifacts([project]);
    expect(readFileSync(other, "utf8")).toBe("outside");
    expect(existsSync(join(dir, "alias.png"))).toBe(true);
    await expect(ensureArtifactDirectory(project, "mobile")).rejects.toThrow();
  });

  it("respects denied paths and initializes safely under concurrent requests", async () => {
    await Promise.all([ensureArtifactDirectory(project, "mobile"), ensureArtifactDirectory(project, "computer"), ensureArtifactDirectory(project, "uploads")]);
    const denied = { ...project, deniedPaths: [ARTIFACT_TMP + "/mobile"] };
    await expect(ensureArtifactDirectory(denied, "mobile")).rejects.toThrow("denied");
    const old = await saved("mobile", "old.png");
    age(old, Date.now(), 2);
    expect((await sweepArtifacts([denied])).removed).toBe(0);
    expect(existsSync(old)).toBe(true);
  });

  it("ignores managed artifacts in Git without editing the repository's ignore rules", async () => {
    execFileSync("git", ["init", "-q", root]);
    await saved("uploads", "file.txt");
    expect(execFileSync("git", ["-C", root, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" })).toBe("");
    expect(existsSync(join(root, ".gitignore"))).toBe(false);
  });
});
