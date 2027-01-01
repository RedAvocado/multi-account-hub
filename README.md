<p align="center"><img src="assets/banner.png" alt="DittoDub logo above the title Multi-Account Hub" width="100%"></p>

One always-on computer holds all your Claude, Codex, Gemini and Grok accounts. Every
computer you work on connects to it with its own key: laptops, desktops,
servers. T3 Code shows each account's remaining usage and can spend Codex reset
credits from its usage panel.

It works for one person or for many:

- **Solo.** Sign each account in once, on one machine at home, and use them all
  from every computer you own.
- **Many solos, one hub.** Each person connects their own accounts, and those
  accounts stay theirs: only that person's computers use them. One hub runs
  everyone's setup, so nobody keeps their own box alive.

Run it privately over **Tailscale**, or add an optional **website** where people
sign in with Google, connect their computers and add their own accounts.

<p align="center"><a href="assets/multi-account-hub.mp4"><img src="assets/video-poster.png" alt="Watch the 32-second tour of Multi-Account Hub" width="480"></a><br><sub>Music: "Mechanichal Meaning of a Peanut" by Lemoneight, <a href="https://creativecommons.org/licenses/by/3.0/">CC BY 3.0</a></sub></p>

## Inspired by T3 Code

We spend our days in [T3 Code](https://t3.codes), and this hub grew out of it.
Theo's guide, [How I manage 7 Claude and 3 Codex accounts across 12+ computers](https://gist.github.com/t3dotgg/59a521d2ee8d70aaf90e280c175072af),
lays out the idea:

- Sign every account into one always-on box at home running
  [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI).
- Point every machine at it over Tailscale.
- Let T3 Code read each account's limits through its **Usage providers**
  setting.

We wanted that for several people, each with their own accounts, without
everyone running a box. T3 Code shaped the result in three ways:

- **Usage where you work.** The hub speaks the CLIProxy usage API that T3 Code's
  usage panel reads. Each computer sees its accounts' live limits, reset times
  and banked Codex resets, and can redeem a reset without leaving T3.
- **Setup by prompt.** To connect a computer, paste one prompt into the coding
  agent you already use. The agent runs the setup script, which adds **HUB
  Codex** and **HUB Claude** providers to T3 Code and turns on usage.
- **Same rules as the guide.** One home machine, no datacenter sign-ins,
  session affinity so prompt caches stay warm, and Codex over WebSockets.

What the hub adds:

- **Accounts stay personal.** An account is used only for the person who
  connected it, and administrators can't change that. Its owner can choose to
  share it, but nothing is shared by default.
- **A key per computer.** Every computer gets its own key, and any one can be
  revoked without touching the others. The hub stores only hashes.
- **Watchdog and alerts.** A cron watchdog restarts stopped services and posts
  to Discord when a service, the public route or an account's sign-in needs
  attention.

> [!WARNING]
> Routing subscriptions through a proxy may break a provider's terms, and
> accounts can be banned. Keep Theo's two rules: use your subscriptions for
> your own work, never to serve anyone else's traffic, and use Claude
> subscriptions only from Claude Code. Run the hub at home, never on a VPS or
> behind a VPN.

<p align="center"><img src="assets/portal.png" alt="The hub website: usage per account and computer setup" width="760"></p>

## How it works

```
 T3 Code · Codex CLI · Claude Code      (one key per computer)
                 │
     Tailscale  ─┴─  or Cloudflare Tunnel + website
                 │
   gateway       checks the key → member → that member's accounts
                 │                (member keys never leave the hub)
   CLIProxyAPI   + key router: picks one of the member's accounts,
                 │               keeps sessions on the same account
   Anthropic · OpenAI · Google (Gemini) · xAI (Grok)
```

| Piece | What it does |
| --- | --- |
| `team-gateway.cjs` | The only listener clients reach. Authenticates computer keys, exposes only the model, usage and reset endpoints, and streams without logging bodies. |
| CLIProxyAPI + key router | Pinned upstream builds with local patches (`upstream/`) so each member can use only the accounts assigned to them. Requests fail closed if routing is unavailable. |
| `portal/` | Optional website: Google sign-in, setup prompts, connecting accounts, access settings and computers. |
| `hub-admin.py` | Members, computers and account sharing from the hub's terminal. This is everything a Tailscale-only hub needs. |
| `deploy/` | Runs the gateway, website and monitor under a small supervisor so new code goes live without dropping requests, and lets a hub follow a Git branch. See [deploy/README.md](deploy/README.md). |
| `workers/` | Optional keys for headless automation, with an admin API to issue and disable them. Workers are not members. See [workers/README.md](workers/README.md). |
| `watchdog.py`, `portal/run-monitor.cjs` | Availability checks, account sign-in health and Discord alerts. |
| `onboarding/`, `scripts/configure-t3-usage.cjs` | Client setup the hub serves with its own address filled in. |

### Gateway performance and accounting

The gateway forwards the original WebSocket frames. Its observer can use
[optional Rust helpers](rust/README.md) to decode metadata, classify event
batches and coordinate usage updates while old and new workers overlap.
Install the helpers on each target architecture before enabling them.
With no native modules installed, the JavaScript observer still works.
Concurrent processes need the native publisher on every writer to share
the same lock.

Background workers prepare metrics and filter large model lists. The
gateway reserves activity files asynchronously. Diagnostics expose queue
pressure, failures and fallback counts. For troubleshooting, set
`HUB_BACKGROUND_METRICS=0`, `HUB_BACKGROUND_CATALOG=0` or
`HUB_PREPARE_ACTIVITY=0` independently before starting a worker.

The [example proxy configuration](examples/guarded-config.example.yaml)
enables Zstandard for eligible Codex HTTP request bodies of at least
262,144 bytes when compression reduces size. The proxy can retry once in
plain JSON on HTTP 400 or 415. Existing installations must update their
private configuration separately. The example keeps upstream WebSocket
reuse and incremental forwarding off. Model selection and session affinity
remain independent of compression.

Claude upstream compression stays off by default. With the existing
`upstream.claude.upstream-request-compression` setting enabled, the proxy
tries fast gzip for eligible requests of 256 KiB through 32 MiB. It checks
three small samples, requires at least a third saved on the final body and
allows two concurrent large encodes. Busy encoders, larger requests and
poor compression leave the original request available for immediate use.
Small requests retain the existing behavior. A rejected encoding can retry
once with the original bytes. This affects the proxy-to-provider leg only.

For Codex WebSocket tool repair, each session now takes one of 128 locks.
The same session keeps its commit and cleanup ordering. Sessions that hash
to the same lock can still wait for one another.

#### Measuring latency and prompt caching

Run the read-only analyzer on the hub, or pass the five-minute history on
standard input with `-`. No provider request or running service change is needed.

```bash
python3 -IB scripts/hub-latency.py ~/.local/share/cliproxy-hub/metrics-history.json --hours 6
```

The report pools histograms and drops groups below five calls. Check the
bucket and sample counts. Upload groups use mean bytes in five-minute
windows. They cannot attribute delays to a specific request. A gateway
first event can be metadata. Incremental WebSocket bytes can be much
smaller than the reconstructed HTTP body sent upstream.

The patched Go proxy also supports optional `HUB_PERF_AGGREGATES=1`.
When enabled at process start, it emits one `hub_5m` info line per provider
per five-minute interval with at least five completed attempts. Only totals
and histograms for Codex, Claude and Antigravity are emitted. No session
identifiers, models, headers or content are included. Incomplete intervals
are discarded on exit. This is independent of accounting and routing.

- Compare `usage_samples` with successful attempts. For valid reported
  input totals, divide `read_tokens` by `input_tokens` to estimate the
  share of input tokens read from cache. Cache writes are separate. Missing
  or inconsistent totals are excluded. Unreported cache detail can still
  understate reuse. This is a token ratio, not the fraction of calls hitting cache.
- HTTP sends include encoding retries and redirects. Known sizes are declared
  body lengths after encoding. Unknown lengths have a separate count.
  Sends and completions can fall in different intervals.
- Histograms use disjoint bins with inclusive upper bounds of 10, 50, 250,
  1000, 3000, 10000 and 30000 ms, then overflow. `to_first_dispatch_ms`
  starts at executor reporter creation and ends at the first HTTP send.
  `to_2xx_headers_ms` includes connection setup, upload and the wait for
  response headers. `reporter_ttft_ms` uses the provider reporter's first
  token or first packet timing. These phases can overlap. None isolates
  model queue time.

For validation, start with a separate instance and synthetic requests.
Compare like workloads before and after each change. Watch first-event
percentiles, errors, retries, disconnects, cache coverage and CPU. If any
regress, route new sessions to the previous build and drain the candidate
before retirement. Keep the old artifacts and settings together. Replacing
the router clears in-memory bindings and can temporarily cool the cache.

### Choosing an account

New sessions use a weighted choice among the member's permitted, available
accounts. More remaining quota gets more weight, which spreads load. When quota
is ahead of its reset schedule, its weight instead reflects how quickly the
usable quota needs to be spent before renewal, capped at eight times a full,
unhurried account's weight. This lets even a partly spent account renewing in
a few hours lead over a fuller account renewing next week. The fuller account
still gets a share. Five-hour windows don't add this pull, because
their capacity comes back within hours. Every applicable window counts, so an
empty weekly quota cannot be offset by a full five-hour quota. Claude
model-specific limits apply only to that model family; Cowork limits do not
constrain coding requests.

New sessions avoid accounts within a 3% reserve when healthier accounts are
available. Healthy sessions usually stay on the same account for prompt
caching, with a one-hour idle timeout. A warm OAuth fallback can stay bound
when a primary returns. If the bound account has at most 3% remaining,
the router checks for a known healthy replacement in the eligible priority
tier. Unknown quota alone does not force this switch. An expiring quota
window at the maximum spending pace can also move healthy sessions.
A provider quota rejection before
streaming also retries another available account. Responses already streaming
are not replayed, which avoids duplicate output or tool calls.

Provider credits are a fallback. Some Codex accounts carry promotional or
purchased credits that let the provider keep serving an account after its plan
quota is used up. The router spends them only when every plan the member may
use for that provider is used up: until then, a used-up account stays out of
rotation even if it has credits. Primary accounts' credits are used before
access accounts'. A session on credits moves back to plan quota as soon as any
permitted plan has headroom again. Missing, stale or capped credit data never
counts as usable. Claude's equivalent, extra usage, is billed and stays off (see
below), so Claude accounts never fall back to credits.

