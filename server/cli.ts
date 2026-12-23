import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";

export type DeeprelayCliSource = "setting" | "env" | "path" | "default";

export type DeeprelayCliResolution =
  | { ok: true; command: string; source: DeeprelayCliSource }
  | { ok: false; command: null; source: DeeprelayCliSource | null; error: string };

export interface DeeprelayCliFailure {
  /** Sanitized text for user-facing error cards. */
  message: string;
  /** Lowercased stderr, stdout, and error text used to classify auth failures. */
  text: string;
  code?: string | number;
  timedOut: boolean;
}

export function readEnvironmentValue(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const direct = env[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === lower);
  return key ? env[key] : undefined;
}

export function resolveHomeDirectory(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const home =
    platform === "win32"
      ? readEnvironmentValue(env, "USERPROFILE") || readEnvironmentValue(env, "HOME")
      : readEnvironmentValue(env, "HOME") || readEnvironmentValue(env, "USERPROFILE");
  return home?.trim() || homedir();
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function expandHome(
  value: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  const home = resolveHomeDirectory(env, platform);
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(home, value.slice(2));
  return value;
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (platform !== "win32") accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = readEnvironmentValue(env, "PATHEXT")?.trim() || ".COM;.EXE;.BAT;.CMD";
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(";")) {
    const extension = part.trim();
    if (!extension) continue;
    const normalized = extension.startsWith(".") ? extension : `.${extension}`;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function candidateVariants(
  candidate: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  if (platform !== "win32" || path.extname(candidate)) return [candidate];
  return [candidate, ...windowsExtensions(env).map((extension) => `${candidate}${extension}`)];
}

function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  if (!name || hasPathSeparator(name) || path.isAbsolute(name)) return undefined;
  const pathValue = readEnvironmentValue(env, "PATH") || "";
  const delimiter = platform === "win32" ? ";" : ":";
  const dirs = pathValue
    .split(delimiter)
    .map((entry) => stripQuotes(entry))
    .filter(Boolean);
  const variants = candidateVariants(name, env, platform);
  for (const dir of dirs) {
    for (const variant of variants) {
      const candidate = path.join(dir, variant);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return undefined;
}

function resolveConfigured(
  value: string,
  source: "setting" | "env",
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): DeeprelayCliResolution {
  const raw = stripQuotes(value);
  if (!raw) {
    return {
      ok: false,
      command: null,
      source,
      error:
        source === "setting" ? "DeepRelay CLI path setting is empty." : "DEEPRELAY_CLI is empty.",
    };
  }
  const expanded = expandHome(raw, env, platform);
  if (hasPathSeparator(expanded) || path.isAbsolute(expanded)) {
    const base = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(expanded);
    for (const candidate of candidateVariants(base, env, platform)) {
      if (isExecutableFile(candidate, platform)) return { ok: true, command: candidate, source };
    }
    return { ok: false, command: null, source, error: `DeepRelay CLI not found at ${base}` };
  }
  const found = findOnPath(expanded, env, platform);
  if (found) return { ok: true, command: found, source };
  return {
    ok: false,
    command: null,
    source,
    error: `DeepRelay CLI "${expanded}" was not found on PATH`,
  };
}

function defaultLocations(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  const home = resolveHomeDirectory(env, platform);
  if (platform === "win32") {
    const localAppData = readEnvironmentValue(env, "LOCALAPPDATA")?.trim();
    const appData = readEnvironmentValue(env, "APPDATA")?.trim();
    const programFiles = readEnvironmentValue(env, "ProgramFiles")?.trim();
    const programFilesX86 = readEnvironmentValue(env, "ProgramFiles(x86)")?.trim();
    const locations: string[] = [];
    if (localAppData) {
      locations.push(
        path.join(localAppData, "Programs", "deeprelay", "deeprelay.exe"),
        path.join(localAppData, "Programs", "deeprelay", "deeprelay.cmd"),
        path.join(localAppData, "deeprelay", "deeprelay.exe"),
        path.join(localAppData, "Microsoft", "WinGet", "Links", "deeprelay.exe"),
      );
    }
    if (programFiles) locations.push(path.join(programFiles, "deeprelay", "deeprelay.exe"));
    if (programFilesX86) {
      locations.push(path.join(programFilesX86, "deeprelay", "deeprelay.exe"));
    }
    if (appData) locations.push(path.join(appData, "npm", "deeprelay.cmd"));
    locations.push(
      path.join(home, ".local", "bin", "deeprelay.exe"),
      path.join(home, "scoop", "shims", "deeprelay.exe"),
      path.join(home, "go", "bin", "deeprelay.exe"),
      path.join(home, ".deeprelay", "bin", "deeprelay.exe"),
    );
    return locations;
  }
  return [
    path.join(home, ".local", "bin", "deeprelay"),
    "/usr/local/bin/deeprelay",
    "/opt/homebrew/bin/deeprelay",
    "/usr/bin/deeprelay",
    path.join(home, "bin", "deeprelay"),
    path.join(home, "go", "bin", "deeprelay"),
    path.join(home, ".deeprelay", "bin", "deeprelay"),
  ];
}

export function resolveDeeprelayCli(
  configuredPath: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): DeeprelayCliResolution {
  const configured = stripQuotes(configuredPath ?? "");
  if (configured) return resolveConfigured(configured, "setting", env, platform);
  const envOverride = stripQuotes(readEnvironmentValue(env, "DEEPRELAY_CLI") ?? "");
  if (envOverride) return resolveConfigured(envOverride, "env", env, platform);
  const onPath = findOnPath("deeprelay", env, platform);
  if (onPath) return { ok: true, command: onPath, source: "path" };
  for (const location of defaultLocations(env, platform)) {
    if (isExecutableFile(location, platform)) {
      return { ok: true, command: location, source: "default" };
    }
  }
  return {
    ok: false,
    command: null,
    source: null,
    error:
      "DeepRelay CLI not found. Set its path in Settings → Plugins → DeepRelay, or add deeprelay to PATH.",
  };
}

function sanitizeCliText(value: string): string {
  return value
    .replace(/\bdeeprelay_[A-Za-z0-9._-]*\b/gi, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

export function describeCliFailure(error: unknown): DeeprelayCliFailure {
  const record =
    error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const stdout = typeof record.stdout === "string" ? record.stdout : "";
  const stderr = typeof record.stderr === "string" ? record.stderr : "";
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const timedOut = record.killed === true || /timed? ?out/i.test(message);
  const code =
    typeof record.code === "string" || typeof record.code === "number"
      ? record.code
      : undefined;
  const raw =
    [stderr.trim(), stdout.trim()].filter(Boolean).join("\n") ||
    message ||
    stdout ||
    stderr;
  let clean = sanitizeCliText(raw);
  if (record.code === "ENOENT") clean = "DeepRelay CLI executable was not found";
  else if (timedOut) clean = "DeepRelay CLI timed out";
  if (!clean) clean = "DeepRelay CLI failed";
  return {
    message: clean,
    text: `${stderr}\n${stdout}\n${message}`.toLowerCase(),
    code,
    timedOut,
  };
}

export function formatCliFailure(failure: DeeprelayCliFailure): string {
  return failure.message.length > 300
    ? `${failure.message.slice(0, 299)}…`
    : failure.message;
}

export async function runDeeprelayCli(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ stdout: string; stderr: string }> {
  return execCommand(command, args, {
    env,
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  });
}

export async function readDeeprelayCliVersion(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const { stdout } = await execCommand(command, ["--version"], {
    env,
    timeout: 8_000,
    maxBuffer: 256 * 1024,
  });
  const first = stdout.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!first) return null;
  const match = first.match(/deeprelay version\s+(\S+)/i);
  return match ? match[1] : first.slice(0, 120);
}
