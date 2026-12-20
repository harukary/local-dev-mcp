import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, open, readFile, realpath, readdir, rename, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProjectConfig } from "../types.js";
import { applyWorkingDirectory } from "../project/working-directory.js";
import { matchesDeniedPath, resolveProjectPath } from "../mcp/tools/dev/common.js";

export const ARTIFACT_ROOT = ".local-dev-mcp/artifacts";
export const ARTIFACT_TMP = ARTIFACT_ROOT + "/tmp";
const DAY = 24 * 60 * 60 * 1000;
export const ARTIFACT_RETENTION_MS = { computer: DAY, mobile: DAY, uploads: 7 * DAY, staging: DAY } as const;
type ManagedKind = keyof typeof ARTIFACT_RETENTION_MS;
export const ARTIFACT_INSTRUCTIONS = "Temporary files in .local-dev-mcp/artifacts/tmp/ are automatically deleted: computer/mobile screenshots after 24 hours, uploads after 7 days. Move or copy files needed for future work to an appropriate persistent project location before expiration; never reference temporary paths in source code, documentation or persistent configuration. Leave unneeded files for automatic cleanup.";

const IGNORE = "# Managed by local-dev-mcp artifact store\n*\n";
const kinds = Object.keys(ARTIFACT_RETENTION_MS) as ManagedKind[];
const activeWrites = new Set<string>();
export function trackArtifactWrite(path: string): () => void {
  activeWrites.add(path);
  return () => { activeWrites.delete(path); };
}
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }
function exists(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === "EEXIST"; }
function inside(rel: string): boolean { return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel); }
function slash(path: string): string { return path.split(sep).join("/"); }
function checkPolicy(project: ProjectConfig, path: string) {
  if (matchesDeniedPath(path, project)) throw new Error("Artifact path is denied by project policy.");
}

// Never traverse a symlink below the configured root. Missing directories are
// created one component at a time (not recursive mkdir through unknown paths).
async function safeDirectory(root: string, rel: string, create: boolean): Promise<string> {
  if (!inside(rel) || isAbsolute(rel)) throw new Error("Artifact directory outside project.");
  let current = root;
  for (const segment of rel.split(sep).filter(s => s && s !== ".")) {
    if (segment === "..") throw new Error("Artifact directory outside project.");
    current = join(current, segment);
    if (create) {
      try { await mkdir(current, { mode: 0o700 }); } catch (error) { if (!exists(error)) throw error; }
    }
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe artifact directory.");
  }
  return current;
}

async function workingRoot(project: ProjectConfig): Promise<string> {
  const base = resolve(project.policyRoot ?? project.hostRoot);
  const rel = relative(base, resolve(project.hostRoot));
  return safeDirectory(await realpath(base), rel, false);
}