The Usage section shows each account's credit balance, every grant with its
expiry date, and a provider total. The monitor compares credit balances on
every quota refresh. When an account's balance starts falling, Discord gets one
alert per spending episode (an episode ends after an hour without spending).
The alert says whether the hub fell back to credits or whether other plans
still had quota, which points to use outside the hub. The private
`credit-usage-watcher.json` keeps balances across restarts.

A transient upstream error (5xx or network) parks an account for 5 seconds
(`transient-error-cooldown-seconds` in `guarded-config.yaml`). When a member's
only usable accounts are parked like this, the request waits for the earliest
one to return, bounded by `max-retry-interval`, instead of failing with
`auth_unavailable`.

The monitor refreshes private quota data roughly once a minute into
`routing-usage.json`; selection makes no provider calls. Observations older
than three minutes become unknown, rather than looking like unlimited quota
or locking users out. Unknown accounts together receive at most 20% of new
sessions when known healthy alternatives exist. Missing telemetry preserves
existing session bindings and falls back to equal weighting for new sessions.

Weights use relative percentages, without guessing different plans' token
capacities. Accounts with banked Codex resets expiring within seven days receive
up to 4× the weight for new sessions. When a used account's next available
banked reset expires within 48 hours, routing treats that expiry as the account's
renewal deadline and applies the same spend-rate score as a normal renewal,
without multiplying by the low-headroom penalty again or stacking the broader
credit bonus. More available credits and nearer expirations strengthen
the preference, while actual quota and the 3% admission reserve still apply.
Credit details refresh every five minutes and when the available count changes,
with a separate 15-minute freshness limit. An uncertain count change suppresses
the credit bonus. Account priority and primary/access permissions still apply.
Replacing the plugin resets its in-memory bindings once.

