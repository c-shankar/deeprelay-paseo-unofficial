import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const cliStatusRpc = defineRpc({
  name: "deeprelay.cli_status",
  input: z.object({}).strict(),
  output: z
    .object({
      configured: z.string(),
      effective: z.string().nullable(),
      source: z.enum(["setting", "env", "path", "default"]).nullable(),
      available: z.boolean(),
      version: z.string().nullable(),
      error: z.string().nullable(),
    })
    .strict(),
});
