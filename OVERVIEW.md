DeepRelay shows your DeepRelay subscription plan and remaining quotas in Paseo's Plan usage and sidebar. The card lists the monthly and weekly input and output token allowances, the usage backstop, web searches, and reset times with used and limit amounts inline before the percentage used, and reports wallet-billed calls (24h) when present.

The daemon reads quota data by running the installed deeprelay CLI with `deeprelay quota --output json` and `deeprelay billing subscription --output json`. The client never runs the CLI or stores credentials. Quota reports refresh on Paseo's normal usage schedule.

Setup requires the deeprelay CLI and a login created with `deeprelay login` on the daemon host, or `DEEPRELAY_API_KEY` in the daemon environment. The CLI is autodetected from `DEEPRELAY_CLI`, PATH, and common install locations on Windows, macOS, and Linux. If autodetection fails, set an absolute path or command name in Settings → Plugins → DeepRelay.

The plugin settings store one host-scoped value: the optional CLI path override. The plugin reads the deeprelay credential store only to discover the local login identity; it does not store, log, or return credentials. It sends no data anywhere else, and the CLI itself contacts the configured DeepRelay API when its quota commands run. The plugin requires Paseo 0.22.4 or later on the daemon and app.