The background monitor automatically redeems available banked Codex reset
credits 60 seconds before each credit expires, for every connected, enabled
Codex account, including accounts without member assignments. It discovers
accounts every 30 seconds, refreshes credit details every five minutes, and
checks known deadlines every second. Starting or waking inside the final
minute triggers an immediate attempt. The private `reset-credit-watcher.json`
stores deadlines and outcomes across restarts. Manual and automatic redemption
share a stable provider request ID, so retries cannot spend the same credit twice.
Transient failures and `nothing_to_reset` retry within the remaining minute;
provider retry hints are honored. Discord reports confirmed redemptions,
unavailable credits and missed expirations through the existing durable outbox.
On any day with a scheduled redemption, Discord also gets one summary at 9:00 AM
Mountain time (or at the first refresh after that, if the monitor was down)
listing each account's redemption and expiry time.
If the provider has nothing to reset, the credit can still expire unused.
Only a confirmed successful reset followed by verified usable quota clears a
routing cooldown. This service never buys credits or interrupts model streams.

A Codex account that runs out stays out of rotation until the reset time the
provider gave. If the provider refills the plan sooner, the monitor puts the
account back into rotation within a few minutes. It needs two usage readings in
a row with at least 5% left and then a fresh check that the provider allows
requests. Paused accounts, holds ending within ten minutes and holds with other
causes are left alone. Each account is tried at most once every 15 minutes.

Claude banked limit resets are shown the same way. The hub reads them with
each Claude usage read (`/api/oauth/usage?cedar_ember=1`) and shows them on the
website, in `/v1/usage` (`bankedResets`, `resetExpirations[]`, `resetGrants[]`)
and, in Anthropic's own `cedar_ember` shape, to clients that read Claude usage
through the hub. They cannot be redeemed by the hub, the API or Claude Code:
sign in to the account at claude.ai/settings/usage and click "Reset for free".
So the monitor reminds instead. Discord gets a 9:00 AM Mountain digest on days
a Claude reset expires, then reminders 30, 10 and 5 minutes before each
expiry, each with that link. A reset redeemed by hand stops its reminders at
the next usage reading. Grants come from the usage service's shared readings,
so reminders add no provider reads for accounts the hub polls. State is kept in
`claude-reset-watcher.json`.

Discord also gets a notice each time a connected account's weekly or monthly
limit resets: on schedule, through a banked reset, or early by the provider. It
names the account and gives the percentage left just before the reset, the
percentage left now and the next reset time. Two readings must agree, so it
arrives a minute or more after the reset. Five-hour windows are not announced.
Baselines are kept in `usage-reset-watcher.json`.

The website's Usage section shows quota percentage points burned per ten
minutes (averaged over the last 30 minutes), per hour (last hour), and per day
(last 24 hours). Each account uses its longest general quota window so overlapping
limits are not added together. The monitor samples in the background and keeps
one day of private history across restarts. Refills, reset crossings and gaps
longer than three minutes are excluded. Rates start after five observed minutes;
partial windows show their observed duration as history builds.

The monitor also checks each readable Codex and Claude plan every fifteen
minutes. It stores a private baseline, detects upgrades or downgrades, and
queues one Discord alert per observed transition; the Usage page immediately
uses the newly reported plan size when calculating the weighted overall bar.

The team leaderboard shows requests, bytes and reported tokens by authenticated
member over the trailing 10 minutes, 24 hours and week. A request can be an
automated tool follow-up. Each recognized WebSocket turn counts once, including
when a turn ends early. Empty connections add no requests. HTTP byte counts
measure body bytes and WebSocket counts measure observed message payloads.
Older WebSocket activity was counted at connection close without byte totals.
Those gaps cannot be reconstructed from team-wide data.

