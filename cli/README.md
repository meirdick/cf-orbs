# cf-orbs

Run [Amp](https://ampcode.com) orbs, the cloud machines where Amp's coding agent works, on your own Cloudflare account. cf-orbs is a self-hosted Amp orb provider built on Cloudflare Containers, and you install it with one click.

Docs: [cf-orbs.system3inference.dev/docs](https://cf-orbs.system3inference.dev/docs/)

Community project. Not affiliated with Cloudflare or Amp (Sourcegraph). "Cloudflare" and "Amp" are trademarks of their owners.

## Why cf-orbs

Amp's self-hosted orbs work like this: you provide the compute, and Amp turns it into orbs. cf-orbs makes your Cloudflare account that compute. You keep the same Amp threads and the same orb experience, on machines you own.

- **Your account.** Orbs, snapshots and logs stay in your Cloudflare account. The provider connects out to Amp. Nothing connects in.
- **No server to run.** You install with one click, or with one CLI command. There is no cluster and no extra API key, and Cloudflare runs the machines.
- **Your image.** Orbs start from your own image and toolchain (`image/Dockerfile`).
- **Your bill.** You pay Cloudflare. A paused orb has no compute charge.
- **New threads start ready.** Repo setup runs once, and each new thread then starts from that project snapshot with your dependencies already installed.
- **Recovers by itself.** A lost orb comes back, and the agent runs the failed tool call again. Paused orbs restore after an image rebuild.

Benchmarked as fast or faster than Amp-hosted orbs on first response and installs ([benchmarks](https://cf-orbs.system3inference.dev/benchmarks), [method](https://github.com/meirdick/cf-orbs/blob/main/docs/benchmarks.md#method)).

Good to know: a paused orb keeps its files but not its running processes, because Cloudflare saves only the disk. One orb is at most 4 vCPU, 12 GiB memory and 20 GB disk.

## What it is

An Amp orb is the machine where an Amp agent runs its tools: it clones your repo, runs commands and edits files there. By default Amp runs orbs on its own servers. With a self-hosted provider, they run on your infrastructure instead.

cf-orbs makes each orb a Cloudflare Container: a microVM with its own kernel, network and disk, started from Amp's orb image. It has three parts, all in your Cloudflare account:

- **A Worker** (`cf-orbs`) with Durable Objects. It starts, pauses and deletes orbs and keeps track of their snapshots.
- **A provider container.** It runs `amp orb provider`, which takes orb jobs from Amp over an outbound connection.
- **The orbs.** One container per Amp thread.

When Amp pauses an orb, cf-orbs saves the disk as a snapshot and stops the container, so a paused orb has no compute charge. The next message restores the disk. Amp project snapshots work too, so a new thread on a known repo starts from the disk that Amp already set up.

## Install with one click

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/meirdick/cf-orbs-template)

Click the button, paste your Amp provider token and wait for the build (10-15 min). Cloudflare clones the [cf-orbs template repo](https://github.com/meirdick/cf-orbs-template) into your GitHub or GitLab account, builds both images in your account and deploys. The provider then starts by itself and registers with Amp. Nothing runs on your machine.

You need a Cloudflare account on **Workers Paid** ($5/month; Containers need it) and an Amp provider token (`aop_live_…`, from Amp → Settings → Orbs → Add Provider). The setup page and what comes after are in [docs/install-button.md](https://github.com/meirdick/cf-orbs/blob/main/docs/install-button.md).

When the build is done, start a thread on your provider:

```sh
amp -ox "hello from cf-orbs" --orb-provider <the provider name from Amp Settings>
```

## Install with the CLI

The CLI builds the images on your machine with Docker and deploys from there. It also gives you `status`, `logs`, `doctor`, `upgrade` and `uninstall`. You can [add it to a one-click install](https://github.com/meirdick/cf-orbs/blob/main/docs/install-button.md#add-the-cli-later) later.

### Prerequisites

| You need | Check |
| --- | --- |
| Node 22 or later (wrangler 4 needs it) | `node --version` |
| Docker, running. wrangler builds the orb image on your machine (not for the [Workers Builds path](#install-without-docker-workers-builds-preview)) | `docker info` |
| A Cloudflare account on **Workers Paid** ($5/month; Containers need it) | Dashboard → Workers & Pages → Plans |
| wrangler logged in to that account | `npx wrangler login`, then `npx wrangler whoami` |
| An Amp provider token (`aop_live_…`) | Amp → Settings → Orbs → Add Provider. Note the provider name you type there |

You don't need to be a workspace admin for a personal provider. Make it in your personal Amp settings.

### Quick start

```sh
mkdir my-orbs && cd my-orbs
npx cf-orbs init --provider-name <name from Amp>
```

`init` asks for the Amp provider token and names the Amp page where you create it. It doesn't show what you type, and the token doesn't go into your shell history.

Measured on 2026-10-30 in an empty directory: **4 min 41 s** from `init` to a running provider. That includes the push of the 1.8 GB orb image (the whole deploy took 247 s). A slow uplink takes longer. The Cloudflare registry sometimes times out on a large push, or answers `Unauthorized` after image preparation. `init` retries both automatically, up to 3 times, and keeps the layers that it already pushed.

What `init` does:

1. Checks Node, Docker, the wrangler login and the account.
2. Writes `cf-orbs.config.jsonc`, `image/Dockerfile` and `.cf-orbs/` (generated files, the control token and state).
3. Registers a workers.dev subdomain if the account has none (it asks for a name, or takes `--subdomain`).
4. Runs `wrangler deploy`: builds and pushes the orb image and the provider image, then deploys the Worker.
5. Checks `/v1/health` and `/v1/status`.
6. Starts the provider and waits until it runs for 15 s with a clean log.
7. Prints a command to try:

```sh
amp -ox "hello from cf-orbs" --orb-provider <name>
```

The name after `--orb-provider` must match the provider name in Amp Settings. The default name is `cloudflare`, but a saved name from an earlier `init` wins. In the Amp app, pick the provider under **Self-Hosted** when you start a thread.

`init` is safe to run again. It keeps the control token, and it keeps the Amp token secret unless you give it a new one.

To run `init` non-interactively (in CI or from an agent), put the token in a file with mode 600 and pass `--token-file`. In CI, `AMP_ORB_PROVIDER_TOKEN` from a secret store also works.

```sh
npx cf-orbs init --non-interactive --token-file <file> --provider-name <name> --subdomain <name> \
  --account-id <id>   # only if wrangler sees more than one account
```

Orb size: `init` writes 4 vCPU, 12 GiB and 20 GB disk. For a cheaper orb, add `--vcpu 2` (2 vCPU, 6 GiB, about half the memory cost). `--vcpu <1|2|3|4>` writes N vCPU and N x 3 GiB. For any other size, edit `instance` in `cf-orbs.config.jsonc`.

An AI agent that installs cf-orbs for you can follow [AGENTS.md](https://github.com/meirdick/cf-orbs/blob/main/AGENTS.md).

### From a clone

To run the CLI from source (for development, or to try a change):

```sh
git clone https://github.com/meirdick/cf-orbs && cd cf-orbs
npm ci && npm run build -w cli
mkdir ../my-orbs
node cli/bin/cf-orbs.js init ../my-orbs --provider-name <name>   # asks for the token
```

Then use `node <repo>/cli/bin/cf-orbs.js` wherever this README says `cf-orbs`, with `--dir ../my-orbs` or from inside that directory.

### Install without Docker (Workers Builds, preview)

If you don't have Docker, `init --no-deploy` makes a git repo and the Worker with its secrets, but doesn't deploy. You push the repo to GitHub or GitLab and connect it in the Cloudflare dashboard. Workers Builds then builds both images in your account and deploys on each push. Measured: first build 10.6 min, upgrade 5.6 min, plus 2-4 min in the queue.

```sh
npx cf-orbs init --no-deploy --provider-name <name from Amp> --token-file <file>
```

It prints the dashboard settings to use. The full procedure and caveats are in [docs/install-workers-builds.md](https://github.com/meirdick/cf-orbs/blob/main/docs/install-workers-builds.md). This is a preview, and it doesn't change the default install above (local Docker) or any default.

### What init validates

Before the deploy, `init` stops with one `Failed: … — fix: …` line when:

- Node is older than 22.
- Docker does not answer `docker info` (not checked with `--no-deploy`).
- wrangler is not logged in, sees no account, or sees several and you gave no `--account-id` (or an id that `wrangler whoami` does not list).
- There is no Amp token, or it is empty or has spaces (a token without `aop_live_` gives a warning). With `--no-deploy` the token is optional.
- `cf-orbs.config.jsonc` is not valid: unknown keys, sizes out of range, a bad name or image key.
- An extra image key has no `image/<key>.Dockerfile`.
- The account has no workers.dev subdomain and you gave no `--subdomain` (in a terminal, `init` asks for one).
- `wrangler containers list` fails with a clear plan or login error (Workers Paid is needed). Any other error is a warning.
- The folder has no saved deployment and a Worker of the same name already exists in the account. `init` stops before it makes a control token, sets a secret or deploys, so it cannot overwrite a Worker that another folder made. Pass `--adopt` to take it over: a new control token replaces the old one, and this folder's config and `image/` are deployed. A rerun in the folder that made the Worker is not checked. If the check cannot run, it is a warning.

After the deploy, `init` checks that `/v1/health` answers, that `/v1/status` accepts the control token, that at least one prewarm instance starts from the new image (self-test; skipped when `prewarm` is 0, and with `--no-deploy` until a build has run), and that the provider runs for 15 s with no token rejection and no second provider on the token.

`cf-orbs doctor` also checks the project files, in every mode:

- `image/Dockerfile` (and each extra image key) and the provider image use `FROM <image>@sha256:<digest>`.
- `debugExec` is `false` (WARN when `true`).
- No `aop_live_` token and no control token value is in a file that git tracks (SKIP outside a git repo).
- `--no-deploy` projects only: `.gitignore` keeps out `.cf-orbs/control-token` and `.cf-orbs/state.json`, and `package.json` pins the wrangler version that cf-orbs uses.

## What you get

- Orbs that run on your Cloudflare account. The repo checkout, build output and saved disks stay there.
- One default orb size per install: 4 vCPU, 12 GiB memory, 20 GB disk. Set it with `init --vcpu` or in `cf-orbs.config.jsonc`. With Amp orb types, `orbTypes` gives each type its own size.
- Pause and resume through disk snapshots, and Amp project snapshots for fast new threads.
- A watchdog: it pauses an orb that stays awake longer than `maxAwakeHours` (default 12) and caps awake orbs at `maxRunning` (default 20).
- `status`, `logs` and `doctor` commands. Every failure is one line: `Failed: <cause> — fix: <what to do>`.

## Pause and resume

Amp decides when an orb pauses: after the agent is idle and nobody interacts with the thread for about 20 minutes (we saw 20-25 min). An archived thread pauses too, and a deleted thread deletes its orb.

Amp also sends a delete when Idle Orb Cleanup removes an orb or when the thread owner swaps the orb. The thread stays, and its next message sends a spawn with the same orb id: cf-orbs then starts a new orb from the image (or the project snapshot), and Amp restores the saved Git work into it. A spawn job from before the delete (Amp offers a job again when it gets no heartbeat) is refused, so it cannot start the deleted orb again.

On pause, cf-orbs stops the Amp processes, takes a snapshot of the disk and stops the container. On the next message, Amp sends a spawn and cf-orbs restores the disk. Measured: spawn from a snapshot in 2.3 s (container ready in 0.6 s). On a real install, the container was often ready in a few seconds, but some restores took more than a minute; cf-orbs waits up to 180 s.

| Kept | Lost |
| --- | --- |
| Files, the repo, installed packages, build caches (everything on the disk) | Running processes: dev servers, watchers, terminal sessions |
| | Memory |

Warm pause (`warmMinutes`, default 10): cf-orbs saves the disk at the pause but keeps the container and Amp's processes running for 10 more minutes. A message in that time reuses them, with no restore and no restart. After that the orb stops. A warm orb counts toward `maxRunning` and is billed like an awake orb. If the warm orb sees a new message with no spawn from Amp, it is awake again; Amp already sent its pause, so cf-orbs pauses it itself after 30 min with no new message. `cf-orbs status` shows `warm` and the time left.

Amp runs `.agents/resume` on wake, and portal services restart when you open them. Amp-hosted orbs keep memory across a pause; cf-orbs does not.

Other things to know:

- A paused orb can wake when somebody views its thread, with no new message. It pauses again later.
- A snapshot is kept for 30 days after its last restore. An orb paused longer than that starts fresh, and Amp sets up the repo again.
- After `cf-orbs upgrade` or a `deploy` with a new image digest, a paused orb restores but keeps the old disk content. `cf-orbs status <orb>` shows the disk image as old, with the current ref, until the orb is recreated; new orbs get the new image.
- Each pause makes a new snapshot. Snapshot storage is free during the beta, but Cloudflare will price it later. `cf-orbs snapshots prune` lists the old ones that no orb uses; `--yes` deletes them with [Cloudflare's snapshot API](https://developers.cloudflare.com/containers/guides/snapshots/#manage-snapshots), with the token of your wrangler login (or `CLOUDFLARE_API_TOKEN`, with Containers Write). Snapshots are incremental: Cloudflare does not delete a snapshot that a newer one builds on, so prune keeps the older snapshots of an orb that still has a disk. They go when the orb is deleted (Idle Orb Cleanup helps). Without an API token, prune falls back to `wrangler containers images delete` (not documented by Cloudflare). `cf-orbs status` shows `prunable: N (X GB)`, before that check.
- Work done after the last pause can be lost if Cloudflare stops a container without warning. To limit that, set `checkpointMinutes` (15 or more) to snapshot awake orbs that have changes.
- The restore is lazy. The first read of a large build cache after a wake is slower than later reads (about 230 MB/s).
- A project snapshot goes stale after an Amp CLI release (each new thread then spends 4-5 s on the amp update) or after a `cf-orbs deploy` with a new image. With `projectSnapshotRefresh: "on-change"`, cf-orbs checks for this when a new thread starts from the snapshot. If it is stale, cf-orbs forgets the mapping (at most once per project per 24 h), so the next new thread boots the image and Amp runs setup.
- This is off by default because cf-orbs never starts threads or orbs for it, so nothing extra shows in your Amp UI. Also, Amp does not always save a new snapshot after a forget. Until it does, each new thread runs setup, and `cf-orbs status` shows the snapshot as stale.
- To do it by hand: delete the cached snapshot in Amp → Orb Settings → Snapshots, then run `cf-orbs snapshots forget --all-project`.

### Idle Orb Cleanup

Amp can delete orbs of threads that have had no activity for some days. Turn on **Idle Orb Cleanup** when you add the provider in Amp, or later in its Edit dialog, and set 3 to 30 days. It is off by default. Before the delete, Amp wakes the orb and saves its Git work; the next message in the thread starts a new orb and gets that work back. Everything else on the orb's disk is deleted. See [Amp's docs](https://ampcode.com/docs/orbs/self-hosted#idle-orb-cleanup).

We recommend that you turn it on and set fewer than 30 days, for example 21:

- Cloudflare drops a snapshot 30 days after its last restore. With 30 days, an orb's disk can expire before Amp wakes it to save the Git work, and then Amp finds an empty orb from the image.
- A deleted orb's snapshots are no longer a disk, so `cf-orbs snapshots prune` can remove them and you stop paying for their storage.

## Costs

Rates: [Cloudflare Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/) and [Amp orb pricing](https://ampcode.com/docs/orbs/sizes-and-costs). Measured speed and cost: [docs/benchmarks.md](https://github.com/meirdick/cf-orbs/blob/main/docs/benchmarks.md).

| Item | Cost (USD) |
| --- | --- |
| Workers Paid plan | $5.00/month |
| Provider container (`lite`, always on) | ~$2.01/month (`providerInstance: "standard-1"`: ~$27/month) |
| Default orb (4 vCPU, 12 GiB, 20 GB), awake | $0.113/h fixed + CPU: ~$0.171/h at 20% CPU, ~$0.401/h at 100% |
| Orb with `--vcpu 2` (2 vCPU, 6 GiB, 20 GB), awake | $0.059/h fixed + CPU: ~$0.088/h at 20% CPU, ~$0.203/h at 100% |
| Paused orb | No compute charge. Snapshots: no charge during the beta; Cloudflare will publish a price at general availability |
| Durable Objects | An orb's Durable Object is billed for duration while its container runs: about $0.002 per awake orb-hour, inside the 400,000 GB-s a month the plan includes for light use |
| Egress | $0.025/GB in NA/EU after the first 1 TB |
| Amp fee | $0 on non-Enterprise workspaces. Enterprise workspaces pay Amp's self-hosted orb rate |

Example: 120 awake hours a month at 20% CPU costs about $27.50 a month in total on the default size, or $17.55 with `--vcpu 2`. Amp-hosted a1.small (2 vCPU, 4 GiB) is $20.40 and a1.medium (4 vCPU, 8 GiB) is $39.60 for the same hours. On an Enterprise workspace cf-orbs costs more than Amp-hosted orbs: the reason to use it there is that your code stays in your account, not price.

### Usage and cost

`cf-orbs usage` reads Cloudflare's analytics and shows what this install used in a month, and what that costs at list price. `--month 2026-11` picks another month; `--json` gives every number.

- Usage is actual: Cloudflare's container analytics (the data the dashboard's billing estimate uses), Durable Object and Worker analytics. Each orb container has the label `orb=<orb id>`, so the command can show usage per orb.
- Every dollar figure is an estimate, not a bill: usage times the list price. It leaves out the $5 plan fee, image storage, Workers Logs and Durable Object storage, and it counts all egress at the North America and Europe rate.
- The plan allowances (25 GiB-h memory, 375 vCPU-min, 200 GB-h disk and more each month) are for the whole account, so the estimate does not subtract them. The command says how much they could take off if nothing else on the account used them.
- Cloudflare keeps container analytics for about 32 days. For an older month the command shows only the days that are still there, and says so. Run it near the end of each month to keep a full record.
- Amp does not charge for self-hosted orb compute (`amp usage` lists "Self-hosted orbs: free."). With `--amp`, the command also runs `amp usage --details` for the month and shows Amp's recorded cost for the threads that ran on this provider (models and tools, which Amp bills whatever the orb), and Amp's orb runtime next to the hours Cloudflare ran those containers.
- It needs a wrangler login (or `CLOUDFLARE_API_TOKEN` with Account Analytics Read, Containers Read and Workers Scripts Read). For the real billed amount of the whole account, see Billing in the Cloudflare dashboard.

## Commands

| Command | Does |
| --- | --- |
| `cf-orbs init [dir]` | Scaffold, deploy and check a provider. Flags: `--provider cloudflare\|external`, `--token-file`, `--account-id`, `--provider-name`, `--subdomain`, `--vcpu <1\|2\|3\|4>`, `--name <worker>`, `--no-deploy` (preview: [Workers Builds](https://github.com/meirdick/cf-orbs/blob/main/docs/install-workers-builds.md), no Docker), `--adopt` (take over an existing Worker of the same name; see Back up) |
| `cf-orbs status [orb]` | Install status (provider, awake orbs, snapshots), or one orb. One orb shows its `disk image` and whether it is older than the image now deployed |
| `cf-orbs logs <orb>` | Redacted bootstrap log of one orb. `--lines N` (default 200) |
| `cf-orbs logs --provider` | Redacted provider log (last 20 lines) |
| `cf-orbs doctor` | PASS/FAIL per check, each with a one-line fix. Never starts anything |
| `cf-orbs deploy` | Regenerate `.cf-orbs/wrangler.jsonc` from the config and deploy |
| `cf-orbs snapshots list` | Project snapshot mappings: Amp snapshot id → Cloudflare snapshot |
| `cf-orbs snapshots forget <id>` / `forget --all-project` | Drop mappings. The next thread on that project runs setup again |
| `cf-orbs snapshots prune [--older-than 7d] [--all] [--yes]` | List snapshot data that no orb and no project mapping uses, unused for 7 days. `--yes` deletes it. `--all` removes only the age limit |
| `cf-orbs upgrade [--digest sha256:…]` | Move the orb image to a new Amp orb image digest. Without `--digest`, it moves to the digest this CLI version pins. Keeps the old image key; paused orbs keep their old disk content |
| `cf-orbs usage [--month YYYY-MM] [--orbs N\|all] [--amp]` | What this install used on Cloudflare in a month (orb and provider containers, Durable Objects, Worker, snapshots), with a cost estimate at list price, per orb. `--amp` adds Amp's recorded cost and orb runtime for the same threads. See [Usage and cost](#usage-and-cost) |
| `cf-orbs uninstall [--yes]` | List (dry run) or delete the Worker, container apps and images |

Every command takes `--json`, `--dir <project>` and `--non-interactive`. Orb ids are `amp-<thread id>`; `cf-orbs status` lists the awake ones.

## Configuration

The config is `cf-orbs.config.jsonc` in your project directory. Edit it, then run `cf-orbs deploy`. Do not edit `.cf-orbs/wrangler.jsonc`, because deploy writes it again.

| Key | Default | Meaning |
| --- | --- | --- |
| `name` | `cf-orbs` | Worker name. A second install needs another name |
| `instance` | `{vcpu: 4, memoryMib: 12288, diskMb: 20000}` | Orb size: custom (1-4 vCPU, fractions allowed, at least 3 GiB per vCPU, up to 12 GiB, 8-20 GB disk) or `standard-1`..`standard-4`. `init --vcpu N` writes `{vcpu: N, memoryMib: N*3072, diskMb: 20000}` |
| `orbTypes` | `{}` | Amp orb type name → orb size (same rules as `instance`). Add orb types to the provider in Amp; Amp sends the type a thread picked on each spawn. A new orb of a listed type gets that size, a paused orb keeps its size, and any other orb gets `instance`. Example: `{"small": {"vcpu": 2, "memoryMib": 6144, "diskMb": 20000}, "large": "standard-4"}` |
| `maxRunning` | 20 | Cap on awake orbs. The next spawn fails with a clear message |
| `maxAwakeHours` | 12 | The watchdog pauses an orb that is awake longer than this |
| `checkpointMinutes` | 0 (off) | Snapshot an awake orb with changes every N minutes (15 or more) |
| `warmMinutes` | 10 | After an Amp pause, keep the orb running this many minutes (0-120). The disk is saved first. A message in that time wakes it in under 1 s. Billed like an awake orb (default size ≈ $0.11/h, ≤ $0.02 per pause). 0 = stop at once |
| `hugePages` | `true` | Each spawn sets transparent huge pages to `always` in the orb (the guest kernel default is `never`). New memory is 3-4x faster to allocate; the work bench 512 MB write went from 1.33 to 0.91 s. `false` leaves the kernel default |
| `prewarm` | 2 | After each deploy, start N throwaway instances (0-5) from the new image, wait until they answer, destroy them. This raises the odds that the next spawn finds the 1.8 GB image on its host (6 s, not 40-50 s). Cloudflare picks the host, so it is no guarantee. Cost: about 1 min of the orb size per instance. 0 = off |
| `fastTmpfsGb` | 0 (off) | Each spawn mounts a memory-backed tmpfs of N GiB (`huge=always`) at `/mnt/fast`, for caches and temp data. 512 MB writes in 0.06-0.21 s there, 1.3 s on the root disk. Not in snapshots: lost on pause. Uses memory only for the files in it. 0-8, and at most the orb memory in GiB minus 3 |
| `projectSnapshotRefresh` | `"off"` | `"on-change"`: when a new thread starts from a project snapshot, cf-orbs forgets the snapshot if amp updated itself or the orb image digest changed (at most once per project per 24 h). The next new thread runs setup. If Amp keeps its cached copy, delete it in Amp → Orb Settings → Snapshots |
| `providerInstance` | `lite` | Size of the provider container: `lite` (1/16 vCPU, 256 MiB), `standard-1` or `standard-2`. Raise it if `cf-orbs doctor` reports a slow provider |
| `providerHost` | `cloudflare` | Where `amp orb provider` runs: in your Worker, or `external` (your own host; see [provider/README.md](https://github.com/meirdick/cf-orbs/blob/main/provider/README.md)) |
| `images` | `{}` | Extra `ORB_IMAGE` refs → image keys. Each key needs `image/<key>.Dockerfile` |
| `debugExec` | `false` | Turns on the exec and bench routes. Only for the substrate benchmark |
| `debugSsh` | `false` | Turns on `wrangler containers ssh` for orbs |

To add toolchains to every orb, edit `image/Dockerfile` (see [image/README.md](https://github.com/meirdick/cf-orbs/blob/main/image/README.md)). Repo setup for one project belongs in that repo's `.agents/setup`.

After `cf-orbs deploy`, an orb that is awake keeps the old Worker code until it pauses (a Cloudflare behaviour). Config changes reach it at that point too.

`cf-orbs deploy` then starts `prewarm` throwaway instances in the background (`prewarm: started 2 instances in the background`); `cf-orbs status` shows how fast they were ready.

### Back up

Running orbs need nothing on your machine, because the Worker, the orbs and the snapshots are in Cloudflare. Back up `cf-orbs.config.jsonc` and `image/` (a private git repo is enough; the `.gitignore` that `init` writes keeps the control token out). Keep the Amp provider token in a password manager if you want to restore without making a new one. The control token can be made again. To restore in a new folder, run `init --adopt`. Without it, `init` stops because the Worker already exists. See [Back up and restore](https://cf-orbs.system3inference.dev/docs/guides/back-up-and-restore/).

## Troubleshooting

Run `cf-orbs doctor` first.

| You see | Do this |
| --- | --- |
| `Docker is not running` | Start Docker, check `docker info`, run the command again |
| `wrangler is not logged in` | `npx wrangler login`, run again |
| `this login has N Cloudflare accounts` | Add `--account-id <id>` or set `CLOUDFLARE_ACCOUNT_ID` |
| `Containers need the Workers Paid plan` | Upgrade the account, run the same command again |
| `this account has no workers.dev subdomain yet` | Run `init` in a terminal (it asks), or add `--subdomain <name>` |
| `registry push timed out` or `image preparation returned 401`, with `retry n of 3` | Nothing. `init` and `deploy` retry by themselves |
| `image push to registry.cloudflare.com kept failing (timeout or 401)` | Run `cf-orbs deploy` again. The registry keeps the layers that it already has |
| Amp's setup log shows `Repository configuration failed` | Amp reuses a cached project snapshot for 72 h, also a bad one. Delete it in Amp → Orb Settings → Snapshots (or `amp projects snapshots delete <owner/repo> --resource <size>`), then `cf-orbs snapshots forget --all-project`. Do the same after any change to `image/Dockerfile` or `.agents/setup` |
| `Amp rejected the provider token` | Make a new token in Amp Settings → Orbs, then `cf-orbs init --token-file <file>` |
| `another amp orb provider already uses this token` | Two providers on one token: the second one waits and takes no jobs. Stop the other one (or use a separate token), then run `init` again |
| `no Amp provider token (the Worker has none after external mode)` | Set `AMP_ORB_PROVIDER_TOKEN` or add `--token-file` |
| `provider did not report running` | `cf-orbs logs --provider`. A cron restarts the provider every 5 min |
| An orb does not start | `cf-orbs logs <orb>` shows its redacted bootstrap log; `cf-orbs status <orb>` shows its state and last spawns |
| `<n>/<max> orbs already running` | Raise `maxRunning`, or let idle threads pause |

Worker logs: `npx wrangler tail --config .cf-orbs/wrangler.jsonc`.

## Security

What leaves your network, and what stays:

- The provider connects out to Amp (`ampcode.com`) for jobs. Nothing connects in.
- Each orb connects out to `ampcode.com` (tools) and `tunnel.ampcode.com` (portals, Terminal).
- Amp runs the agent and the model on its own servers. What the agent reads in an orb (code, command output) goes to Amp and its model providers, as with Amp-hosted orbs.
- The repo checkout, build output and orb disks stay in your Cloudflare account.

Tokens:

- **Amp provider token.** A Worker secret, passed only to the provider container. In external mode it stays on your host. Never in an orb, never logged.
- **Control token.** `.cf-orbs/control-token` (mode 600, gitignored) and the Worker secret `CONTROL_TOKEN`. It is the bearer for the public API at `https://<worker>.<subdomain>.workers.dev/v1`. Whoever has it can start, pause and delete orbs and read their redacted logs. Keep it like a password.
- **ORB_TOKEN.** Amp makes a new one for each spawn. cf-orbs passes it to `amp orb bootstrap` in memory and never writes it to disk.
- Logs and API responses go through redaction (`aop_live_…`, tokens, JWTs, long base64 strings).

Other notes:

- **Egress is open.** An orb can reach any host on the internet, the same as a laptop. There is no allowlist mode in v1.
- Keep `debugExec` off. When it is on, the control token can run any command in any orb.
- The container API in the Worker cannot delete snapshots; the CLI deletes them with Cloudflare's snapshot API. Cloudflare keeps snapshot data for up to 30 days after the last restore, also after `cf-orbs uninstall`, unless `cf-orbs snapshots prune --yes` deletes it.
- The orb user has passwordless sudo (Amp's image needs it).

To report a vulnerability, see [SECURITY.md](https://github.com/meirdick/cf-orbs/blob/main/SECURITY.md).

## Status and known gaps

v0.2.5. The control plane, dispatch program, provider host and CLI are built and unit tested. On 2026-10-30 a real Amp thread ran end to end on a fresh install: spawn from the image, setup, pause with a project snapshot, wake from the snapshot in 2.3 s, first answer 41 s after the message.

Known gaps:

- The plan check before the first deploy is best effort: it asks wrangler to list Containers and stops only on a clear plan or login error. Any other error is a warning, and a Free account may still find out from the deploy error.
- Paused orbs restore after an image rebuild. A restored disk keeps its old content; new image content reaches only orbs started from the image.
- Orb lost mid-turn: Amp spawns the orb again and the agent runs the failed tool call again. The disk is kept; running processes and shell state are lost.
- Not tested yet: the provider on `lite` for more than a day without a restart or with more than 10 jobs at the same time, restore after the source image is deleted from the registry, the Desktop pane, and Docker inside an orb. Snapshot storage has no published price (beta).
- Seen once: an orb's Durable Object reset during a long spawn wait. The op failed and Amp retried.
- Limits: 4 vCPU, 12 GiB memory and 20 GB disk per orb at most (Amp-hosted orbs have 60 GB).
- Writes of new data are slower on the root disk; use `/mnt/fast` for caches (set `fastTmpfsGb`). See [docs/benchmarks.md](https://github.com/meirdick/cf-orbs/blob/main/docs/benchmarks.md#known-limits-measured).

Both platforms are young: Amp self-hosted orbs shipped on Oct 22, 2026, and Container snapshots are in beta. Expect changes.

## Benchmarks

Method, results and costs: [docs/benchmarks.md](https://github.com/meirdick/cf-orbs/blob/main/docs/benchmarks.md). The substrate bench (cold start, restore, pause, parallel restores) runs from a clone of this repo and needs no Amp thread. Steps are in that file.

## Docs

| Doc | Covers |
| --- | --- |
| [AGENTS.md](https://github.com/meirdick/cf-orbs/blob/main/AGENTS.md) | Install guide for an AI agent at a terminal |
| [Install without Docker](https://github.com/meirdick/cf-orbs/blob/main/docs/install-workers-builds.md) | Preview: Workers Builds builds and deploys from a git repo |
| [One-click install](https://github.com/meirdick/cf-orbs/blob/main/docs/install-button.md) | The Deploy to Cloudflare button: the setup page, a second install, adding the CLI |
| [Provider host](https://github.com/meirdick/cf-orbs/blob/main/provider/README.md) | Cloudflare-hosted vs external provider, token rotation |
| [Orb image](https://github.com/meirdick/cf-orbs/blob/main/image/README.md) | The pinned image, toolchains, how snapshots relate to it |
| [Dispatch](https://github.com/meirdick/cf-orbs/blob/main/dispatch/README.md) | The program Amp runs per job, and its protocol |
| [Architecture](https://github.com/meirdick/cf-orbs/blob/main/docs/architecture.md) | Parts, control flow, spawn and pause, billing |
| [Benchmarks](https://github.com/meirdick/cf-orbs/blob/main/docs/benchmarks.md) | Method, results, costs, how to run the substrate bench |
| [Amp orb provider contract](https://github.com/meirdick/cf-orbs/blob/main/docs/01-amp-orb-provider-contract.md) | The Amp side: dispatch contract, images, pause, project snapshots |
| [CONTRIBUTING.md](https://github.com/meirdick/cf-orbs/blob/main/CONTRIBUTING.md) | Dev setup and tests |

## License

Apache-2.0. See [LICENSE](https://github.com/meirdick/cf-orbs/blob/main/LICENSE) and [NOTICE](https://github.com/meirdick/cf-orbs/blob/main/NOTICE). The Amp CLI (`@ampcode/cli`) is proprietary: the provider image installs it from npm; this repo does not include it.
