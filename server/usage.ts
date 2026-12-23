import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { PluginSettings } from "@getpaseo/plugin/server";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageSourceRegistration,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { deeprelaySettings } from "../shared/settings";
import {
  describeCliFailure,
  formatCliFailure,
  readEnvironmentValue,
  resolveDeeprelayCli,
  resolveHomeDirectory,
  runDeeprelayCli,
  type DeeprelayCliFailure,
} from "./cli";

type SettingsHandle = PluginSettings<typeof deeprelaySettings.schema>;

const DEFAULT_API_BASE = "https://api.deeprelay.ai/v1";
const WEEK_SECONDS = 7 * 24 * 60 * 60;
const MICRO_CENTS_PER_USD = 100_000_000;

export const usageInputSchema = z
  .object({
    store: z.enum(["env", "file"]),
    apiBase: z.string().min(1),
    path: z.string().min(1).optional(),
    accountId: z.string().min(1).optional(),
  })
  .strict();

type UsageInput = z.infer<typeof usageInputSchema>;

const credentialsSchema = z
  .object({
    api_key: z.string().nullable().optional(),
    api_key_id: z.string().nullable().optional(),
    inference_api_key: z.string().nullable().optional(),
    api_base: z.string().nullable().optional(),
    issued_at: z.string().nullable().optional(),
  })
  .passthrough();

type Credentials = z.infer<typeof credentialsSchema>;

const quotaSchema = z
  .object({
    subscribed: z.boolean(),
    meter_available: z.boolean().optional(),
    monthly_input_remaining: z.number().finite().nullable().optional(),
    monthly_input_limit: z.number().finite().nullable().optional(),
    monthly_output_remaining: z.number().finite().nullable().optional(),
    monthly_output_limit: z.number().finite().nullable().optional(),
    weekly_input_remaining: z.number().finite().nullable().optional(),
    weekly_input_limit: z.number().finite().nullable().optional(),
    weekly_output_remaining: z.number().finite().nullable().optional(),
    weekly_output_limit: z.number().finite().nullable().optional(),
    backstop_remaining_micro_cents: z.number().finite().nullable().optional(),
    backstop_limit_micro_cents: z.number().finite().nullable().optional(),
    resets_at: z.string().nullable().optional(),
    weekly_resets_at: z.string().nullable().optional(),
    recent_payg_calls_24h: z.number().nullable().optional(),
    searches_monthly: z.number().finite().nullable().optional(),
    searches: z.number().finite().nullable().optional(),
  })
  .passthrough();

type QuotaData = z.infer<typeof quotaSchema>;