**Token details** shows input, output, cached input and the number of reports
received for successful requests. Cached input is included in input. The gateway
uses provider-reported usage once per response, excluding failed requests and
token-count utilities. Missing or inconsistent reports, unsupported encodings
and oversized events can leave gaps. Totals are never estimated and may differ
from the provider's bill.

The leaderboard marks a total **partial** when more than 5% of all requests
lack a token report. Failed requests and requests made before tracking began
count toward that gap. Hover over the total or open **Token details** for exact
counts. Without any reports, the leaderboard shows **Tokens unavailable**.

The gateway retains activity buckets privately for 90 days. A separate private
`member-tokens.json` holds up to a week of ten-minute counters keyed by the same
member digest. It flushes about every five seconds and on orderly shutdown.
The gateway keeps no prompts, replies or credentials in either ledger. Existing
connections on a draining gateway use the accounting they started with.

With the native publisher enabled, a dedicated gateway thread saves member
activity and token reports. The gateway forwards WebSocket frames first.
The native scanner can read usage from the decoded completion it already has.
Only a member digest, completion timestamp and counters go to the writer.
The WebSocket activity batch lasts up to 500 ms. HTTP activity keeps one write
per completion, independent of token decoding. Shutdown waits for
pending accounting within a bounded grace period.

The queue holds up to 512 records, with at most 64 in flight. If the writer
stops responding or the queue fills, unsent records use the original local
ledgers. A worker crash can lose unflushed records. The gateway reports an
upper bound in `memberAccounting.uncertain` and avoids replaying an ambiguous
batch. Check `memberAccounting` for readiness, backlog and fallback counts,
`memberTokens` for report coverage and `inspector.wsUsageFaults` for scanner
errors. Worker diagnostics can lag by a second. To use the previous paths,
set `HUB_MEMBER_BACKGROUND=0` or `HUB_WS_USAGE=0` before gateway startup.
Installations without the optional native modules use the local paths.

The monitor also checks Claude's paid extra usage setting. It discovers
connected Claude accounts every minute, including disabled or unassigned ones,
and checks each account's provider setting every five minutes. For Pro and Max
accounts, it disables extra usage if enabled and verifies the change. Anthropic
does not expose that switch for Team accounts through this OAuth API: an enabled
Team setting is recorded as `team_admin_required` for a Team admin to change.
The monitor never enables billing or buys credits. Failed checks use bounded
retries and remain explicitly unverified in
the private `claude-extra-usage-policy.json` status file; they do not interrupt
model streams. This periodic check cannot prevent a charge between someone
enabling extra usage outside the hub and the next successful check.

### Gemini and Grok accounts

Google accounts (Gemini, through Antigravity sign-in) and xAI accounts (Grok)
connect like Codex and Claude: on the website choose **Gemini** or **Grok**
under **Connect an account**, or sign in from the hub terminal (step 5). Grok
uses a device code. Gemini ends on a `localhost` address that you paste back,
like Claude. Ownership, sharing and per-member routing work the same way.

Google accounts also offer Claude and GPT models. `oauth.excluded-models` in
`guarded-config.yaml` hides those, so Claude and Codex requests stay on
Claude and Codex accounts. The hub reads Gemini quota from Google like
Codex and Claude quota: Gemini accounts show 5-hour (and, where Google
reports one, weekly) usage bars on the website and in T3's usage panel, and
new Gemini sessions favor accounts with more quota left. The hub cannot read
Grok quota: Grok accounts show as connected without usage bars, aren't in
T3's usage panel, and new sessions spread evenly across them. After connecting the first
account of either kind, rerun setup on each computer. Gemini models appear
under a separate **HUB Gemini** provider in T3, which runs Google's
Antigravity CLI; Grok models appear under **HUB Codex**.

## Choose a mode

|  | Tailscale only | Website |
| --- | --- | --- |
| Who can reach it | Devices on your tailnet | Anyone on the internet (every request still needs a key) |
| Signing in | None; the hub admin issues keys | Google Workspace accounts on your domain, plus emails an admin allows (Google or password) |
| Connecting a computer | `hub-admin.py add-device`, then `setup.sh --key` | Paste the setup prompt from the website |
| Connecting provider accounts | Hub terminal, then `hub-admin.py share` | In the browser |
| Extra services | none | Cloudflare Tunnel, Google OAuth client |

Both modes share the same gateway, router, admin tool and T3 Code integration,
and you can add the website later.

## Set up a hub

The steps below are for macOS with LaunchAgents; [deploy/README.md](deploy/README.md)
covers Linux with systemd. Keep the Mac plugged in, awake and
signed in. You need Node.js 24+, Python 3.9+, Xcode Command Line Tools and Go
(the build fetches the pinned toolchain).

**1. Build.** Clone into `~/.local/share/cliproxy-hub`, install the portal's
one dependency, then build the patched proxy, router and sign-in helper.
`--prepare-only` checks the patches without compiling.

```bash
git clone https://github.com/RedAvocado/multi-account-hub ~/.local/share/cliproxy-hub
cd ~/.local/share/cliproxy-hub
npm ci --prefix portal --ignore-scripts --no-audit --no-fund
python3 scripts/build-upstream.py
```

For native inspection and coordinated usage writes, follow the
[staging build and tests](rust/README.md) before starting the gateway.

Copy the artifacts from `.build/upstream-*/artifacts`:

- `cliproxyapi-guarded` and `cliproxyapi-auth-helper` go in the hub directory.
- The router goes at `plugins/key-router.dylib`.