async function managedRoot(project: ProjectConfig, create: boolean): Promise<string> {
  checkPolicy(project, ARTIFACT_ROOT);
  checkPolicy(project, ARTIFACT_ROOT + "/.gitignore");
  const work = await workingRoot(project);
  const parent = await safeDirectory(work, ".local-dev-mcp", create);
  const destination = join(parent, "artifacts");
  if (create) {
    try { await lstat(destination); } catch (error) {
      if (!missing(error)) throw error;
      // Publish the ownership marker and ignore rules atomically with the
      // directory. Never claim an existing non-empty, unmanaged directory.
      const staged = await mkdtemp(join(parent, ".artifacts-init-"));
      try {
        await writeFile(join(staged, ".gitignore"), IGNORE, { flag: "wx", mode: 0o600 });
        try { await rename(staged, destination); }
        catch (err) { if (!exists(err) && (err as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw err; }
      } finally { await rm(staged, { recursive: true, force: true }); }
    }
  }
  const root = await safeDirectory(parent, "artifacts", false);
  const ignore = join(root, ".gitignore");
  const info = await lstat(ignore);
  if (!info.isFile() || info.isSymbolicLink() || info.size !== Buffer.byteLength(IGNORE)) throw new Error("Unrecognized artifact store.");
  if (await readFile(ignore, "utf8") !== IGNORE) throw new Error("Unrecognized artifact store.");
  if (create) await chmod(root, 0o700);
  return root;
}

function workdirKey(rel: string): string { return createHash("sha256").update(rel).digest("hex"); }
async function registerWorkdir(project: ProjectConfig): Promise<void> {
  const base = resolve(project.policyRoot ?? project.hostRoot);
  const rel = slash(relative(base, resolve(project.hostRoot)));
  if (!rel) return;
  const baseProject = { ...project, hostRoot: base, policyRoot: base };
  const root = await managedRoot(baseProject, true);
  checkPolicy(baseProject, ARTIFACT_ROOT + "/workdirs");
  const dir = await safeDirectory(root, "workdirs", true);
  const marker = join(dir, workdirKey(rel));
  checkPolicy(baseProject, ARTIFACT_ROOT + "/workdirs/" + basename(marker));
  try {
    const info = await lstat(marker);
    if (!info.isFile() || info.isSymbolicLink() || info.size !== Buffer.byteLength(rel) || await readFile(marker, "utf8") !== rel)
      throw new Error("Invalid artifact workdir marker.");
    return;
  } catch (error) { if (!missing(error)) throw error; }
  const staged = join(dir, ".part-" + randomUUID());
  try {
    await writeFile(staged, rel, { flag: "wx", mode: 0o600 });
    try { await link(staged, marker); } catch (error) { if (!exists(error)) throw error; }
  } finally { await unlink(staged).catch(() => undefined); }
}

export function isManagedArtifactPath(path: string): boolean {
  return ("/" + path + "/").includes("/" + ARTIFACT_ROOT + "/");
}

export function temporaryKind(path: string): ManagedKind | undefined {
  const segments = path.split("/").slice(-5);
  if (segments.length !== 5 || segments.slice(0, 3).join("/") !== ARTIFACT_TMP || !segments[4]) return undefined;
  return kinds.find(kind => kind === segments[3]);
}

// Use the same project and denied-path checks as workspace tools. Aliases
// into or out of the managed store are rejected so they cannot hide a TTL.
export async function resolveArtifactPath(project: ProjectConfig, path: string) {
  const resolved = resolveProjectPath(project, path, { allowDirectory: true });
  if (!resolved.ok) return resolved;
  try {
    const canonical = slash(relative(await realpath(resolved.root), await realpath(resolved.absolutePath)));
    if (canonical !== resolved.relativePath && (isManagedArtifactPath(canonical) || isManagedArtifactPath(resolved.relativePath)))
      return { ok: false as const, code: "SYMLINK_ARTIFACT_PATH", message: "Use the actual managed artifact path, not a symlink alias." };
  } catch (error) {
    if (!missing(error)) return { ok: false as const, code: "ARTIFACT_PATH_UNAVAILABLE", message: "Could not verify artifact path." };
  }
  return resolved;
}

export function artifactLifetime(path: string, mtimeMs: number) {
  const kind = temporaryKind(path);
  return { temporary: !!kind, expires_at: kind ? new Date(mtimeMs + ARTIFACT_RETENTION_MS[kind]).toISOString() : null };
}

export async function ensureArtifactDirectory(project: ProjectConfig, kind: ManagedKind | "shared"): Promise<string> {
  const sub = kind === "shared" ? "shared" : "tmp/" + kind;
  checkPolicy(project, ARTIFACT_ROOT + "/" + sub);
  const root = await managedRoot(project, true);
  await registerWorkdir(project);
  const dir = await safeDirectory(root, sub, true);
  await chmod(dir, 0o700);
  return dir;
}

export async function reserveScreenshot(project: ProjectConfig, kind: "computer" | "mobile", prefix: string, extension = "png") {
  const filename = prefix + "-" + randomUUID() + "." + extension;
  const relativePath = ARTIFACT_TMP + "/" + kind + "/" + filename;
  const stagePath = ARTIFACT_TMP + "/staging/" + filename;
  checkPolicy(project, relativePath);
  checkPolicy(project, stagePath);
  const dir = await ensureArtifactDirectory(project, kind);
  const stageDir = await ensureArtifactDirectory(project, "staging");
  const absolutePath = join(dir, filename);
  const stagingPath = join(stageDir, filename);
  const release = trackArtifactWrite(stagingPath);
  return {
    absolutePath, relativePath, stagingPath,
    async commit() {
      const info = await lstat(stagingPath);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !info.size) throw new Error("Invalid screenshot.");
      await chmod(stagingPath, 0o600);
      const now = new Date();
      await utimes(stagingPath, now, now);
      await link(stagingPath, absolutePath);
      await unlink(stagingPath).catch(() => undefined);
    },
    async discard() { try { await unlink(stagingPath).catch(() => undefined); } finally { release(); } },
  };
}

// Open the source before publishing so concurrent expiry cannot result in a
// partial copy. The source path must belong to this exact working directory.
export async function preserveTemporaryArtifact(project: ProjectConfig, path: string, maxBytes: number): Promise<string> {
  const kind = temporaryKind(path);
  if (!kind || kind === "staging") throw new Error("Not a shareable temporary artifact.");
  checkPolicy(project, path);
  const prefix = path.split("/").slice(0, -5).join("/");
  const scoped = prefix ? applyWorkingDirectory(project, prefix) : project;
  const root = await managedRoot(scoped, false);
  const sourceDir = await safeDirectory(root, "tmp/" + kind, false);
  const handle = await open(join(sourceDir, basename(path)), constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) throw new Error("Artifact exceeds the materialization limit or is not a regular file.");
    bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Artifact changed while reading.");
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== info.size) throw new Error("Artifact changed while reading.");
  } finally { await handle.close(); }
  const id = createHash("sha256").update(bytes).digest("hex");
  const name = basename(path);
  const destination = ARTIFACT_ROOT + "/shared/" + id + "/" + name;
  checkPolicy(scoped, destination);
  const shared = await ensureArtifactDirectory(scoped, "shared");
  const targetDir = await safeDirectory(shared, id, true);
  const target = join(targetDir, name);
  const stageName = randomUUID() + ".share";
  checkPolicy(scoped, ARTIFACT_TMP + "/staging/" + stageName);
  const stage = join(await ensureArtifactDirectory(scoped, "staging"), stageName);
  try {
    await writeFile(stage, bytes, { flag: "wx", mode: 0o600 });
    try { await link(stage, target); } catch (error) {
      if (!exists(error)) throw error;
      const prior = await lstat(target);
      if (!prior.isFile() || prior.isSymbolicLink() || prior.size !== bytes.length || !(await readFile(target)).equals(bytes))
        throw new Error("Existing shared artifact does not match.");
    }
  } finally { await unlink(stage).catch(() => undefined); }
  return prefix ? prefix + "/" + destination : destination;
}

