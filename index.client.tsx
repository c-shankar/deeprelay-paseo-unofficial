import type { PluginClientContext } from "@getpaseo/plugin/client";
import { DeeprelaySettingsScreen } from "./client/settings";

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: "cli",
    title: "DeepRelay",
    icon: "Gauge",
    Component: DeeprelaySettingsScreen,
  });
  client.addCommandCenterItem({
    id: "deeprelay-settings",
    title: "Open DeepRelay quota settings",
    icon: "Gauge",
    context: "global",
    keywords: ["deeprelay", "quota", "usage", "cli", "path"],
    onSelect({ openSettings }) {
      openSettings("cli");
    },
  });
  return () => {};
}