**2. Configure.** Copy the examples, replace every placeholder, and keep secret
files mode `0600`:

| Copy | To | Notes |
| --- | --- | --- |
| `examples/hub.tailscale.example.json` *or* `examples/hub.example.json` | `hub.json` | The mode, the address clients use, and (website only) your Google Workspace domain |
| `examples/guarded-config.example.yaml` | `guarded-config.yaml` | Proxy settings: loopback only, router on, request logging off |
| `examples/gateway-users.example.json` | `gateway-users.json` | Start with `{"users": []}`; `add-member` fills it in |
| `examples/account-ownership.example.json` | `account-ownership.json` | Who owns each provider account |

Then:

- Put the proxy's management secret in `~/.cli-proxy-api/management-key`.
- Put a Discord webhook URL in `discord-webhook-url` to get alerts.

**3. Start the services.** In copies of `examples/launchd/*.plist.example`:

1. Replace `__HOME__` and check the Node and cloudflared paths.
2. Install them in `~/Library/LaunchAgents` and `launchctl bootstrap` them.

A Tailscale-only hub needs only `proxy`, `gateway`, `monitor` and
`cli-updates`. Then add the watchdog to your crontab:

```cron
* * * * * /usr/bin/python3 $HOME/.local/share/cliproxy-hub/watchdog.py >> $HOME/.local/share/cliproxy-hub/watchdog-cron.log 2>&1
```

**4a. Tailscale.** Serve the gateway to your tailnet. Set `hubUrl` in
`hub.json` to the resulting address, such as `https://hub.your-tailnet.ts.net`.

```bash
tailscale serve --bg --https=443 http://127.0.0.1:18317
```

**4b. Website.** Create a Cloudflare Tunnel to `http://127.0.0.1:18317` (see
`examples/tunnel.example.yaml`), and a Google OAuth web client whose redirect
URI is your `hubUrl` followed by `/`. Store its `GOOGLE_CLIENT_ID` and
`GOOGLE_CLIENT_SECRET` in the private file named by
`portal.googleCredentialsFile`. Then load the `portal` and `tunnel` agents.

To serve the same website on another address, add it to `alternateUrls` and
to `portal.additionalSites`, route its hostname through the tunnel, and add
its redirect URI (by default the address followed by `/oauth/callback`) to the
Google OAuth client. Each address signs in on its own, with its own session.

```json
"alternateUrls": ["https://hub.example.net"],
"portal": {
  "workspaceDomain": "example.com",
  "additionalSites": [{"url": "https://hub.example.net"}]
}
```

**5. Add people and accounts.** Run these from the hub directory:

```bash
python3 hub-admin.py add-member alex alex@example.com --admin

# Sign a provider account in on the hub, then say who owns it and who can use it
./cliproxyapi-auth-helper -config guarded-config.yaml -codex-device-login
./cliproxyapi-auth-helper -config guarded-config.yaml -claude-login
./cliproxyapi-auth-helper -config guarded-config.yaml -antigravity-login   # Gemini (Google account)
./cliproxyapi-auth-helper -config guarded-config.yaml -xai-login           # Grok (xAI account)
python3 hub-admin.py accounts
python3 hub-admin.py share codex:alex@example.com alex personal
python3 hub-admin.py enable alex
```

A member without any accounts starts disabled until one is connected for
them, then `enable` turns them on. If an owner has chosen to share an account,
new members get it automatically. On your
own record in `gateway-users.json`, set `"owner": true` so nobody can disable
you from the website. Once the website is running, people can connect their
own accounts in the browser instead.

**6. Connect computers.**

- **Website:** sign in, click **Create setup prompt**, and paste it into the
  coding agent (Codex or Claude Code) on the computer to set up. The one
  prompt carries the full macOS install, enrollment, recovery and
  verification guide: the agent installs T3 Code if it is missing, plus
  Node.js, Codex and Claude, enrolls with the one-time code, links every
  existing MCP server, skill and plugin into the HUB homes, and confirms HUB
  Codex, Claude and Gemini in fresh conversations. On a Mac it then installs
  Mac Control Lanes through a subagent and walks the person through Full Disk
  Access and the other permissions, opening each System Settings pane next to
  a Finder window showing the app to drag in.
- **Tailscale:** run `python3 hub-admin.py add-device alex "Alex's laptop"`. It
  prints a one-time key and the command to run on that computer:

```bash
setup_dir="$(mktemp -d)" && curl -fsS https://hub.your-tailnet.ts.net/setup-provider-hub.sh -o "$setup_dir/setup.sh" && bash "$setup_dir/setup.sh" --key
```

The script creates private HUB authentication and runtime homes under
`~/.dittodub-provider-hub`, registers **HUB Codex** and **HUB Claude** in
T3 Code, syncs the advertised coding models, and registers the hub as a T3
usage source. Keep T3 Code running with Codex and Claude installed, and
Node.js 22+ available. Reruns repair sharing, migrate older installations,
sync models, and refresh usage without consuming another setup code or
replacing existing credentials.

Changing a HUB provider makes T3 stop the conversations running on it. To
update a connected computer without that, run `bash "$setup_dir/setup.sh"
--update`: it returns at once, waits under launchd or systemd for running HUB
conversations to finish, applies the update and retries on problems. Progress
is in `~/.dittodub-provider-hub/update.log`.

