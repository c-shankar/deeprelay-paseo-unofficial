import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginSettings } from "@getpaseo/plugin/server";
import type { cliStatusRpc } from "../shared/cli-status";
import { deeprelaySettings } from "../shared/settings";
import {
  describeCliFailure,
  formatCliFailure,
  readDeeprelayCliVersion,
  resolveDeeprelayCli,
} from "./cli";

type SettingsHandle = PluginSettings<typeof deeprelaySettings.schema>;
type StatusOutput = RpcOutput<typeof cliStatusRpc>;

export function createCliStatusHandler(settings: SettingsHandle) {
  return async (): Promise<StatusOutput> => {
    let configured = "";
    try {
      const state = await settings.read();
      if (state.status === "ready") configured = state.values.cliPath.trim();
    } catch {
      // Report autodetection when the settings document cannot be read.
    }

    const resolution = resolveDeeprelayCli(configured, process.env);
    if (!resolution.ok) {
      return {
        configured,
        effective: null,
        source: resolution.source,
        available: false,
        version: null,
        error: resolution.error,
      };
    }

    try {
      const version = await readDeeprelayCliVersion(resolution.command, process.env);
      return {
        configured,
        effective: resolution.command,
        source: resolution.source,
        available: true,
        version,
        error: null,
      };
    } catch (error) {
      const failure = describeCliFailure(error);
      return {
        configured,
        effective: resolution.command,
        source: resolution.source,
        available: false,
        version: null,
        error: `DeepRelay CLI was found but --version failed: ${formatCliFailure(failure)}`,
      };
    }
  };
}
