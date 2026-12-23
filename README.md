# DeepRelay usage plugin for Paseo

Adds DeepRelay plan and quota reporting to Paseo's **Plan usage** modal and sidebar.

## What it shows

- Plan name in the usage card header
- Monthly and weekly input and output token quotas
- Usage backstop (dollar cap)
- Web search allowance when the plan includes one
- Reset times on each quota window
- A warning when wallet-billed calls occurred in the last 24 hours

Used and limit amounts are shown inline on each row, for example `Monthly input · 12.9M / 500M` with `2.6% used` on the right. The four token quotas are summary windows by default; you can toggle or repin any window in Plan usage.

## Requirements

- Paseo 0.22.4 or later (daemon and app)
- The `deeprelay` CLI installed on the daemon host
- A DeepRelay login on that host: `deeprelay login`, or `DEEPRELAY_API_KEY` in the daemon environment

The plugin reads quota data by running:

```bash
deeprelay quota --output json
deeprelay billing subscription --output json
```

## CLI autodetection and path override

The daemon resolves the CLI in this order:

1. The saved **CLI path or command** in **Settings → Plugins → DeepRelay** (also reachable from the Command Center item **Open DeepRelay quota settings**)
2. `DEEPRELAY_CLI` in the daemon environment
3. `deeprelay` on `PATH`
4. Common install locations (for example `%LOCALAPPDATA%\Programs\deeprelay\deeprelay.exe` on Windows)

If autodetection fails, enter an absolute path or command name in the plugin settings. The settings screen shows the resolved CLI, where it came from, and its version.

The plugin stores only the optional host-scoped CLI path in `$PASEO_HOME/plugin-settings/deeprelay-usage/cli.json`. It reads the DeepRelay credentials file only to find the active login; it never stores, logs, or returns credentials.

## Development

```bash
npm install
npm run typecheck
paseo plugin install /absolute/path/to/deeprelay-usage
paseo plugin reload deeprelay-usage
paseo usage ls --refresh
paseo plugin logs deeprelay-usage
```