HUB Codex links these common files and folders to PERSONAL's `~/.codex`:
`config.toml`, `skills`, `plugins`, and `AGENTS.md`. This shares MCP
registrations, plugin installation metadata/cache, skills, instructions,
and future edits/additions. HUB Claude continues to link its skills to
`~/.claude/skills`. Missing source folders and empty config/instruction
files are created. Existing PERSONAL files are never rewritten by setup.
Changing common settings through either Codex environment changes both.

HUB `auth.json`, the device key, sessions, history, and other runtime files
stay separate. The private `codex/hub-connection.json` records the endpoint;
it contains no key. Usage setup reads the private HUB auth/device key,
never PERSONAL authentication or a credential from the shared config.
MCP registrations are shared, but integrations that store their own OAuth
credentials per home may require a separate sign-in.

T3's supported Codex `config.launchArgs` supplies explicit HUB provider,
endpoint, file-based authentication, and API-key login overrides. A stable
provider identifier unique to the HUB home avoids inheriting auth fields
from other provider tables: Codex merges tables even with CLI overrides.
Keep this generated provider definition out of PERSONAL config. Setup
rejects a collision with that identifier. The overrides contain no secrets,
follow existing user arguments, and are not duplicated on reruns. PERSONAL's
default provider and authentication are preserved. Launch Codex through the
configured HUB provider in T3; setting `CODEX_HOME` alone does not select
HUB routing.

Model discovery reads the authenticated hub `/v1/models` endpoint. OpenAI
coding models go to Codex; Anthropic Claude models go to Claude. Gemini
models from connected Google accounts go to **HUB Gemini**, which runs
Google's Antigravity CLI through T3's Antigravity driver in Gemini API key
mode: the device key is the API key and `GOOGLE_GEMINI_BASE_URL` points at
the hub, which serves the Gemini API (`/v1beta/models/gemini-*`) to device
keys sent as `x-goog-api-key`. The CLI sends model families (`gemini-4-neon`)
with the effort separately, so `oauth.model-alias.antigravity` in
`guarded-config.yaml` maps each family to its Google account model (with
`fork: true`, keeping the original IDs). Setup creates HUB Gemini once Gemini
models are advertised, installs the Antigravity CLI through T3 if needed,
converts a Codex-based HUB Gemini from older setup versions, hides
Antigravity models the hub has no account for when it is first created, and
moves Gemini models that older setup versions added to HUB Codex. Grok
models from connected xAI accounts go to HUB Codex. Image/audio
models and internal helpers are excluded. Missing coding models are added
through T3's supported custom-model settings. Existing custom models,
provider names, unrelated launch arguments, disabled states, model preferences,
and other providers are preserved. Matching providers are reused by their
configured home. Provider ID collisions, malformed launch arguments,
`shadowHomePath`, and explicit `T3CODE_CODEX_LAUNCH_ARGS` overrides are
reported for resolution rather than silently overwritten. An override
in T3's own process environment also needs to be removed there.

Migration accepts the old generated minimal HUB config or an owned HUB
config link directly to `~/.codex/config.toml` with private HUB auth/device
credentials. Before linking, it backs up the old minimal config and empty
or built-in-only folders under `~/.dittodub-provider-hub/backups`. Those
backups can contain the old device credential and remain private.
Custom HUB config, plugins, skills, or instructions (for example from
using HUB Codex before sharing existed) are merged into PERSONAL instead
of stopping setup. Missing plugin and skill files are copied, PERSONAL wins
where both differ, HUB `AGENTS.md` text is appended, and HUB
`[mcp_servers.*]` and `[plugins.*]` tables that PERSONAL lacks are appended
to `~/.codex/config.toml`. Tables that name the private HUB home or hold
credentials are never copied. Setup lists what it left behind. Both the
original HUB path and the previous PERSONAL file are kept under
`~/.dittodub-provider-hub/backups`.
Unexpected/broken links, symlinked PERSONAL source paths, unsafe private
files, and disagreeing HUB credentials are rejected. Interrupted setup
can be rerun using the saved private connection.

Both `setup-provider-hub.sh` and `setup-hub-usage.cjs` migrate the standard
HUB home. Older nonstandard Codex-only homes remain Codex-only and keep their
config; their usage and T3 startup routing are updated. Missing standard
Claude companion files are recreated without replacing existing credentials.

Setup saves explicit routing before sharing config, then refreshes T3's
provider catalog and checks enabled provider readiness and advertised
models. This refresh is discovery, not a guarantee that an existing cached
Codex process or conversation reloads its environment. Use a fresh provider
process/conversation to load the shared environment; if T3 reuses a stale
process, recover or restart that provider through T3. The installer does
not restart T3 or terminate active conversations.

#### Live model lists

New models reach connected computers without rerunning setup. Every 30 minutes
`update-clis.py` asks the providers what they serve now, updates `catalogs/`
and writes a `Latest models:` line to `cli-update.log`. Each app then asks the
hub for its list, and `portal/model-lists.cjs` answers with only the models
that app can use, newest first:

| App | How it asks | Turned on by |
| --- | --- | --- |
| Codex | `GET /v1/models?client_version=...` | On by default in recent versions. |
| Claude Code | `GET /v1/models?limit=1000` | `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`, set by setup. A new model shows from the second start. |
| Antigravity | `GET /v1beta/models` | `AGY_LLM_GATEWAY_URL` and `AGY_LLM_GATEWAY_API_KEY`, set by setup. Levels of one model are grouped into its Thinking Level option. |

