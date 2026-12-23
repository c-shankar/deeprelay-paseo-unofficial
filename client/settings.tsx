import { useRef, useState } from "react";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  useToast,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { cliStatusRpc } from "../shared/cli-status";
import { deeprelaySettings } from "../shared/settings";

const SOURCE_LABEL: Record<"setting" | "env" | "path" | "default", string> = {
  setting: "from this setting",
  env: "from DEEPRELAY_CLI",
  path: "found on PATH",
  default: "found in a common install location",
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function DeeprelaySettingsScreen() {
  const settings = useSettings(deeprelaySettings);
  const checkCliStatus = useRpc(cliStatusRpc);
  const toast = useToast();
  const [draft, setDraft] = useState<string | null>(null);
  const inputRef = useRef<SettingsInputHandle>(null);
  const revision = settings.status === "ready" ? settings.revision : null;

  const statusQuery = useQuery({
    queryKey: ["deeprelay-usage", "cli-status", revision],
    queryFn: () => checkCliStatus({}),
    enabled: settings.status === "ready",
  });

  if (settings.status === "loading") {
    return (
      <SettingsSection title="DeepRelay">
        <SettingsRow label="CLI" hint="Loading settings…" />
      </SettingsSection>
    );
  }

  if (settings.status !== "ready") {
    return (
      <SettingsSection title="DeepRelay">
        <SettingsRow label="CLI" error={settings.error} />
        <SettingsAction label="Try again" actionLabel="Reload" onPress={settings.reload} />
        {settings.status === "invalid" ? (
          <SettingsAction
            label="Restore defaults"
            actionLabel="Reset"
            onPress={settings.reset}
          />
        ) : null}
      </SettingsSection>
    );
  }

  const { values, revision: currentRevision, saving, saveError, save } = settings;
  const current = draft ?? values.cliPath;
  const dirty = current.trim() !== values.cliPath;
  const status = statusQuery.data;

  let statusHint = "Checking the daemon for the deeprelay CLI…";
  let statusError: string | null = null;
  if (statusQuery.error) {
    statusHint = "Could not check the deeprelay CLI.";
    statusError = errorMessage(statusQuery.error);
  } else if (status) {
    if (status.available && status.effective) {
      const source = status.source ? SOURCE_LABEL[status.source] : "autodetected";
      const version = status.version ? ` · v${status.version}` : "";
      statusHint = `${status.effective} · ${source}${version}`;
    } else {
      statusHint = "No deeprelay CLI is available yet.";
      statusError = status.error ?? "DeepRelay CLI not found.";
    }
  }

  async function apply(raw: string) {
    const cliPath = raw.trim();
    if (cliPath === values.cliPath) {
      setDraft(null);
      inputRef.current?.replaceText(values.cliPath);
      return;
    }
    const ok = await save({ ...values, cliPath }, currentRevision);
    if (ok) {
      setDraft(null);
      inputRef.current?.replaceText(cliPath);
      toast.show("DeepRelay settings saved.", { variant: "success" });
      void statusQuery.refetch();
    } else {
      toast.error("Failed to save DeepRelay settings.");
    }
  }

  function reset() {
    inputRef.current?.replaceText("");
    setDraft("");
    void apply("");
  }

  return (
    <SettingsSection
      title="DeepRelay"
      info="DeepRelay plan and quota usage appears in Plan usage and the sidebar. The daemon reads it by running the deeprelay CLI; no credentials are stored by this plugin."
    >
      <SettingsCard>
        <SettingsRow label="Detected CLI" hint={statusHint} error={statusError} />
        <SettingsInput
          ref={inputRef}
          label="CLI path or command"
          hint="Leave blank to autodetect on PATH and common install locations. You can enter an absolute path or a command name."
          error={saveError}
          initialValue={values.cliPath}
          placeholder="deeprelay or /full/path/to/deeprelay"
          onChangeText={setDraft}
          disabled={saving}
        />
        <SettingsAction
          label="Apply"
          actionLabel={saving ? "Saving…" : "Save"}
          disabled={saving || !dirty}
          onPress={() => void apply(current)}
        />
        <SettingsAction
          label="Autodetect"
          actionLabel="Clear path and autodetect"
          disabled={saving || current.trim() === ""}
          onPress={reset}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