type Sweep = { removed: number; bytes: number; failures: number };
async function sweepDirectory(dir: string, kind: ManagedKind, project: ProjectConfig, now: number, result: Sweep) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const path = ARTIFACT_TMP + "/" + kind + "/" + entry.name;
    if (matchesDeniedPath(path, project)) continue;
    try {
      const file = join(dir, entry.name);
      if (activeWrites.has(file)) continue;
      const info = await lstat(file);
      const ttl = kind === "uploads" && /^\.local-dev-upload-.*\.part$/.test(entry.name) ? DAY : ARTIFACT_RETENTION_MS[kind];
      if (!info.isFile() || info.isSymbolicLink() || now - info.mtimeMs < ttl) continue;
      await unlink(file);
      result.removed++; result.bytes += info.size;
    } catch (error) { if (!missing(error)) result.failures++; }
  }
}

async function sweepProject(project: ProjectConfig, now: number, result: Sweep) {
  let root: string;
  try { root = await managedRoot(project, false); } catch (error) { if (!missing(error)) result.failures++; return; }
  for (const kind of kinds) {
    if (matchesDeniedPath(ARTIFACT_TMP + "/" + kind, project)) continue;
    try { await sweepDirectory(await safeDirectory(root, "tmp/" + kind, false), kind, project, now, result); }
    catch (error) { if (!missing(error)) result.failures++; }
  }
}

export async function sweepArtifacts(projects: ProjectConfig[], now = Date.now()): Promise<Sweep> {
  const result = { removed: 0, bytes: 0, failures: 0 };
  for (const project of projects) {
    await sweepProject(project, now, result);
    try {
      const root = await managedRoot(project, false);
      checkPolicy(project, ARTIFACT_ROOT + "/workdirs");
      const index = await safeDirectory(root, "workdirs", false);
      for (const entry of await readdir(index, { withFileTypes: true })) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        try {
          const marker = join(index, entry.name);
          if (matchesDeniedPath(ARTIFACT_ROOT + "/workdirs/" + entry.name, project)) continue;
          const info = await lstat(marker);
          if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) continue;
          if (entry.name.startsWith(".part-")) {
            if (now - info.mtimeMs >= DAY) await unlink(marker);
            continue;
          }
          if (!/^[a-f0-9]{64}$/.test(entry.name)) continue;
          const rel = await readFile(marker, "utf8");
          if (!rel || rel === "." || !inside(rel) || slash(relative(project.hostRoot, resolve(project.hostRoot, rel))) !== rel || workdirKey(rel) !== entry.name) continue;
          const scoped = applyWorkingDirectory(project, rel);
          try { await workingRoot(scoped); } catch (error) {
            if (missing(error)) await unlink(marker);
            else result.failures++;
            continue;
          }
          await sweepProject(scoped, now, result);
        } catch (error) { if (!missing(error)) result.failures++; }
      }
    } catch (error) { if (!missing(error)) result.failures++; }
  }
  return result;
}