Each app is offered the newest model of every family, such as Opus, Astra or
Flash. Under **Models** on the website's Admin page, an administrator sees what
is left off and can add it back for everyone. The choices are kept in
`model-additions.json` on that hub. Models left off are not blocked: they still
work when named directly, and Codex keeps their settings for open sessions.

Codex silently ignores a list over 1 MiB, so the oldest GPT models are left out
once the list passes 950,000 bytes. Computers connected before December 24,
2026 need setup once more to turn on the Claude and Antigravity lists. Apps
must still be updated themselves: some models need a minimum app version.

To verify onboarding without touching user state:

```bash
node --test tests/hub_environment.test.cjs tests/model_setup.test.cjs tests/usage_setup.test.cjs
python3 tests/setup_google_test.py
python3 tests/setup_skills_test.py
HUB_TEST_CODEX_BINARY=/absolute/path/to/codex python3 tests/codex_environment_test.py
```

The optional last test launches a real Codex app-server with disposable
homes, synthetic credentials, and local mock HTTP. It checks effective
startup routing, auth isolation, and shared MCP config without a T3 session.

## Day to day

```bash
python3 hub-admin.py list                 # people and the accounts they use
python3 hub-admin.py devices [alex]       # registered computers
python3 hub-admin.py revoke-device ID     # cut off one computer
python3 hub-admin.py disable alex         # cut off a person
python3 hub-admin.py grant alex claude:alex@example.com
python3 watchdog.py --verbose             # run every check now
node issue-login-link.cjs alex@example.com # website: one-time sign-in link
```

Every member uses the same accounts by default: **Keep everyone on the same
accounts** under Team access on the website is on. One checklist applies to the
whole team, personal accounts still stay with their owners, and new members
get the same list. Per-person edits (website or `grant`/`revoke`/`set`) are
refused until it is turned off; turning it off keeps everyone's current accounts.

Administrators can allow people in from the website: under **Admin → Allow
someone to sign in**, enter an email (and a hub name for someone new). Only
allowed emails can sign in, with Google or with an email and password. A new
email becomes a member with the team's shared accounts, like `add-member`, and
can use Google sign-in even outside your workspace domain. Each allow creates a
one-time password, shown once, that works for 72 hours. The person signs in
with it, chooses their own password (12 characters or more), and the one-time
password stops working. **Reset password** issues a new one-time password and
signs out their password sessions; **Turn off password sign-in** removes it.

To take an account out of use for a while, choose a duration under **Pause an
account** (administrators, for shared accounts) or next to it under **Your
accounts** (owners). Nobody uses a paused account until the pause ends, when
the portal switches it back on automatically; **Resume now** ends it early.
Pauses last up to 30 days and are kept in `account-pauses.json`.

After changing the hub's own code, `node deploy/hub-deploy.cjs reload` puts it
into service without interrupting requests ([deploy/README.md](deploy/README.md)).

Changes apply to new requests, and requests already streaming may finish. To
retire an account, set `"disabled": true` in its file in `~/.cli-proxy-api`.
If a Codex account reports `token_invalidated`, sign it in again.

### When the hub was down

```bash
python3 scripts/hub-diagnose.py --incident          # the latest watchdog incident
python3 scripts/hub-diagnose.py --since 16:00 --until 16:20
python3 scripts/hub-diagnose.py --since=-30m
```

This prints a minute-by-minute timeline and names the most likely layer:
tunnel or internet, the proxy, a gateway stall, provider errors, or load on
the Mac. It draws on these sources, none of which hold keys or request bodies:

- `diagnostics/watchdog-*.jsonl`: every minute, each check's result, timing and
  reason, the tunnel's edge connections, host load, memory and swap, and the
  hub processes' CPU and memory. While something fails it also records TCP
  connection states on the hub ports and the busiest processes.
- `diagnostics/gateway-*.jsonl`: every 15 seconds, gateway event-loop delay,
  in-flight requests, open sockets, proxy connect time and request outcomes,
  plus one line for each failed request saying how it failed.
- `~/.cli-proxy-api/logs/main.log`: the proxy's own log (`observability.logs`
  in `guarded-config.yaml`, capped at 300 MB).
- `diagnostics/cloudflared.log`: tunnel drops and reconnects.
- `watchdog-cron.log`: incidents, failing checks with reasons, and service
  restarts with launchd's exit reason.

Diagnostics are kept for 14 days. Discord alerts name the reason for each
failing check, and the recovery notice says how long the problem lasted.

Replace the proxy binary with a new file (write it beside the old one, then
`mv`), never by copying over it. macOS kills a running program whose file is
modified in place (`OS_REASON_CODESIGNING`), which drops every open stream.

### Usage API

`GET /v1/usage` on the hub address, with a member's hub API key, returns every
account that member may use. Nobody else's accounts are included, and no
credentials or internal file names appear. Accounts are ordered by their next
`1w` reset, soonest first; those without a known `1w` reset come last.

```bash
curl -s https://hub.example.com/v1/usage -H "Authorization: Bearer $HUB_KEY"
```

Each entry in `accounts` has:

