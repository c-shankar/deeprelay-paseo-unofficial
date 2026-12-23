import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createCliStatusHandler } from "./server/status";
import { createDeeprelayUsageSource } from "./server/usage";
import { cliStatusRpc } from "./shared/cli-status";
import { deeprelaySettings } from "./shared/settings";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(deeprelaySettings);
  server.registerUsageSource(createDeeprelayUsageSource(settings));
  server.handle(cliStatusRpc, createCliStatusHandler(settings));
  return () => {};
}