const subscriptionSchema = z
  .object({
    subscribed: z.boolean().optional(),
    status: z.string().optional(),
    cancel_at_period_end: z.boolean().optional(),
    current_period_start: z.string().nullable().optional(),
    current_period_end: z.string().nullable().optional(),
    plan: z
      .object({
        key: z.string().optional(),
        name: z.string().optional(),
      })
      .passthrough()
      .optional(),
    quota: z
      .object({
        input_tokens_monthly: z.number().finite().nullable().optional(),
        output_tokens_monthly: z.number().finite().nullable().optional(),
        weekly_input_tokens: z.number().finite().nullable().optional(),
        weekly_output_tokens: z.number().finite().nullable().optional(),
        max_usage_micro_cents: z.number().finite().nullable().optional(),
        searches_monthly: z.number().finite().nullable().optional(),
      })
      .passthrough()
      .optional(),
    usage: z
      .object({
        period_start: z.string().nullable().optional(),
        period_end: z.string().nullable().optional(),
        weighted_input_tokens: z.number().finite().nullable().optional(),
        weighted_output_tokens: z.number().finite().nullable().optional(),
        weekly_weighted_input_tokens: z.number().finite().nullable().optional(),
        weekly_weighted_output_tokens: z.number().finite().nullable().optional(),
        week_resets_at: z.string().nullable().optional(),
        searches: z.number().finite().nullable().optional(),
        cost_micro_cents: z.number().finite().nullable().optional(),
        recent_payg_calls_24h: z.number().nullable().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

type SubscriptionData = z.infer<typeof subscriptionSchema>;

interface Meter {
  remaining: number;
  limit: number;
}

interface Snapshot {
  planName?: string;
  status?: string;
  cancelAtPeriodEnd: boolean;
  subscribed: boolean;
  meterAvailable: boolean;
  monthlyInput: Meter;
  monthlyOutput: Meter;
  weeklyInput: Meter;
  weeklyOutput: Meter;
  backstop?: Meter;
  monthlyResetsAt: string | null;
  weeklyResetsAt: string | null;
  monthlyDurationSeconds?: number;
  weeklyDurationSeconds?: number;
  searchesMonthly?: number;
  searches?: number;
  recentPaygCalls24h?: number;
}

type ParsedCommand<T> =
  | { ok: true; data: T }
  | { ok: false; failure?: DeeprelayCliFailure; parseError?: string };

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeDate(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function durationBetween(start: unknown, end: unknown): number | undefined {
  if (typeof start !== "string" || typeof end !== "string") return undefined;
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return undefined;
  return Math.max(1, Math.round((endMs - startMs) / 1000));
}

function toMeter(remaining: unknown, limit: unknown): Meter | null {
  const remainingValue = finiteNumber(remaining);
  const limitValue = finiteNumber(limit);
  if (remainingValue === undefined || limitValue === undefined) return null;
  return { remaining: remainingValue, limit: limitValue };
}

function meterFromUsage(limit: unknown, used: unknown): Meter | null {
  const limitValue = finiteNumber(limit);
  const usedValue = finiteNumber(used);
  if (limitValue === undefined) return null;
  if (limitValue <= 0) return { remaining: -1, limit: limitValue };
  if (usedValue === undefined) return null;
  return { remaining: Math.max(0, limitValue - Math.max(0, usedValue)), limit: limitValue };
}

function planNameFrom(sub: SubscriptionData | null): string | undefined {
  return nonEmptyString(sub?.plan?.name) ?? nonEmptyString(sub?.plan?.key);
}

function subscriptionSubscribed(sub: SubscriptionData): boolean | undefined {
  if (typeof sub.subscribed === "boolean") return sub.subscribed;
  const status = nonEmptyString(sub.status)?.toLowerCase();
  if (!status) return undefined;
  return status === "active" || status === "trialing";
}

function backstopFromSubscription(sub: SubscriptionData | null): Meter | undefined {
  const limit = finiteNumber(sub?.quota?.max_usage_micro_cents);
  const used = finiteNumber(sub?.usage?.cost_micro_cents);
  if (limit === undefined) return undefined;
  if (limit <= 0) return { remaining: -1, limit };
  if (used === undefined) return undefined;
  return { remaining: Math.max(0, limit - Math.max(0, used)), limit };
}

function snapshotFromQuota(
  quota: QuotaData,
  subscription: SubscriptionData | null,
): Snapshot | "no_subscription" | "meter_unavailable" {
  if (!quota.subscribed) return "no_subscription";
  if (quota.meter_available === false) return "meter_unavailable";

  const monthlyInput = toMeter(quota.monthly_input_remaining, quota.monthly_input_limit);
  const monthlyOutput = toMeter(quota.monthly_output_remaining, quota.monthly_output_limit);
  const weeklyInput = toMeter(quota.weekly_input_remaining, quota.weekly_input_limit);
  const weeklyOutput = toMeter(quota.weekly_output_remaining, quota.weekly_output_limit);
  if (!monthlyInput || !monthlyOutput || !weeklyInput || !weeklyOutput) {
    return "meter_unavailable";
  }

  const monthlyResetsAt =
    normalizeDate(quota.resets_at) ??
    normalizeDate(subscription?.current_period_end) ??
    normalizeDate(subscription?.usage?.period_end);
  const weeklyResetsAt =
    normalizeDate(quota.weekly_resets_at) ??
    normalizeDate(subscription?.usage?.week_resets_at);
  const monthlyDurationSeconds = durationBetween(
    subscription?.current_period_start ?? subscription?.usage?.period_start,
    subscription?.current_period_end ?? subscription?.usage?.period_end,
  );

  return {
    planName: planNameFrom(subscription),
    status: nonEmptyString(subscription?.status),
    cancelAtPeriodEnd: subscription?.cancel_at_period_end === true,
    subscribed: true,
    meterAvailable: true,
    monthlyInput,
    monthlyOutput,
    weeklyInput,
    weeklyOutput,
    backstop:
      toMeter(quota.backstop_remaining_micro_cents, quota.backstop_limit_micro_cents) ??
      backstopFromSubscription(subscription),
    monthlyResetsAt,
    weeklyResetsAt,
    monthlyDurationSeconds,
    weeklyDurationSeconds: weeklyResetsAt ? WEEK_SECONDS : undefined,
    searchesMonthly:
      finiteNumber(quota.searches_monthly) ??
      finiteNumber(subscription?.quota?.searches_monthly),
    searches:
      finiteNumber(quota.searches) ?? finiteNumber(subscription?.usage?.searches),
    recentPaygCalls24h:
      finiteNumber(quota.recent_payg_calls_24h) ??
      finiteNumber(subscription?.usage?.recent_payg_calls_24h),
  };
}

function snapshotFromSubscription(
  subscription: SubscriptionData,
): Snapshot | "no_subscription" | "meter_unavailable" {
  const subscribed = subscriptionSubscribed(subscription);
  if (subscribed === false) return "no_subscription";
  const quota = subscription.quota;
  const usage = subscription.usage;
  if (!quota || !usage) return "meter_unavailable";

  const monthlyInput = meterFromUsage(quota.input_tokens_monthly, usage.weighted_input_tokens);
  const monthlyOutput = meterFromUsage(
    quota.output_tokens_monthly,
    usage.weighted_output_tokens,
  );
  const weeklyInput = meterFromUsage(
    quota.weekly_input_tokens,
    usage.weekly_weighted_input_tokens,
  );
  const weeklyOutput = meterFromUsage(
    quota.weekly_output_tokens,
    usage.weekly_weighted_output_tokens,
  );
  if (!monthlyInput || !monthlyOutput || !weeklyInput || !weeklyOutput) {
    return "meter_unavailable";
  }

  const monthlyResetsAt =
    normalizeDate(subscription.current_period_end) ?? normalizeDate(usage.period_end);
  const weeklyResetsAt = normalizeDate(usage.week_resets_at);
  const monthlyDurationSeconds = durationBetween(
    subscription.current_period_start ?? usage.period_start,
    subscription.current_period_end ?? usage.period_end,
  );

  return {
    planName: planNameFrom(subscription),
    status: nonEmptyString(subscription.status),
    cancelAtPeriodEnd: subscription.cancel_at_period_end === true,
    subscribed: subscribed === true,
    meterAvailable: true,
    monthlyInput,
    monthlyOutput,
    weeklyInput,
    weeklyOutput,
    backstop: backstopFromSubscription(subscription),
    monthlyResetsAt,
    weeklyResetsAt,
    monthlyDurationSeconds,
    weeklyDurationSeconds: weeklyResetsAt ? WEEK_SECONDS : undefined,
    searchesMonthly: finiteNumber(quota.searches_monthly),
    searches: finiteNumber(usage.searches),
    recentPaygCalls24h: finiteNumber(usage.recent_payg_calls_24h),
  };
}

function trimFixed(value: number, digits: number): string {
  return value
    .toFixed(digits)
    .replace(/\.0+$/, "")
    .replace(/(\.\d*?)0+$/, "$1");
}

function formatTokens(value: number): string {
  const magnitude = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (magnitude >= 1_000_000_000) {
    return `${sign}${trimFixed(magnitude / 1_000_000_000, 2)}B`;
  }
  if (magnitude >= 1_000_000) {
    return `${sign}${trimFixed(magnitude / 1_000_000, 1)}M`;
  }
  if (magnitude >= 1_000) {
    return `${sign}${trimFixed(magnitude / 1_000, 1)}K`;
  }
  return `${sign}${Math.round(magnitude)}`;
}

function formatUsdFromMicroCents(microCents: number): string {
  const dollars = Math.max(0, microCents) / MICRO_CENTS_PER_USD;
  return `$${dollars.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatCount(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function buildReport(snapshot: Snapshot): UsageReport {
  const windows: UsageWindow[] = [];
  const details: UsageDetail[] = [];

  const addMeter = (
    id: string,
    label: string,
    shortLabel: string,
    meter: Meter,
    resetsAt: string | null,
    durationSeconds: number | undefined,
    summary: boolean,
  ) => {
    if (meter.limit <= 0 || meter.remaining === -1) {
      details.push({ id: `${id}_left`, label, value: "Unlimited" });
      return;
    }
    const remaining = Math.max(0, Math.min(meter.remaining, meter.limit));
    const used = meter.limit - remaining;
    const usedPct = (used / meter.limit) * 100;
    windows.push(
      windowFromUsedPct({
        id,
        label: `${label} · ${formatTokens(used)} / ${formatTokens(meter.limit)}`,
        shortLabel,
        summary,
        utilizationPct: usedPct,
        resetsAt,
        durationSeconds,
        tone: toneFromUsedPct(usedPct),
      }),
    );
  };

  addMeter(
    "monthly_input",
    "Monthly input",
    "mo in",
    snapshot.monthlyInput,
    snapshot.monthlyResetsAt,
    snapshot.monthlyDurationSeconds,
    true,
  );
  addMeter(
    "monthly_output",
    "Monthly output",
    "mo out",
    snapshot.monthlyOutput,
    snapshot.monthlyResetsAt,
    snapshot.monthlyDurationSeconds,
    true,
  );
  addMeter(
    "weekly_input",
    "Weekly input",
    "wk in",
    snapshot.weeklyInput,
    snapshot.weeklyResetsAt,
    snapshot.weeklyDurationSeconds ?? WEEK_SECONDS,
    true,
  );
  addMeter(
    "weekly_output",
    "Weekly output",
    "wk out",
    snapshot.weeklyOutput,
    snapshot.weeklyResetsAt,
    snapshot.weeklyDurationSeconds ?? WEEK_SECONDS,
    true,
  );

  if (snapshot.backstop && snapshot.backstop.limit > 0 && snapshot.backstop.remaining !== -1) {
    const remaining = Math.max(0, Math.min(snapshot.backstop.remaining, snapshot.backstop.limit));
    const used = snapshot.backstop.limit - remaining;
    const usedPct = (used / snapshot.backstop.limit) * 100;
    windows.push(
      windowFromUsedPct({
        id: "usage_backstop",
        label: `Usage backstop · ${formatUsdFromMicroCents(
          used,
        )} / ${formatUsdFromMicroCents(snapshot.backstop.limit)}`,
        shortLabel: "cap",
        summary: false,
        utilizationPct: usedPct,
        resetsAt: snapshot.monthlyResetsAt,
        durationSeconds: snapshot.monthlyDurationSeconds,
        tone: toneFromUsedPct(usedPct),
      }),
    );
  }

  if (
    snapshot.searchesMonthly !== undefined &&
    snapshot.searchesMonthly > 0 &&
    snapshot.searches !== undefined
  ) {
    const limit = snapshot.searchesMonthly;
    const used = Math.max(0, snapshot.searches);
    const usedPct = Math.min(100, (used / limit) * 100);
    windows.push(
      windowFromUsedPct({
        id: "web_searches",
        label: `Web searches · ${formatCount(used)} / ${formatCount(limit)}`,
        shortLabel: "web",
        summary: false,
        utilizationPct: usedPct,
        resetsAt: snapshot.monthlyResetsAt,
        durationSeconds: snapshot.monthlyDurationSeconds,
        tone: toneFromUsedPct(usedPct),
      }),
    );
  }

  if (!snapshot.planName) {
    details.push({
      id: "plan",
      label: "Plan",
      value: "Unavailable",
      tone: "warning",
    });
  }

  if (snapshot.recentPaygCalls24h !== undefined && snapshot.recentPaygCalls24h > 0) {
    details.push({
      id: "payg_24h",
      label: "Wallet-billed calls (24h)",
      value: formatCount(snapshot.recentPaygCalls24h),
      tone: "warning",
    });
  }

  return {
    status: "available",
    ...(snapshot.planName ? { planLabel: snapshot.planName } : {}),
    windows,
    details,
  };
}

function expandHomePath(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(home, value.slice(2));
  return path.resolve(value);
}

export function deeprelayCredentialsPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const home = resolveHomeDirectory(env, platform);
  const configured = readEnvironmentValue(env, "XDG_CONFIG_HOME")?.trim();
  const configHome = configured ? expandHomePath(configured, home) : path.join(home, ".config");
  return path.join(configHome, "deeprelay", "credentials.json");
}

async function readCredentials(filePath: string): Promise<Credentials | null> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("Could not read the DeepRelay credentials file.");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // A JSON parser error could quote the credential near the invalid character.
    return null;
  }
  const parsed = credentialsSchema.safeParse(raw);
  if (!parsed.success) return null;
  const credentials = parsed.data;
  const hasKey =
    nonEmptyString(credentials.api_key) !== undefined ||
    nonEmptyString(credentials.inference_api_key) !== undefined;
  return hasKey ? credentials : null;
}

function sessionUsesDeeprelay(
  scope: Extract<UsageScope, { kind: "session" }>,
): boolean {
  const model = scope.model?.trim().toLowerCase();
  if (
    model &&
    (model === "deeprelay" ||
      model.startsWith("deeprelay/") ||
      model.includes("/deeprelay/"))
  ) {
    return true;
  }
  if (readEnvironmentValue(scope.env, "DEEPRELAY_API_KEY")?.trim()) return true;
  for (const name of [
    "DEEPRELAY_API_BASE",
    "OPENAI_BASE_URL",
    "OPENAI_API_BASE",
    "ANTHROPIC_BASE_URL",
  ]) {
    const value = readEnvironmentValue(scope.env, name)?.trim();
    if (value && value.toLowerCase().includes("deeprelay")) return true;
  }
  return false;
}

function locatorEnvironment(env: Record<string, string>): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of [
    "HOME",
    "USERPROFILE",
    "USER",
    "APPDATA",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
  ]) {
    const value = readEnvironmentValue(env, name)?.trim();
    if (value) result[name] = value;
  }
  return result;
}

async function discoverAccounts(scope: UsageScope): Promise<UsageAccount[]> {
  if (scope.kind === "session" && !sessionUsesDeeprelay(scope)) return [];

  const hostEnv = process.env;
  const hostKey = readEnvironmentValue(hostEnv, "DEEPRELAY_API_KEY")?.trim();
  if (scope.kind === "session") {
    const sessionKey = readEnvironmentValue(scope.env, "DEEPRELAY_API_KEY")?.trim();
    // fetch() runs the CLI with the daemon environment, so an unrelated session key
    // cannot be queried here.
    if (sessionKey && sessionKey !== hostKey) return [];
  }

  if (hostKey) {
    const apiBase =
      readEnvironmentValue(hostEnv, "DEEPRELAY_API_BASE")?.trim() || DEFAULT_API_BASE;
    return [
      {
        key: hashAccountKey(["env", apiBase].join("\0")),
        input: { store: "env", apiBase },
      },
    ];
  }

  const envForStore =
    scope.kind === "session" ? { ...hostEnv, ...locatorEnvironment(scope.env) } : hostEnv;
  const credentialsPath = deeprelayCredentialsPath(envForStore);
  const credentials = await readCredentials(credentialsPath);
  if (!credentials) return [];

  const apiBase =
    nonEmptyString(credentials.api_base) ??
    readEnvironmentValue(envForStore, "DEEPRELAY_API_BASE")?.trim() ??
    DEFAULT_API_BASE;
  const accountId = nonEmptyString(credentials.api_key_id);
  const identity =
    accountId ?? nonEmptyString(credentials.issued_at) ?? "credentials";
  const input: UsageInput = {
    store: "file",
    path: credentialsPath,
    apiBase,
    ...(accountId ? { accountId } : {}),
  };
  return [
    {
      key: hashAccountKey(["file", credentialsPath, apiBase, identity].join("\0")),
      input,
    },
  ];
}

function parseCliJson<T>(
  result: PromiseSettledResult<{ stdout: string; stderr: string }>,
  schema: z.ZodType<T>,
  label: string,
): ParsedCommand<T> {
  if (result.status === "rejected") {
    return { ok: false, failure: describeCliFailure(result.reason) };
  }
  const text = result.value.stdout.replace(/^\uFEFF/, "").trim();
  if (!text) {
    return { ok: false, parseError: `DeepRelay CLI returned no output for ${label}.` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, parseError: `DeepRelay CLI returned invalid JSON for ${label}.` };
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, parseError: `Unexpected output from DeepRelay CLI for ${label}.` };
  }
  return { ok: true, data: parsed.data };
}

function rejectedStatus(failure: DeeprelayCliFailure): 401 | 403 | null {
  const text = failure.text;
  if (/(not authenticated|no credentials|unauthorized|\b401\b)/i.test(text)) return 401;
  if (/(forbidden|\b403\b|billing:read|missing scope|insufficient scope)/i.test(text)) {
    return 403;
  }
  return null;
}

async function fetchUsage(value: unknown, settings: SettingsHandle): Promise<UsageReport> {
  const input = usageInputSchema.parse(value);

  if (input.store === "env") {
    if (!readEnvironmentValue(process.env, "DEEPRELAY_API_KEY")?.trim()) {
      throw new Error("DeepRelay DEEPRELAY_API_KEY is no longer set. Refresh Usage.");
    }
  } else {
    if (readEnvironmentValue(process.env, "DEEPRELAY_API_KEY")?.trim()) {
      throw new Error(
        "DeepRelay now uses DEEPRELAY_API_KEY instead of the stored login. Refresh Usage.",
      );
    }
    const credentials = input.path ? await readCredentials(input.path) : null;
    if (!input.path || !credentials) {
      throw new Error("DeepRelay login store no longer exists. Refresh Usage.");
    }
    const apiBase =
      nonEmptyString(credentials.api_base) ??
      readEnvironmentValue(process.env, "DEEPRELAY_API_BASE")?.trim() ??
      DEFAULT_API_BASE;
    if (apiBase !== input.apiBase) {
      throw new Error("DeepRelay login base changed. Refresh Usage.");
    }
    if (input.accountId && nonEmptyString(credentials.api_key_id) !== input.accountId) {
      throw new Error("DeepRelay login changed accounts. Refresh Usage.");
    }
  }

  let configured = "";
  try {
    const state = await settings.read();
    if (state.status === "ready") configured = state.values.cliPath;
  } catch {
    // An unreadable settings document falls back to CLI autodetection.
  }

  const resolution = resolveDeeprelayCli(configured, process.env);
  if (!resolution.ok) return { status: "error", error: resolution.error };

  const cliEnv: NodeJS.ProcessEnv =
    input.store === "file" && input.path
      ? {
          ...process.env,
          XDG_CONFIG_HOME: path.dirname(path.dirname(input.path)),
        }
      : process.env;

  const [quotaResult, subscriptionResult] = await Promise.allSettled([
    runDeeprelayCli(resolution.command, ["quota", "--output", "json"], cliEnv),
    runDeeprelayCli(
      resolution.command,
      ["billing", "subscription", "--output", "json"],
      cliEnv,
    ),
  ]);

  const quotaParsed = parseCliJson(quotaResult, quotaSchema, "quota");
  const subscriptionParsed = parseCliJson(
    subscriptionResult,
    subscriptionSchema,
    "billing subscription",
  );
  const quotaRejected =
    !quotaParsed.ok && quotaParsed.failure ? rejectedStatus(quotaParsed.failure) : null;
  const subscriptionRejected =
    !subscriptionParsed.ok && subscriptionParsed.failure
      ? rejectedStatus(subscriptionParsed.failure)
      : null;

  if (!quotaParsed.ok && !subscriptionParsed.ok) {
    const rejected = quotaRejected ?? subscriptionRejected;
    if (rejected) return unavailable({ kind: "rejected", status: rejected });

    const message = !quotaParsed.ok
      ? quotaParsed.failure
        ? formatCliFailure(quotaParsed.failure)
        : quotaParsed.parseError ?? "DeepRelay quota command failed."
      : subscriptionParsed.failure
        ? formatCliFailure(subscriptionParsed.failure)
        : subscriptionParsed.parseError ?? "DeepRelay subscription command failed.";
    return { status: "error", error: message };
  }

  const quotaData = quotaParsed.ok ? quotaParsed.data : null;
  const subscriptionData = subscriptionParsed.ok ? subscriptionParsed.data : null;
  const snapshot = quotaData
    ? snapshotFromQuota(quotaData, subscriptionData)
    : subscriptionData
      ? snapshotFromSubscription(subscriptionData)
      : null;

  if (snapshot === "no_subscription") {
    return unavailable({ kind: "no_quota", detail: "No active DeepRelay subscription." });
  }
  if (snapshot === "meter_unavailable") {
    return unavailable({
      kind: "no_quota",
      detail: "DeepRelay usage meter is unavailable.",
    });
  }
  if (!snapshot) {
    const rejected = quotaRejected ?? subscriptionRejected;
    if (rejected) return unavailable({ kind: "rejected", status: rejected });
    return { status: "error", error: "DeepRelay CLI did not return usable quota data." };
  }
  if (snapshot.subscribed && !snapshot.meterAvailable) {
    return unavailable({
      kind: "no_quota",
      detail: "DeepRelay usage meter is unavailable.",
    });
  }
  return buildReport(snapshot);
}

export function createDeeprelayUsageSource(
  settings: SettingsHandle,
): UsageSourceRegistration {
  return {
    id: "deeprelay-usage",
    label: "DeepRelay",
    icon: "icon.svg",
    input: usageInputSchema,
    discover: (scope) => discoverAccounts(scope),
    fetch: (value) => fetchUsage(value, settings),
  };
}