| Field | Meaning |
| --- | --- |
| `id`, `provider`, `email`, `plan` | Which account (`id` is an opaque hash). |
| `windows[]` | `label` (`5h`, `1w`, `1mo`, or a Claude model family), `remaining` percent, and `resetsAt`. |
| `burnRates` | Quota percentage points used per 10 minutes, hour and day (`tenMinutes`, `hour`, `day`), each with `percent`, `observedSeconds` and `windowSeconds`; `basis` names the window measured. `percent` is `null` until five minutes are observed. |
| `bankedResets`, `resetExpirations[]` | Codex and Claude banked resets and when each expires. |
| `resetGrants[]` | Claude only: each banked reset grant (`label`, `resetsLeft`, `expiresAt`, `clears`, `usableNow`, `requiresLimit`, `paused`). |
| `renewsAt` | When the subscription renews, if known. |
| `credits` | `balance`, `usable`, and `grants[]` with each grant's `remaining`, `granted` and `expiresAt` (Codex); Claude reports `extraUsage` instead. |
| `checkedAt`, `stale` | When the provider was last read; `stale` means the latest read failed or is old. |
| `pausedUntil` | Present while the account is paused. Paused accounts keep reporting usage. |

Burn rates use the monitor's background history, so they work without the
website being open.

`POST /v1/accounts/pause` pauses one of those accounts. Send its `id` from
`/v1/usage` with either `minutes` (1 minute to 30 days) or `until` (an ISO
time); `"until": null` resumes it now. The same rules as the website apply:
owners can pause their own accounts, and administrators can pause shared ones.
Usage-only keys can't pause.

```bash
curl -s https://hub.example.com/v1/accounts/pause -H "Authorization: Bearer $HUB_KEY" \
  -H 'Content-Type: application/json' -d '{"id": "<id>", "minutes": 120}'
# {"id":"<id>","pausedUntil":"2026-12-05T22:00:00.000Z"}
```

### Workers

Automation that runs without a person (batch jobs, agents, servers) gets its
own kind of key instead of a member and a computer. Set it up once on the hub,
then restart the gateway:

```bash
node workers/hub-workers.cjs init                  # a pool on the team's shared accounts
node workers/hub-workers.cjs admin-key create ops  # prints an admin key, once
```

The admin key issues and disables worker keys over HTTP:

```bash
curl -s https://hub.example.com/workers/v1/keys -H "Authorization: Bearer $HUB_WORKER_ADMIN_KEY" \
  -H 'Content-Type: application/json' -d '{"name": "nightly-batch"}'       # returns the worker key, once
curl -s -X POST https://hub.example.com/workers/v1/keys/WORKER_ID/disable \
  -H "Authorization: Bearer $HUB_WORKER_ADMIN_KEY"
```

A worker key calls the same model endpoints as a computer key and nothing
else. Workers use the accounts the team shares, never a personal account, and
they do not appear among members. [workers/README.md](workers/README.md) has
the full API, the terminal commands and what is stored.

## Security notes

- **Loopback only.** The proxy, gateway and portal listen on loopback.
  Tailscale or Cloudflare is the only way in. The proxy's management API is
  never exposed.
- **Separate keys.** Computer keys and member routing keys are different. The
  gateway swaps one for the other, so a stolen laptop key can be revoked alone.
  Member keys never leave the hub.
- **Worker keys.** Worker and admin keys are stored only as hashes. A worker
  key reaches models and nothing else; an admin key manages worker keys and
  cannot call models. Workers route through one pool key that never leaves the
  hub.
- **Personal accounts stay personal.** They are owner-only for administrators
  too. The router fails closed if routing is unavailable.
- **Usage and resets.** These are re-authorized on every request. Reset
  redemption is idempotent across retries and restarts. Routing cooldowns
  clear only after the provider confirms a reset.
- **Logging.** Request-body logging is off. The gateway, portal and watchdog
  never log prompts, responses or credentials. Providers and your tunnel
  handle traffic under their own policies.
- **Website sessions.** Google sign-in binds the first verified Google account
  for each email. Sessions last seven days. Setup codes and login links are
  single-use, expire after two hours, and are stored only as hashes.
- **Passwords.** Email sign-in works only for allowlisted, enabled members.
  Passwords and one-time passwords are stored only as scrypt hashes in
  `portal-passwords.json`. Five failed attempts lock an email for 15 minutes
  (with per-address and overall limits too), and changing or removing a
  password ends the sessions that used it.

## Development

To test a staged build without replacing installed binaries, set
`HUB_TEST_PROXY` and `HUB_TEST_ROUTER` to the absolute paths of the guarded
proxy and router library in the artifacts directory printed by
`python3 scripts/build-upstream.py`. The build runs synthetic tests for
cache accounting, concurrent tool repair, compression and routing.

Tests use temporary directories and synthetic credentials:

```bash
node --test portal/*.test.cjs tests/*.test.cjs workers/*.test.cjs deploy/*.test.cjs
python3 -m unittest discover -s tests -p '*_test.py'
python3 tests/gateway_integration.py
python3 tests/router_integration.py   # needs the built proxy and router
python3 tests/workers_integration.py  # worker keys end to end; needs the same build
node tests/portal_preview_fixture.cjs # website preview at http://127.0.0.1:18765
```

Git tracks source only. `.gitignore` is an allowlist, so credentials, keys,
sessions, logs and `hub.json` stay local. Upstream sources and licenses are in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

---

Built by [DittoDub](https://dittodub.com). [MIT licensed](LICENSE). The
DittoDub name and logo are not covered by the license; if you fork this,
replace them with your own.
