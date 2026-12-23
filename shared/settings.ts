import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Host-scoped DeepRelay settings. `cliPath` overrides CLI autodetection. An empty
 * string means Paseo looks at DEEPRELAY_CLI, PATH, and common install locations.
 */
export const deeprelaySettings = defineSettings({
  id: "cli",
  scope: "host",
  version: 1,
  schema: z.object({
    cliPath: z
      .string()
      .trim()
      .default("")
      .describe("Path or command name of the deeprelay CLI; empty means autodetect"),
  }),
});
