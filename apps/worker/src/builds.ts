// Build pipeline worker.
//
// Two long-running loops run inside @sm/worker (or embedded in the API
// container when SM_EMBED_WORKER=1):
//
//   Poller  — every BUILD_POLL_INTERVAL_MS, reads every MonitoredService,
//             does a `git ls-remote` to find the latest SHA on the watched
//             branch, and INSERTs a queued service_builds row if that SHA
//             hasn't been polled yet (getLatestBuildSha). Services with a
//             SAME-REPO dependency (same repo URL + branch) are skipped:
//             they only build at a commit where every same-repo dep built
//             successfully — via the chain trigger and the catch-up pass
//             (see triggerDependentBuilds / runDependentCatchUp).
//
//   Builder — every BUILD_DRAIN_INTERVAL_MS, sweeps orphaned builds, then
//             fills free slots up to the instance-wide cap stored in
//             build_worker_settings.max_concurrent_builds (panel: Settings
//             → Builds). Each claim runs under an advisory lock so several
//             worker processes can never exceed the cap, and a service
//             never has two builds running at once. A claimed build is
//             cloned at the SHA, kaiad.yaml is read, the build container
//             runs via the host docker socket, artifacts are captured, a
//             runtime Dockerfile is generated, docker-built + pushed to
//             kaiad's built-in registry. Running builds heartbeat every
//             30s; a build with no heartbeat for 120s (its worker died) is
//             failed and re-queued once by the sweep.
//
// Why polling and not webhooks: works with the existing private-SSH-key
// flow without anyone needing to expose a public webhook URL or configure
// per-repo secrets in GitHub. Webhooks can be layered on later — they'd
// short-circuit by INSERTing the same service_builds row that this loop
// would have eventually produced.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

// ─── Local mirror of the API's SSH key encryption ──────────────────────────
// MUST match apps/api/src/postgresDomainStore.ts.{encryptSshKey,decryptSshKey}.
// The dev fallback ("dev-fallback-key" → sha256) keeps the worker working
// in compose without an explicit KAIAD_ENCRYPTION_KEY; production must set
// the env var and have it match the API's value.
function getEncryptionKey(): Buffer {
  const rawKey = process.env.KAIAD_ENCRYPTION_KEY;
  if (!rawKey) {
    return crypto.createHash("sha256").update("dev-fallback-key").digest();
  }
  if (rawKey.length === 64) return Buffer.from(rawKey, "hex");
  return crypto.createHash("sha256").update(rawKey).digest();
}

function decryptSshKey(stored: string): string | null {
  const parts = stored.split(":");
  if (parts.length !== 3) return null;
  try {
    const keyBytes = getEncryptionKey();
    const iv = Buffer.from(parts[0], "base64");
    const encrypted = Buffer.from(parts[1], "base64");
    const tag = Buffer.from(parts[2], "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", keyBytes, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return decrypted.toString("utf8");
  } catch {
    return null;
  }
}
import { Pool } from "pg";
import {
  claimNextBuildWithinLimit,
  getBuildWorkerSettings,
  heartbeatBuild,
  sweepOrphanedBuilds,
  appendBuildLog,
  createTransactionRunner,
  ensureCoreSchema,
  enqueueBuild,
  enqueueBuildAtShaIfMissing,
  enqueueManualBuild,
  finishBuild,
  getLatestBuildSha,
  getLatestCommonSuccessfulSha,
  getRepoPipelineOverride,
  getServiceForBuild,
  listAllServicesForPoller,
  listServiceDependencyRefs,
  listServicesWithSuccessfulBuildAtSha,
  getServiceHealthcheck,
  getServiceSecurityContext,
  recordBuildArtifact,
  setBuildPipelineYaml,
  updateBuildGitSha,
  updateServicePipelineMeta,
  upsertIncident,
  type QueryFn,
  type ServiceBuildRow,
  type ServiceDependencyRef,
  type TransactionRunner
} from "@sm/db";
import {
  ensureRegistryAuth,
  signRegistryToken,
  type RegistryAccess,
  type RegistryAuthConfig
} from "@sm/registry-auth";
import {
  BuildBlockedError,
  BuildDepsError,
  resolveDeps,
  substitutePipeline
} from "./builddeps.js";
import { isSameRepo, sameRepoDependencies } from "./samerepo.js";
import {
  parsePipelineYaml,
  resolveEnvironment,
  selectPipeline,
  type PipelineDefinition
} from "@sm/contracts";

// Tunables (env-overridable for tests).
const POLL_INTERVAL_MS = parseInt(process.env.BUILD_POLL_INTERVAL_MS ?? "60000", 10);
const DRAIN_INTERVAL_MS = parseInt(process.env.BUILD_DRAIN_INTERVAL_MS ?? "5000", 10);
const BUILD_TIMEOUT_MS = parseInt(process.env.BUILD_TIMEOUT_MS ?? "1800000", 10); // 30 min default
// Parallel-build scheduler tunables. The LIMIT itself is a panel setting
// (build_worker_settings.max_concurrent_builds), not an env var.
const HEARTBEAT_INTERVAL_MS = parseInt(process.env.BUILD_HEARTBEAT_INTERVAL_MS ?? "30000", 10);
const SETTINGS_CACHE_MS = parseInt(process.env.BUILD_SETTINGS_CACHE_MS ?? "5000", 10);
const ORPHAN_STALE_SECONDS = parseInt(process.env.BUILD_ORPHAN_STALE_SECONDS ?? "120", 10);
// How long stop() waits for in-flight builds before giving up on them
// (they are then recovered by the orphan sweep of the next worker).
const STOP_TIMEOUT_MS = parseInt(process.env.BUILD_STOP_TIMEOUT_MS ?? "30000", 10);

// External hostname used in the image ref recorded in the DB and shown
// in the panel — what agent kubelets pull from.
const REGISTRY_HOST = process.env.KAIAD_REGISTRY_HOST ?? "panel.dev.kaiad.dev";
// Internal hostname the worker actually pushes to. Skips the
// openresty/nginx hop and avoids needing the host daemon to resolve
// compose DNS. Defaults to the external host if not set (single-host
// deployments without a separate registry container).
const REGISTRY_INTERNAL = process.env.KAIAD_REGISTRY_INTERNAL ?? REGISTRY_HOST;
// Whether the internal registry endpoint is plain HTTP. The compose
// dev stack runs the registry on plain HTTP between containers; flip
// to "0" if you've put the registry behind TLS.
const REGISTRY_INSECURE = process.env.KAIAD_REGISTRY_INSECURE !== "0";

const KAIAD_DATA_DIR = process.env.KAIAD_DATA_DIR ?? "/data";
// Where /data/builds resolves to on the HOST filesystem, so the build
// containers (spawned via the host docker daemon, NOT via this
// container's docker) can bind-mount the workspace directory. Compose
// sets this to ${PWD}/data/kaiad-builds; left as null when running
// the worker outside a docker compose context (unit tests, CI, etc.) —
// in that case the build step is skipped.
const BUILDS_HOST_DIR = process.env.KAIAD_BUILDS_HOST_DIR ?? null;

// Registry-auth keypair paths. The embedded worker runs in-process with
// the kaiad API, so it has filesystem access to the same registry-auth
// keypair the API uses to verify bearer JWTs on /v2/*. We mint our own
// short-lived JWT here and stuff it into docker config.json as
// `registrytoken`, bypassing /registry/token entirely. Avoids the
// Basic-auth credential dance and the prod gotcha where dev-token is
// (correctly) rejected.
const REGISTRY_AUTH_KEY_PATH =
  process.env.REGISTRY_AUTH_KEY_PATH ??
  `${process.env.KAIAD_DATA_DIR ?? "/data"}/registry-auth/key.pem`;
const REGISTRY_AUTH_CERT_PATH =
  process.env.REGISTRY_AUTH_CERT_PATH ??
  `${process.env.KAIAD_DATA_DIR ?? "/data"}/registry-auth/cert.pem`;
const REGISTRY_AUTH_ISSUER = process.env.REGISTRY_AUTH_ISSUER ?? "kaiad";
const REGISTRY_AUTH_SERVICE = process.env.REGISTRY_AUTH_SERVICE ?? "kaiad-registry";

// Fallback Basic auth — kept for the case where the keypair is not on
// disk (e.g. the worker is running outside compose, against an external
// kaiad). Unused when the embedded worker can mint its own JWTs.
const REGISTRY_PUSH_USER = process.env.KAIAD_REGISTRY_PUSH_USER ?? "admin";
const REGISTRY_PUSH_PASSWORD = process.env.KAIAD_REGISTRY_PUSH_PASSWORD ?? "dev-token";

type Logger = {
  info: (msg: string, ctx?: unknown) => void;
  warn: (msg: string, ctx?: unknown) => void;
  error: (msg: string, ctx?: unknown) => void;
};

const stderrLogger: Logger = {
  info: (m, c) => console.error(`[builds] ${m}`, c ?? ""),
  warn: (m, c) => console.error(`[builds][WARN] ${m}`, c ?? ""),
  error: (m, c) => console.error(`[builds][ERR] ${m}`, c ?? "")
};

// ─── Docker config auth — kaiad registry ────────────────────────────────
//
// Crane authenticates against the kaiad-hosted registry using one of two
// docker-config.json shapes:
//
//   1. `{ "auth": "<base64(user:password)>" }`
//      Crane does Basic auth → /registry/token round-trip → JWT → push.
//      Requires a real owner/admin password; the default `admin:dev-token`
//      is rejected in prod (NODE_ENV=production).
//
//   2. `{ "registrytoken": "<JWT>" }`
//      Crane sends the JWT directly as a Bearer token; no /registry/token
//      call. The embedded worker mints this JWT in-process using the
//      kaiad signing keypair (same one the /v2/* verifier uses).
//
// We prefer (2) when the keypair is on disk — which it always is in
// compose deployments where kaiad and the worker share /data. We fall
// back to (1) when the keypair isn't readable (worker running standalone
// against an external registry).

let cachedRegistryAuth: RegistryAuthConfig | null | undefined;

function getRegistryAuthConfig(): RegistryAuthConfig | null {
  if (cachedRegistryAuth !== undefined) return cachedRegistryAuth;
  // The keypair must already exist on disk — the API process creates
  // it on startup. If it's missing we're probably a standalone worker
  // and don't share state with the kaiad we'd be pushing to; minting
  // our own JWT with a fresh keypair would produce tokens the verifier
  // rejects (wrong kid). Fall back to Basic auth in that case.
  if (!existsSync(REGISTRY_AUTH_KEY_PATH) || !existsSync(REGISTRY_AUTH_CERT_PATH)) {
    cachedRegistryAuth = null;
    return null;
  }
  try {
    const cfg: RegistryAuthConfig = {
      keyPath: REGISTRY_AUTH_KEY_PATH,
      certPath: REGISTRY_AUTH_CERT_PATH,
      issuer: REGISTRY_AUTH_ISSUER,
      service: REGISTRY_AUTH_SERVICE,
      ttlSeconds: Number.parseInt(
        process.env.REGISTRY_AUTH_TOKEN_TTL_SECONDS ?? "3600",
        10
      )
    };
    ensureRegistryAuth(cfg);
    cachedRegistryAuth = cfg;
    return cfg;
  } catch {
    cachedRegistryAuth = null;
    return null;
  }
}

/**
 * Build the docker config.json `auths.<host>` entry crane uses to push
 * to the kaiad registry. Returns a `registrytoken` entry when we can
 * mint our own JWT; falls back to Basic when we can't.
 *
 * `repos` is the list of repositories the resulting JWT must cover —
 * typically the one we're pushing (`<serviceName>`) plus `kaiad-agent`
 * if the build also runs `crane append` against it. `actions` is the
 * grant per repo; defaults to push+pull, but pull-only is used for
 * build steps that just need to fetch a dep image.
 */
function buildKaiadRegistryAuthEntry(
  repos: string[],
  actions: ("push" | "pull")[] = ["push", "pull"]
): Record<string, string> {
  return buildKaiadRegistryAuthEntryWithAccess(
    repos.map((name) => ({ type: "repository", name, actions }))
  );
}

/**
 * Variant of buildKaiadRegistryAuthEntry that takes a pre-built access
 * list, used when different repos need different action sets in the
 * same token (e.g. push+pull on the service repo, pull-only on a dep
 * repo crane append fetches).
 */
function buildKaiadRegistryAuthEntryWithAccess(
  access: RegistryAccess[]
): Record<string, string> {
  const cfg = getRegistryAuthConfig();
  if (cfg) {
    const { token } = signRegistryToken(cfg, {
      subject: "kaiad-internal-worker",
      access
    });
    return { registrytoken: token };
  }
  const basic = Buffer.from(
    `${REGISTRY_PUSH_USER}:${REGISTRY_PUSH_PASSWORD}`
  ).toString("base64");
  return { auth: basic };
}

/**
 * If `imageRef` is hosted on the kaiad registry (either via the
 * external hostname or the internal loopback), return the repo segment.
 * Otherwise null — the docker daemon's normal auth chain handles
 * upstream registries (Docker Hub, ghcr.io, etc.) via the operator's
 * `docker login`.
 */
function kaiadRepoFromImageRef(imageRef: string): string | null {
  const trim = (host: string, ref: string): string | null => {
    const prefix = `${host}/`;
    if (!ref.startsWith(prefix)) return null;
    const rest = ref.slice(prefix.length);
    // Strip `:tag` and `@digest` suffixes to get the bare repo.
    const atIdx = rest.indexOf("@");
    const base = atIdx >= 0 ? rest.slice(0, atIdx) : rest;
    const colonIdx = base.lastIndexOf(":");
    return colonIdx >= 0 ? base.slice(0, colonIdx) : base;
  };
  return trim(REGISTRY_HOST, imageRef) ?? trim(REGISTRY_INTERNAL, imageRef);
}

/**
 * Write a per-build docker config.json into `dir` and return a process
 * env with DOCKER_CONFIG pointing at it. Starts from the container-wide
 * ~/.docker/config.json (operator-managed creds for upstream registries,
 * e.g. `docker login ghcr.io` for private base images) and OVERRIDES the
 * kaiad-registry entries with a JWT minted for exactly `access` — an
 * inherited kaiad entry (e.g. a manual `docker login`) would carry the
 * wrong scope.
 *
 * Works for crane AND the docker CLI: `docker run` forwards it as
 * X-Registry-Auth, `docker build` as X-Registry-Config (legacy builder)
 * or via the BuildKit session auth provider, all of which honour
 * `registrytoken` as a bearer token.
 */
async function writeKaiadDockerConfig(
  dir: string,
  access: RegistryAccess[]
): Promise<NodeJS.ProcessEnv> {
  await fs.mkdir(dir, { recursive: true });
  const containerCfgPath = path.join(process.env.HOME ?? "/", ".docker", "config.json");
  let inheritedAuths: Record<string, unknown> = {};
  let raw = "";
  try {
    raw = await fs.readFile(containerCfgPath, "utf8");
  } catch (err) {
    // No container-wide docker config — fine, just use our own.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[builds][ERR] read docker config failed", { path: containerCfgPath, err });
      throw new Error(`read ${containerCfgPath}: ${(err as Error).message}`, { cause: err });
    }
  }
  if (raw.trim().length > 0) {
    let parsed: { auths?: Record<string, unknown> };
    try {
      parsed = JSON.parse(raw) as { auths?: Record<string, unknown> };
    } catch (err) {
      console.error("[builds][ERR] docker config is not valid JSON", { path: containerCfgPath, err });
      throw new Error(`parse ${containerCfgPath}: ${(err as Error).message}`, { cause: err });
    }
    if (parsed.auths && typeof parsed.auths === "object") {
      inheritedAuths = { ...parsed.auths };
    }
  }
  const kaiadAuthEntry = buildKaiadRegistryAuthEntryWithAccess(access);
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify(
      {
        auths: {
          ...inheritedAuths,
          [REGISTRY_INTERNAL]: kaiadAuthEntry,
          [REGISTRY_HOST]: kaiadAuthEntry
        }
      },
      null,
      2
    )
  );
  return { ...process.env, DOCKER_CONFIG: dir };
}

export type BuildLoopHandles = {
  pollTimer: NodeJS.Timeout;
  drainTimer: NodeJS.Timeout;
  pool: Pool;
  scheduler: DrainScheduler;
  stop: () => Promise<void>;
};

// ─── Public entry point ────────────────────────────────────────────────────

/**
 * Start the build pipeline loops. Returns null when DATABASE_URL is unset
 * (e.g. memory-store dev mode) or when the loops are explicitly disabled
 * with KAIAD_BUILDS_DISABLED=1.
 */
export async function startBuildLoops(
  env: NodeJS.ProcessEnv = process.env,
  logger: Logger = stderrLogger
): Promise<BuildLoopHandles | null> {
  if (env.KAIAD_BUILDS_DISABLED === "1") {
    logger.info("KAIAD_BUILDS_DISABLED=1 — build loops not started");
    return null;
  }
  if (!env.DATABASE_URL?.trim()) {
    logger.info("DATABASE_URL unset — build loops not started");
    return null;
  }
  const pool = new Pool({ connectionString: env.DATABASE_URL });
  await ensureCoreSchema(pool);

  const query: QueryFn = async (sql, params) => {
    const r = await pool.query(sql, params as unknown[]);
    return { rows: r.rows as Record<string, unknown>[] };
  };
  // One-connection BEGIN/COMMIT runner for the claim (advisory lock +
  // count + UPDATE), the orphan sweep, and the idempotent dependent
  // enqueue (advisory lock + NOT EXISTS + INSERT).
  const tx = createTransactionRunner(pool, logger);

  const settings = await getBuildWorkerSettings(query);
  const scheduler = createDrainScheduler(query, tx, logger, {
    initialLimit: settings.maxConcurrentBuilds
  });

  let pollBusy = false;

  const pollTimer = setInterval(() => {
    if (pollBusy) return;
    pollBusy = true;
    runPollOnce(query, logger, tx)
      .catch((err) => logger.error("poll loop crashed", { err: String(err) }))
      .finally(() => {
        pollBusy = false;
      });
  }, POLL_INTERVAL_MS);

  // tick() is single-flight internally (a tick already in progress makes
  // the next one a no-op) and never awaits the builds it launches.
  const drainTimer = setInterval(() => {
    scheduler.tick().catch((err) => logger.error("drain loop crashed", { err: String(err) }));
  }, DRAIN_INTERVAL_MS);

  // Kick off a first poll immediately so freshly-deployed kaiad doesn't
  // wait 60s for the first run.
  setImmediate(() => {
    void runPollOnce(query, logger, tx).catch(() => {
      /* logged inside */
    });
  });

  const stop = async () => {
    clearInterval(pollTimer);
    clearInterval(drainTimer);
    await scheduler.stop(STOP_TIMEOUT_MS);
    await pool.end();
  };

  logger.info("build loops started", {
    pollIntervalMs: POLL_INTERVAL_MS,
    drainIntervalMs: DRAIN_INTERVAL_MS,
    maxConcurrentBuilds: settings.maxConcurrentBuilds,
    heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
    orphanStaleSeconds: ORPHAN_STALE_SECONDS,
    registryHost: REGISTRY_HOST
  });
  return { pollTimer, drainTimer, pool, scheduler, stop };
}

// ─── Poller ───────────────────────────────────────────────────────────────

/**
 * One pass over every service. Errors per-service are isolated — one
 * unreachable repo doesn't stop the rest from being polled.
 *
 * Services with at least one same-repo dependency are NOT built from the
 * branch head: building them at a commit their dependency hasn't built
 * would consume an older dependency image. They are built by the chain
 * trigger (pinned to the dependency's commit) and by the catch-up pass at
 * the end of every poll.
 */
export async function runPollOnce(
  query: QueryFn,
  logger: Logger,
  tx: TransactionRunner
): Promise<void> {
  const services = await listAllServicesForPoller(query);
  if (services.length === 0) return;
  const graph = await listServiceDependencyRefs(query);
  for (const svc of services) {
    if (sameRepoDependencies(svc, graph).length > 0) continue;
    try {
      const remoteSha = await gitLsRemoteHead(query, svc);
      if (!remoteSha) continue;
      const lastSha = await getLatestBuildSha(query, svc.id);
      if (lastSha === remoteSha) continue;
      const enq = await enqueueBuild(query, {
        tenantId: svc.tenantId,
        serviceId: svc.id,
        gitSha: remoteSha,
        branch: svc.branch
      });
      logger.info("queued build", {
        serviceId: svc.id,
        name: svc.name,
        sha: remoteSha.slice(0, 12),
        branch: svc.branch,
        buildId: enq.id
      });
    } catch (err) {
      // Don't surface every transient SSH failure — log once per pass and
      // move on. The next tick gets another shot.
      logger.warn("poll service failed", {
        serviceId: svc.id,
        name: svc.name,
        err: (err as Error).message
      });
    }
  }
  await runDependentCatchUp(query, tx, logger, services, graph);
}

/**
 * Catch-up for same-repo dependents: for each (unlocked) dependent, find
 * the most recent commit at which ALL its same-repo deps have a successful
 * build, and queue the dependent at that commit if it is missing there.
 *
 * "Missing" follows enqueueBuildAtShaIfMissing: builds blocked on a
 * dependency (failure_reason "blocked: …") don't count, so they are
 * recovered; genuinely failed builds do count and are never re-queued.
 *
 * Only the LATEST common commit is considered — back-filling older
 * commits would deploy older code after newer code.
 */
export async function runDependentCatchUp(
  query: QueryFn,
  tx: TransactionRunner,
  logger: Logger,
  services: Array<{
    id: string;
    tenantId: string;
    name: string;
    gitRepoUrl: string;
    branch: string;
    dependsOn: string[];
  }>,
  graph: ServiceDependencyRef[]
): Promise<void> {
  for (const svc of services) {
    const deps = sameRepoDependencies(svc, graph);
    if (deps.length === 0) continue;
    try {
      const sha = await getLatestCommonSuccessfulSha(
        query,
        deps.map((d) => d.id),
        svc.branch
      );
      if (!sha) continue;
      const enq = await enqueueBuildAtShaIfMissing(tx, {
        tenantId: svc.tenantId,
        serviceId: svc.id,
        gitSha: sha,
        branch: svc.branch,
        triggeredBy: "poll"
      });
      if (enq) {
        logger.info("catch-up: queued dependent build", {
          serviceId: svc.id,
          name: svc.name,
          sha: sha.slice(0, 12),
          deps: deps.map((d) => d.name),
          buildId: enq.id
        });
      }
    } catch (err) {
      logger.error("catch-up for dependent failed", {
        serviceId: svc.id,
        name: svc.name,
        err: (err as Error).message
      });
    }
  }
}

/**
 * Resolve the latest SHA on the service's watched branch. Uses
 * `git ls-remote` rather than a clone — order of magnitude cheaper, and
 * works against private repos with the same SSH key the service is
 * configured with.
 */
async function gitLsRemoteHead(
  query: QueryFn,
  svc: { id: string; tenantId: string; gitRepoUrl: string; branch: string; sshKeyId: string | null }
): Promise<string | null> {
  const { keyFile, env } = await sshAuthEnvForKey(query, svc.tenantId, svc.sshKeyId);
  try {
    const res = await runProc("git", ["ls-remote", svc.gitRepoUrl, `refs/heads/${svc.branch}`], {
      env,
      timeoutMs: 30_000
    });
    if (res.code !== 0) {
      throw new Error(`git ls-remote exited ${res.code}: ${res.stderr.trim().slice(0, 400)}`);
    }
    const line = res.stdout.split("\n").find((l) => l.trim().length > 0);
    if (!line) return null;
    const sha = line.split(/\s+/)[0];
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } finally {
    if (keyFile) await fs.rm(keyFile, { force: true });
  }
}

// ─── Builder ──────────────────────────────────────────────────────────────

export type DrainSchedulerOptions = {
  /** Limit known at startup (avoids a "changed" log on the first read). */
  initialLimit?: number;
  /** How often a running build's heartbeat_at is touched. */
  heartbeatMs?: number;
  /** How long one read of max_concurrent_builds is reused. */
  settingsCacheMs?: number;
  /** A running build with no heartbeat for this long is orphaned. */
  orphanStaleSeconds?: number;
  /** Build executor — injectable for tests; defaults to runBuild. */
  run?: (build: ServiceBuildRow) => Promise<void>;
  now?: () => number;
};

export type DrainScheduler = {
  /** One pass: sweep orphans, refresh the limit, fill free slots (unawaited). */
  tick(): Promise<void>;
  /** Ids of the builds this process is running right now. */
  inFlightIds(): string[];
  /** Last limit read from build_worker_settings (null before the first read). */
  currentLimit(): number | null;
  /** Stop claiming; resolves once in-flight builds finish or `timeoutMs` elapses. */
  stop(timeoutMs: number): Promise<{ drained: boolean; remaining: string[] }>;
};

/**
 * The parallel-build scheduler behind the drain timer.
 *
 * The DB-side claim (claimNextBuildWithinLimit) is the authoritative,
 * cross-process guard on max_concurrent_builds; the local in-flight set
 * only stops ONE process from over-claiming within a tick. Lowering the
 * limit never interrupts a running build — it just stops new claims
 * until enough builds finish.
 */
export function createDrainScheduler(
  query: QueryFn,
  tx: TransactionRunner,
  logger: Logger,
  opts: DrainSchedulerOptions = {}
): DrainScheduler {
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
  const settingsCacheMs = opts.settingsCacheMs ?? SETTINGS_CACHE_MS;
  const orphanStaleSeconds = opts.orphanStaleSeconds ?? ORPHAN_STALE_SECONDS;
  const run = opts.run ?? ((b: ServiceBuildRow) => runBuild(query, tx, b, logger));
  const now = opts.now ?? Date.now;

  const inFlight = new Map<string, Promise<void>>();
  let limit: number | null = opts.initialLimit ?? null;
  let limitReadAt = -Infinity;
  let stopping = false;
  let ticking = false;

  async function readLimit(): Promise<number> {
    if (limit !== null && now() - limitReadAt < settingsCacheMs) return limit;
    const s = await getBuildWorkerSettings(query);
    limitReadAt = now();
    if (s.maxConcurrentBuilds !== limit) {
      logger.info("build concurrency limit changed", {
        maxConcurrentBuilds: s.maxConcurrentBuilds,
        previous: limit,
        inFlight: inFlight.size
      });
      limit = s.maxConcurrentBuilds;
    }
    return limit;
  }

  async function sweep(): Promise<void> {
    try {
      const r = await sweepOrphanedBuilds(tx, orphanStaleSeconds);
      if (r.orphaned.length > 0) {
        logger.warn("orphaned builds failed and re-queued", {
          orphaned: r.orphaned.map((b) => b.id),
          requeued: r.requeued.map((b) => ({ id: b.id, serviceId: b.serviceId, sha: b.gitSha.slice(0, 12) })),
          staleAfterSeconds: orphanStaleSeconds
        });
      }
    } catch (err) {
      // A failed sweep must not stop this tick from claiming work.
      logger.error("orphan sweep failed", { err: (err as Error).message });
    }
  }

  function launch(build: ServiceBuildRow): void {
    const p = runClaimedBuild(query, build, logger, run, heartbeatMs).finally(() => {
      inFlight.delete(build.id);
    });
    inFlight.set(build.id, p);
  }

  async function tick(): Promise<void> {
    if (stopping || ticking) return;
    ticking = true;
    try {
      await sweep();
      const max = await readLimit();
      while (!stopping && inFlight.size < max) {
        const build = await claimNextBuildWithinLimit(tx, max);
        if (!build) break;
        logger.info("claimed build", { buildId: build.id, serviceId: build.serviceId, inFlight: inFlight.size + 1, limit: max });
        launch(build);
      }
    } finally {
      ticking = false;
    }
  }

  async function stop(timeoutMs: number): Promise<{ drained: boolean; remaining: string[] }> {
    stopping = true;
    if (inFlight.size === 0) return { drained: true, remaining: [] };
    logger.info("waiting for in-flight builds to finish", { inFlight: [...inFlight.keys()], timeoutMs });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    const all = Promise.allSettled([...inFlight.values()]).then(() => "done" as const);
    const outcome = await Promise.race([all, timeout]);
    clearTimeout(timer);
    const remaining = [...inFlight.keys()];
    if (outcome === "timeout") {
      logger.warn("stop timed out with builds still in flight; the orphan sweep will fail and re-queue them", {
        remaining,
        timeoutMs
      });
    }
    return { drained: outcome === "done", remaining };
  }

  return {
    tick,
    inFlightIds: () => [...inFlight.keys()],
    currentLimit: () => limit,
    stop
  };
}

/**
 * Run one already-claimed build with a heartbeat and crash handling. The
 * heartbeat keeps the orphan sweep from mistaking a long build for a dead
 * worker; it is always cleared when the build settles.
 */
async function runClaimedBuild(
  query: QueryFn,
  build: ServiceBuildRow,
  logger: Logger,
  run: (build: ServiceBuildRow) => Promise<void>,
  heartbeatMs: number
): Promise<void> {
  const hb = setInterval(() => {
    heartbeatBuild(query, build.id).catch((err) =>
      logger.warn("build heartbeat failed", { buildId: build.id, err: (err as Error).message })
    );
  }, heartbeatMs);
  try {
    await run(build);
  } catch (err) {
    logger.error("build crashed", {
      buildId: build.id,
      err: (err as Error).message
    });
    await safelyFailBuild(query, build.id, `worker crashed: ${(err as Error).message}`);
  } finally {
    clearInterval(hb);
  }
}

/**
 * Claim ONE build (honouring max_concurrent_builds) and run it to
 * completion. The scheduler above is what the drain timer uses; this
 * single-build form is kept for callers that want a synchronous pass.
 */
export async function runDrainOnce(
  query: QueryFn,
  logger: Logger,
  tx: TransactionRunner
): Promise<void> {
  const { maxConcurrentBuilds } = await getBuildWorkerSettings(query);
  const build = await claimNextBuildWithinLimit(tx, maxConcurrentBuilds);
  if (!build) return;
  await runClaimedBuild(query, build, logger, (b) => runBuild(query, tx, b, logger), HEARTBEAT_INTERVAL_MS);
}

async function runBuild(
  query: QueryFn,
  tx: TransactionRunner,
  build: ServiceBuildRow,
  logger: Logger
): Promise<void> {
  const startedAt = Date.now();
  // Look the service up regardless of `locked`: locking only stops
  // push-triggered builds; a build queued by hand must still run.
  const svc = await getServiceForBuild(query, build.serviceId);
  if (!svc) {
    await safelyFailBuild(query, build.id, "service deleted before build started");
    return;
  }

  // Manual builds are queued with an empty git_sha (the user clicked
  // "Start build" — they don't know or care about the exact SHA, they
  // just want HEAD of the watched branch). Resolve it now so the rest
  // of the build flow has a concrete SHA to pin to.
  if (!build.gitSha) {
    try {
      const head = await gitLsRemoteHead(query, svc);
      if (!head) {
        const reason = `git ls-remote returned no SHA for ${svc.gitRepoUrl}@${svc.branch}`;
        await safelyFailBuild(query, build.id, reason);
        return;
      }
      await updateBuildGitSha(query, build.id, head);
      build.gitSha = head;
      await appendBuildLog(query, build.id, `manual build resolved to ${svc.branch}@${head}\n`);
    } catch (err) {
      await safelyFailBuild(query, build.id, `git ls-remote failed: ${(err as Error).message}`);
      return;
    }
  }

  // The workspace directory lives under /data/builds/<id>/ specifically
  // because the host docker daemon needs to bind-mount the same path
  // when it spawns build containers. /data/builds is bound to
  // ${KAIAD_BUILDS_HOST_DIR} on the host; the worker uses the host path
  // for `-v` flags but the in-container path for its own filesystem ops.
  const buildsRoot = path.join(KAIAD_DATA_DIR, "builds");
  const root = path.join(buildsRoot, build.id);
  const ws = path.join(root, "workspace");
  const artifactsDir = path.join(root, "artifacts");
  // Host equivalents (used only for docker -v flags).
  const hostRoot = BUILDS_HOST_DIR ? path.join(BUILDS_HOST_DIR, build.id) : null;
  const hostWs = hostRoot ? path.join(hostRoot, "workspace") : null;
  const hostArtifacts = hostRoot ? path.join(hostRoot, "artifacts") : null;
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(artifactsDir, { recursive: true });

  await appendBuildLog(
    query,
    build.id,
    banner(
      `${build.triggeredBy === "manual" ? "MANUAL " : ""}build #${build.id.slice(0, 8)} ${svc.name}@${build.gitSha.slice(0, 12)}`
    )
  );

  try {
    // 1) Clone at the exact SHA.
    await cloneAtSha(query, svc, build, ws);

    // 2) Resolve the pipeline definition. Precedence (each fully
    // REPLACES the repo kaiad.yaml — the editor's "override" model):
    //   (a) this service's explicit per-service override (opt-out), then
    //   (b) the repo-scoped override (default scope — shared by every
    //       service built from the same git_repo_url+branch), then
    //   (c) the repo's kaiad.yaml. Missing (c) → no_pipeline (not red).
    const serviceOverride = svc.pipelineOverride?.trim();
    const repoOverride = serviceOverride
      ? undefined
      : (await getRepoPipelineOverride(
          query,
          svc.tenantId,
          svc.gitRepoUrl,
          svc.branch,
          svc.kaiadYamlPath || "kaiad.yaml"
        ))?.trim() || undefined;
    let yamlText: string;
    if (serviceOverride) {
      yamlText = svc.pipelineOverride as string;
      await appendBuildLog(
        query,
        build.id,
        "using per-service pipeline override (repo kaiad.yaml ignored)\n"
      );
    } else if (repoOverride) {
      yamlText = repoOverride;
      await appendBuildLog(
        query,
        build.id,
        "using repo-scoped pipeline override (repo kaiad.yaml ignored)\n"
      );
    } else {
      // svc.kaiadYamlPath is persisted on creation (default "kaiad.yaml")
      // and validated as a safe relative path by the contracts schema,
      // so it's safe to join under the workspace directory.
      const relPath = svc.kaiadYamlPath || "kaiad.yaml";
      const yamlPath = path.join(ws, relPath);
      try {
        yamlText = await fs.readFile(yamlPath, "utf8");
      } catch {
        await appendBuildLog(
          query,
          build.id,
          `${relPath} not found in repo — skipping build\n`
        );
        await finishBuild(query, build.id, { status: "no_pipeline" });
        return;
      }
    }
    await setBuildPipelineYaml(query, build.id, yamlText);

    const parsed = parsePipelineYaml(yamlText);
    if (!parsed.ok) {
      await appendBuildLog(query, build.id, `${parsed.reason}\n`);
      await failBuild(query, build, parsed.reason, logger);
      return;
    }
    // Multi-pipeline kaiad.yaml: pick the slice this MonitoredService is
    // bound to via pipelineName. Single-pipeline yamls return their lone
    // pipeline regardless of pipelineName.
    const picked = selectPipeline(parsed, svc.pipelineName ?? null);
    if (!picked.ok) {
      await appendBuildLog(query, build.id, `${picked.reason}\n`);
      await failBuild(query, build, picked.reason, logger);
      return;
    }
    let pipeline = picked.pipeline;

    // Cache the kind + dependsOn snapshot on the service row so the
    // reverse-lookup (find services that depend on X) and the
    // "skip deploy for supporting services" gate stay cheap. This is
    // pinned to the LATEST kaiad.yaml — if a user removes a dep on
    // main, the next build of THAT service updates the row.
    await updateServicePipelineMeta(query, svc.tenantId, svc.id, {
      kind: pipeline.kind,
      dependsOn: pipeline.dependsOn
    }).catch((err) =>
      logger.warn("updateServicePipelineMeta failed", {
        buildId: build.id,
        err: (err as Error).message
      })
    );

    // Resolve dependsOn → the dep build to consume, plus the
    // system-wide registry-host variables. Same-repo deps (same repo
    // URL + branch) resolve ONLY to their successful build at THIS
    // build's commit — otherwise the build is "blocked" (see
    // builddeps.ts). Other deps resolve to their latest successful
    // build. Bail on the build if any dep is missing (clearer signal
    // than a build that tries to interpolate `{php_image_version}` and
    // fails at `docker pull` because the literal string was left intact).
    //
    // Substitution always runs — kaiad.yaml may reference
    // {kaiad_registry_host} even without dependsOn.
    // Image refs of the resolved deps — Dockerfile mode grants the
    // `docker build` pull access to exactly these kaiad repos.
    let depImageRefs: string[] = [];
    {
      try {
        const depGraph =
          pipeline.dependsOn.length > 0 ? await listServiceDependencyRefs(query, svc.tenantId) : [];
        const { vars, resolved } = await resolveDeps(query, svc.tenantId, pipeline, {
          registryHost: REGISTRY_HOST,
          registryInternal: REGISTRY_INTERNAL,
          dependent: {
            gitRepoUrl: svc.gitRepoUrl,
            branch: svc.branch,
            gitSha: build.gitSha,
            services: depGraph
          }
        });
        for (const r of resolved) {
          await appendBuildLog(
            query,
            build.id,
            `dep: ${r.depName} → build ${r.buildId.slice(0, 8)} sha=${r.gitSha.slice(0, 12)}` +
              (r.imageRef ? ` image=${r.imageRef}` : "") +
              "\n"
          );
        }
        depImageRefs = resolved.flatMap((r) => (r.imageRef ? [r.imageRef] : []));
        const sub = substitutePipeline(pipeline, vars);
        if (sub.missing.length > 0) {
          const reason =
            `unresolved template variable(s) in kaiad.yaml: {${sub.missing.join("} {")}}\n` +
            `available: ${Object.keys(vars).map((k) => "{" + k + "}").join(" ") || "(none)"}`;
          await appendBuildLog(query, build.id, `${reason}\n`);
          await failBuild(query, build, reason, logger);
          return;
        }
        pipeline = sub.pipeline;
      } catch (err) {
        if (err instanceof BuildBlockedError) {
          // Not a real failure of THIS service: deploy nothing and raise
          // no incident. The chain trigger / catch-up pass re-queues it
          // once the dependency succeeds at this commit.
          await appendBuildLog(query, build.id, `${err.message}\n`);
          await finishBuild(query, build.id, { status: "failed", failureReason: err.message });
          logger.info("build blocked on same-repo dependency", {
            buildId: build.id,
            serviceId: build.serviceId,
            sha: build.gitSha.slice(0, 12),
            dep: err.depName,
            reason: err.message
          });
          return;
        }
        if (err instanceof BuildDepsError) {
          await appendBuildLog(query, build.id, `${err.message}\n`);
          await failBuild(query, build, err.message, logger);
          return;
        }
        throw err;
      }
    }

    // ── Dockerfile mode (replaces the build step only) ──
    //    `docker build -t <ref>` against the host daemon, then `docker
    //    push`. Image config (entrypoint, exposed ports, base) comes
    //    from the Dockerfile, so we skip the crane-assembly flow below.
    //    `runtime` (env/secretEnv/volumes/command) is NOT a build input
    //    — it's applied at deploy time, same as for a built image.
    if (pipeline.dockerfile) {
      // Dockerfile mode reads the build context with the docker CLI
      // (which runs INSIDE the kaiad container), so the path passed
      // to `docker build` must be the container-side workspace path
      // — NOT the host path. The CLI tarballs and POSTs the context
      // to the daemon; the daemon never reads it from its own
      // filesystem.
      const built = await buildViaDockerfile({
        query,
        buildId: build.id,
        rootDir: root,
        ws,
        pipeline,
        serviceName: svc.name,
        sha: build.gitSha,
        pullImageRefs: depImageRefs
      });
      if (!built.ok) {
        await failBuild(query, build, built.reason, logger);
        return;
      }
      await appendBuildLog(query, build.id, `done in ${((Date.now() - startedAt) / 1000).toFixed(1)}s\n`);
      await finishBuild(query, build.id, { status: "success", imageRef: built.imageRef });
      logger.info("build succeeded", {
        buildId: build.id,
        sha: build.gitSha.slice(0, 12),
        imageRef: built.imageRef,
        mode: "dockerfile"
      });
      // Continuous deployment: every successful DEPLOYABLE build
      // dispatches a redeploy to bound agents. SUPPORTING builds
      // produce inputs for other services' builds — there's nothing
      // to deploy on the agent side.
      if (pipeline.kind === "deployable") {
        await dispatchRedeployToBoundAgents(
          query,
          build.id,
          build.serviceId,
          svc.name,
          built.imageRef,
          pipeline,
          logger
        ).catch((err) => {
          logger.warn("redeploy dispatch failed", {
            buildId: build.id,
            err: (err as Error).message
          });
        });
      }
      // Trigger downstream builds: any service in this tenant that
      // depends on the one we just built. The chain only fires on
      // success (no point cascading a broken base image).
      await triggerDependentBuilds(query, tx, svc, build.gitSha, logger).catch((err) =>
        logger.warn("dependent-build trigger failed", {
          buildId: build.id,
          err: (err as Error).message
        })
      );
      return;
    }

    // 3) Run the build container, if defined. Requires KAIAD_BUILDS_HOST_DIR
    //    so the spawned container can see the same workspace.
    if (pipeline.build) {
      if (!hostWs || !hostArtifacts) {
        const reason =
          "KAIAD_BUILDS_HOST_DIR is not set; build steps require a shared host bind mount " +
          "so the spawned container can see the workspace. Set it in the compose env.";
        await appendBuildLog(query, build.id, `${reason}\n`);
        await failBuild(query, build, reason, logger);
        return;
      }
      await appendBuildLog(query, build.id, banner(`build stage — image=${pipeline.build.image}`));
      const buildOk = await runBuildContainer({
        query,
        buildId: build.id,
        hostWs,
        hostArtifacts,
        rootDir: root,
        pipeline,
        sha: build.gitSha,
        branch: build.branch,
        serviceName: svc.name
      });
      if (!buildOk.ok) {
        await failBuild(query, build, buildOk.reason, logger);
        return;
      }
    }

    // 4) Capture artifacts.
    const captured = await captureArtifacts(query, build.id, artifactsDir, pipeline.artifacts);
    if (!captured.ok) {
      await failBuild(query, build, captured.reason, logger);
      return;
    }

    // 5) Build + push runtime image (if defined).
    let imageRef: string | null = null;
    if (pipeline.runtime) {
      const built = await buildRuntimeImage({
        query,
        buildId: build.id,
        rootDir: root,
        artifactsDir,
        pipeline,
        serviceName: svc.name,
        sha: build.gitSha
      });
      if (!built.ok) {
        await failBuild(query, build, built.reason, logger);
        return;
      }
      imageRef = built.imageRef;
    } else {
      await appendBuildLog(query, build.id, "no runtime: section — skipping image build\n");
    }

    await appendBuildLog(query, build.id, `done in ${((Date.now() - startedAt) / 1000).toFixed(1)}s\n`);
    await finishBuild(query, build.id, { status: "success", imageRef });
    logger.info("build succeeded", { buildId: build.id, sha: build.gitSha.slice(0, 12), imageRef });

    // Continuous deployment — every successful DEPLOYABLE build
    // dispatches a redeploy to bound agents. SUPPORTING builds
    // (base images / libraries) produce inputs for other builds
    // and aren't deployed themselves.
    if (imageRef && pipeline.kind === "deployable") {
      await dispatchRedeployToBoundAgents(
        query,
        build.id,
        build.serviceId,
        svc.name,
        imageRef,
        pipeline,
        logger
      ).catch((err) => {
        logger.warn("redeploy dispatch failed", {
          buildId: build.id,
          err: (err as Error).message
        });
      });
    }
    // Trigger downstream builds.
    await triggerDependentBuilds(query, tx, svc, build.gitSha, logger).catch((err) =>
      logger.warn("dependent-build trigger failed", {
        buildId: build.id,
        err: (err as Error).message
      })
    );
  } finally {
    // Best-effort cleanup. /tmp gets reaped on container restart anyway,
    // but leaving 1 GB of node_modules around per build adds up.
    fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

// ─── Build container runner ────────────────────────────────────────────────

async function runBuildContainer(params: {
  query: QueryFn;
  buildId: string;
  /** Path on the HOST to the build's workspace dir. */
  hostWs: string;
  /** Path on the HOST to the build's artifacts dir. */
  hostArtifacts: string;
  /** Workspace root INSIDE the kaiad container — used for the per-build docker config dir. */
  rootDir: string;
  pipeline: PipelineDefinition;
  sha: string;
  branch: string;
  serviceName: string;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { query, buildId, hostWs, hostArtifacts, rootDir, pipeline, sha, branch, serviceName } = params;
  if (!pipeline.build) return { ok: true };

  const envArgs = Object.entries(pipeline.build.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const stepScript = pipeline.build.steps
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .join("\n");

  // If the build.image is hosted on the kaiad registry (typically a
  // dep's runtime image), the host docker daemon needs credentials to
  // pull it. The CLI honours DOCKER_CONFIG and forwards X-Registry-Auth
  // to the daemon on /images/create, so a per-build config with a
  // pre-minted registrytoken is all we need.
  const buildCfgDir = path.join(rootDir, "docker-build-config");
  const kaiadRepo = kaiadRepoFromImageRef(pipeline.build.image);
  if (kaiadRepo) {
    await fs.mkdir(buildCfgDir, { recursive: true });
    const authEntry = buildKaiadRegistryAuthEntry([kaiadRepo], ["pull"]);
    await fs.writeFile(
      path.join(buildCfgDir, "config.json"),
      JSON.stringify(
        {
          auths: {
            [REGISTRY_INTERNAL]: authEntry,
            [REGISTRY_HOST]: authEntry
          }
        },
        null,
        2
      )
    );
  }
  const dockerEnv = kaiadRepo
    ? { ...process.env, DOCKER_CONFIG: buildCfgDir }
    : process.env;

  // `--pull always` so a moving base tag (e.g. `node:22`) picks up the
  // registry's current image (security patches) instead of a stale
  // copy cached on the host daemon.
  const dockerArgs = [
    "run",
    "--rm",
    "--pull",
    "always",
    "-v",
    `${hostWs}:/workspace`,
    "-v",
    `${hostArtifacts}:/artifacts`,
    "-w",
    "/workspace",
    "-e",
    `GIT_SHA=${sha}`,
    "-e",
    `GIT_BRANCH=${branch}`,
    "-e",
    `KAIAD_SERVICE_NAME=${serviceName}`,
    ...envArgs,
    pipeline.build.image,
    // `set -euo pipefail` so a step failure stops the build immediately;
    // newline-joined so each user step can be a multi-command line.
    "sh",
    "-c",
    `set -eu\n${stepScript}`
  ];

  const res = await runProcStreaming("docker", dockerArgs, {
    onChunk: (chunk) => appendBuildLog(query, buildId, chunk),
    timeoutMs: BUILD_TIMEOUT_MS,
    env: dockerEnv
  });
  if (res.code !== 0) {
    return { ok: false, reason: `build step exited with code ${res.code}` };
  }
  return { ok: true };
}

// ─── Artifact capture ──────────────────────────────────────────────────────

async function captureArtifacts(
  query: QueryFn,
  buildId: string,
  artifactsDir: string,
  wanted: string[]
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (wanted.length === 0) return { ok: true };
  const dest = path.join(KAIAD_DATA_DIR, "builds", buildId);
  await fs.mkdir(dest, { recursive: true });

  for (const name of wanted) {
    const src = path.join(artifactsDir, name);
    let stat: import("fs").Stats;
    try {
      stat = await fs.stat(src);
    } catch {
      return { ok: false, reason: `artifact "${name}" not produced under /artifacts` };
    }
    if (!stat.isFile()) {
      return { ok: false, reason: `artifact "${name}" is not a regular file` };
    }
    const data = await fs.readFile(src);
    const sha256 = crypto.createHash("sha256").update(data).digest("hex");
    const safeRel = name.replace(/[^A-Za-z0-9._-]/g, "_");
    const finalDst = path.join(dest, safeRel);
    await fs.writeFile(finalDst, data);
    await recordBuildArtifact(query, {
      buildId,
      name,
      sizeBytes: data.length,
      sha256,
      relPath: safeRel
    });
    await appendBuildLog(query, buildId, `captured artifact ${name} (${data.length} bytes)\n`);
  }
  return { ok: true };
}

// ─── Runtime image build + push ────────────────────────────────────────────

/**
 * Assemble + push the runtime image without going through the host
 * docker daemon. We use crane (already baked into the kaiad image for
 * the agent push-on-boot flow) for three reasons:
 *
 *   1) crane runs inside the kaiad container, so it can resolve compose
 *      DNS names like `registry:5000` — the host docker daemon can't.
 *   2) The build artifacts produced by the build step live INSIDE the
 *      kaiad container (under /data/builds). Asking host docker to
 *      `docker build` would require the artifacts to also exist on the
 *      host filesystem, which only works because of the bind mount;
 *      crane reads them directly without that detour.
 *   3) The auth flow (~/.docker/config.json with `registrytoken`) is
 *      already set up by push-agent-on-boot.sh; crane reuses it.
 *
 * Layer construction:
 *   /tmp/build/<id>/layer-root/<runtime.copy[].to>  (mirrors the absolute
 *                                                    path each artifact
 *                                                    will appear at)
 *   tar -C layer-root -cf layer.tar .
 *   crane append --base <runtime.image> --new_layer layer.tar
 *                --new_tag <ref>          # pushes directly to registry
 *   crane mutate <ref> --entrypoint=<...> --exposed-ports=<...>
 *                --tag <ref>              # mutates in-registry, overwrite tag
 *   crane tag <ref> latest                # moves :latest pointer
 *
 * Note crane mutate's first positional is an image REFERENCE, not a
 * tarball — feeding it a /path/to/tarball ends up interpreted as
 * `index.docker.io/path/to/tarball:latest` and 401s. The append step
 * therefore must push first.
 */
async function buildRuntimeImage(params: {
  query: QueryFn;
  buildId: string;
  rootDir: string;
  artifactsDir: string;
  pipeline: PipelineDefinition;
  serviceName: string;
  sha: string;
}): Promise<{ ok: true; imageRef: string } | { ok: false; reason: string }> {
  const { query, buildId, rootDir, artifactsDir, pipeline, serviceName, sha } = params;
  const runtime = pipeline.runtime!;

  // crane mutate uses `,` as a separator inside --entrypoint and --cmd.
  // Reject args that contain a comma so we don't silently corrupt the
  // runtime command. Covers both kaiad.yaml's `command` AND the optional
  // `entrypoint` (when present, it becomes the image's ENTRYPOINT and
  // `command` becomes the CMD).
  //
  // Both fields are optional: when neither is set, we skip
  // `--entrypoint`/`--cmd` entirely so the runtime image inherits the
  // base image's existing ENTRYPOINT/CMD (e.g. `nginx:alpine`'s default
  // CMD), instead of erroring on a missing required field.
  const entrypointArgs = runtime.entrypoint ?? runtime.command ?? null;
  const cmdArgs = runtime.entrypoint ? runtime.command ?? null : null;
  for (const arg of [...(entrypointArgs ?? []), ...(cmdArgs ?? [])]) {
    if (arg.includes(",")) {
      return {
        ok: false,
        reason: `runtime.entrypoint/command arg "${arg}" contains a comma, which crane mutate cannot disambiguate`
      };
    }
  }

  await appendBuildLog(query, buildId, banner("runtime image (crane assembly)"));

  // 0) Per-build docker config. We start from the container-wide
  //    ~/.docker/config.json (which holds operator-managed creds for
  //    upstream registries — e.g. `docker login ghcr.io` so crane can
  //    pull private base images) and OVERRIDE the kaiad-registry
  //    entries with a pre-minted JWT (`registrytoken`).
  //
  //    JWT scope:
  //      - push+pull on `serviceName` (we're pushing THIS service's image)
  //      - pull on `kaiad-agent` (crane append against the kaiad-agent
  //        base in `crane append --base kaiad-agent`)
  //      - pull on `runtime.image`'s repo, if that's a kaiad-hosted ref
  //        (e.g. `panel.kaiad.dev/php-image:...` for builds that depend
  //        on another in-house image). Without this, crane append
  //        returns "Token lacks pull access to repository:<base>".
  //
  //    See `buildKaiadRegistryAuthEntry` — it falls back to Basic auth
  //    only when the worker can't read the registry-auth keypair (i.e.
  //    standalone worker, not embedded in a kaiad container).
  const dockerCfgDir = path.join(rootDir, "docker-config");
  // Push-scoped repos (the service image we're producing).
  const pushRepos = [serviceName];
  // Pull-scoped repos (everything crane needs to fetch). Default
  // includes kaiad-agent; add the base image's repo when it's kaiad-
  // hosted so crane append's pull is authorized.
  const pullRepos = ["kaiad-agent"];
  const baseRepo = kaiadRepoFromImageRef(runtime.image);
  if (baseRepo && baseRepo !== serviceName) pullRepos.push(baseRepo);
  const pushAccess: RegistryAccess[] = pushRepos.map((name) => ({
    type: "repository",
    name,
    actions: ["push", "pull"]
  }));
  const pullAccess: RegistryAccess[] = pullRepos.map((name) => ({
    type: "repository",
    name,
    actions: ["pull"]
  }));
  const craneEnv = await writeKaiadDockerConfig(dockerCfgDir, [...pushAccess, ...pullAccess]);

  const internalRef = `${REGISTRY_INTERNAL}/${serviceName}:${sha}`;
  const internalLatestRef = `${REGISTRY_INTERNAL}/${serviceName}:latest`;
  // Image ref recorded in the DB / shown in the panel. Uses the
  // EXTERNAL hostname agents pull from. The actual blobs are the same.
  const externalRef = `${REGISTRY_HOST}/${serviceName}:${sha}`;

  // Collect every layer we need to append in order. crane append takes
  // ONE new_layer per call, so multiple layers are chained through
  // tarball outputs. The order is: copy-derived layer first (if any
  // runtime.copy entries) then each entry in runtime.layers in order.
  const layersToAppend: string[] = [];

  if (runtime.copy.length > 0) {
    const layerRoot = path.join(rootDir, "layer-root");
    await fs.mkdir(layerRoot, { recursive: true });
    for (const c of runtime.copy) {
      const src = path.join(artifactsDir, c.from);
      // c.to is an absolute path inside the runtime image. Strip the
      // leading slash so the tar entries are relative to the rootfs.
      const dst = path.join(layerRoot, c.to.replace(/^\/+/, ""));
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.copyFile(src, dst);
    }
    const copyLayerTar = path.join(rootDir, "copy-layer.tar");
    const tarRes = await runProcStreaming("tar", ["-C", layerRoot, "-cf", copyLayerTar, "."], {
      onChunk: (chunk) => appendBuildLog(query, buildId, chunk),
      timeoutMs: 60_000
    });
    if (tarRes.code !== 0) {
      return { ok: false, reason: `tar (copy layer) exited with code ${tarRes.code}` };
    }
    layersToAppend.push(copyLayerTar);
  }

  for (const layerName of runtime.layers) {
    layersToAppend.push(path.join(artifactsDir, layerName));
  }

  // Chain crane append calls through intermediate tarballs. Each call
  // takes the previous result as `--base` and writes the next tarball
  // via `--output`. After the last layer, `crane push` ships the
  // final tarball to <internalRef>.
  let prevBase: string = runtime.image; // first iteration uses the registry base
  for (let i = 0; i < layersToAppend.length; i++) {
    const stagePath = path.join(rootDir, `stage-${i}.tar`);
    const appendArgs = [
      ...(REGISTRY_INSECURE ? ["--insecure"] : []),
      "append",
      "--base",
      prevBase,
      "--new_layer",
      layersToAppend[i],
      "--new_tag",
      internalRef,
      "--output",
      stagePath
    ];
    const appendRes = await runProcStreaming("crane", appendArgs, {
      env: craneEnv,
      onChunk: (chunk) => appendBuildLog(query, buildId, chunk),
      timeoutMs: BUILD_TIMEOUT_MS
    });
    if (appendRes.code !== 0) {
      return {
        ok: false,
        reason: `crane append (stage ${i}) exited with code ${appendRes.code}`
      };
    }
    prevBase = stagePath;
  }

  if (layersToAppend.length === 0) {
    // No layers to add — just tag the base image as <internalRef> so
    // mutate has something to operate on. crane copy is registry-to-
    // registry, which is what we want.
    const copyArgs = [
      ...(REGISTRY_INSECURE ? ["--insecure"] : []),
      "copy",
      runtime.image,
      internalRef
    ];
    const copyRes = await runProcStreaming("crane", copyArgs, {
      env: craneEnv,
      onChunk: (chunk) => appendBuildLog(query, buildId, chunk),
      timeoutMs: BUILD_TIMEOUT_MS
    });
    if (copyRes.code !== 0) {
      return { ok: false, reason: `crane copy ${runtime.image} → <ref> exited ${copyRes.code}` };
    }
  } else {
    // Push the final-stage tarball to the registry so mutate can pull
    // it back by ref.
    const pushArgs = [
      ...(REGISTRY_INSECURE ? ["--insecure"] : []),
      "push",
      prevBase,
      internalRef
    ];
    const pushRes = await runProcStreaming("crane", pushArgs, {
      env: craneEnv,
      onChunk: (chunk) => appendBuildLog(query, buildId, chunk),
      timeoutMs: BUILD_TIMEOUT_MS
    });
    if (pushRes.code !== 0) {
      return { ok: false, reason: `crane push (final stage) exited with code ${pushRes.code}` };
    }
  }

  // 3) crane mutate — pull the just-pushed image, set entrypoint +
  //    exposed ports, push back to the same tag.
  // When `entrypoint` is set, it becomes the image's ENTRYPOINT and
  // `command` becomes the CMD (default args). When absent, `command`
  // stays the ENTRYPOINT — the original single-field behaviour, so
  // existing kaiad.yaml files keep building identically.
  const mutateArgs: string[] = [
    ...(REGISTRY_INSECURE ? ["--insecure"] : []),
    "mutate",
    internalRef,
    "--tag",
    internalRef
  ];
  if (entrypointArgs && entrypointArgs.length > 0) {
    mutateArgs.push(`--entrypoint=${entrypointArgs.join(",")}`);
  }
  if (cmdArgs && cmdArgs.length > 0) {
    mutateArgs.push(`--cmd=${cmdArgs.join(",")}`);
  }
  for (const p of pipeline.ports) {
    mutateArgs.push(`--exposed-ports=${p.port}/${p.protocol.toLowerCase()}`);
  }
  const mutateRes = await runProcStreaming("crane", mutateArgs, {
    env: craneEnv,
    onChunk: (chunk) => appendBuildLog(query, buildId, chunk),
    timeoutMs: BUILD_TIMEOUT_MS
  });
  if (mutateRes.code !== 0) {
    return { ok: false, reason: `crane mutate exited with code ${mutateRes.code}` };
  }

  const tagArgs = [
    ...(REGISTRY_INSECURE ? ["--insecure"] : []),
    "tag",
    internalRef,
    "latest"
  ];
  const tagRes = await runProcStreaming("crane", tagArgs, {
    env: craneEnv,
    onChunk: (chunk) => appendBuildLog(query, buildId, chunk),
    timeoutMs: BUILD_TIMEOUT_MS
  });
  if (tagRes.code !== 0) {
    // Non-fatal: the immutable tag already pushed; missing :latest is
    // a degraded but recoverable state.
    await appendBuildLog(
      query,
      buildId,
      `WARNING: crane tag ${internalLatestRef} exited ${tagRes.code} — :latest may not move\n`
    );
  }

  return { ok: true, imageRef: externalRef };
}

// ─── Git clone helper ──────────────────────────────────────────────────────

async function cloneAtSha(
  query: QueryFn,
  svc: { id: string; tenantId: string; gitRepoUrl: string; sshKeyId: string | null },
  build: ServiceBuildRow,
  ws: string
): Promise<void> {
  const { keyFile, env } = await sshAuthEnvForKey(query, svc.tenantId, svc.sshKeyId);
  try {
    await appendBuildLog(query, build.id, `cloning ${svc.gitRepoUrl} @ ${build.gitSha.slice(0, 12)}\n`);
    // Two-step: shallow init + fetch the exact SHA. Faster than a full
    // clone and works even when the SHA is no longer at branch head.
    await runOrThrow(query, build.id, "git", ["init", "-q"], { cwd: ws, env });
    await runOrThrow(query, build.id, "git", ["remote", "add", "origin", svc.gitRepoUrl], {
      cwd: ws,
      env
    });
    await runOrThrow(
      query,
      build.id,
      "git",
      ["fetch", "--depth=1", "origin", build.gitSha],
      { cwd: ws, env, timeoutMs: 300_000 }
    );
    await runOrThrow(query, build.id, "git", ["checkout", "-q", build.gitSha], { cwd: ws, env });
  } finally {
    if (keyFile) await fs.rm(keyFile, { force: true });
  }
}

async function runOrThrow(
  query: QueryFn,
  buildId: string,
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
): Promise<void> {
  const res = await runProcStreaming(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    onChunk: (chunk) => appendBuildLog(query, buildId, chunk),
    timeoutMs: opts.timeoutMs
  });
  if (res.code !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited ${res.code}`);
  }
}

// ─── SSH key resolution ────────────────────────────────────────────────────

/**
 * Materialize the service's SSH key (if any) into a tmpfile and return
 * an env that points GIT_SSH_COMMAND at it. Caller is responsible for
 * unlinking `keyFile` when done — see usage in cloneAtSha / gitLsRemoteHead.
 *
 * For `local_path` keys we just point GIT_SSH_COMMAND at the existing
 * file; no tmpfile is materialized. For uploaded keys we write a 0600
 * tmpfile so ssh's strict perms check doesn't refuse it.
 */
async function sshAuthEnvForKey(
  query: QueryFn,
  tenantId: string,
  sshKeyId: string | null
): Promise<{ keyFile: string | null; env: NodeJS.ProcessEnv }> {
  if (!sshKeyId) {
    return { keyFile: null, env: { ...process.env } };
  }
  const { rows } = await query(
    `SELECT type, private_key_encrypted, local_path FROM ssh_keys WHERE tenant_id = $1 AND id = $2`,
    [tenantId, sshKeyId]
  );
  if (rows.length === 0) {
    return { keyFile: null, env: { ...process.env } };
  }
  const row = rows[0];
  let keyFile: string | null = null;
  let identity: string | null = null;
  if (String(row.type) === "local_path" && row.local_path) {
    identity = String(row.local_path);
  } else if (row.private_key_encrypted) {
    // The API encrypts uploaded keys before storage with AES-256-GCM
    // (see apps/api/src/postgresDomainStore.ts). The stored value is
    // `<iv-b64>:<ciphertext-b64>:<tag-b64>` — decrypt with the same
    // KAIAD_ENCRYPTION_KEY so we can hand a real OpenSSH key to ssh.
    const decrypted = decryptSshKey(String(row.private_key_encrypted));
    if (!decrypted) {
      // Refuse to write garbage that ssh would reject anyway. Caller
      // sees a clearer "permission denied" with this in the build log.
      throw new Error(
        "ssh key decrypt failed (KAIAD_ENCRYPTION_KEY mismatch with the API that uploaded it?)"
      );
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kaiad-ssh-"));
    keyFile = path.join(dir, "id");
    let body = decrypted;
    // OpenSSH refuses keys without a trailing newline.
    if (!body.endsWith("\n")) body += "\n";
    await fs.writeFile(keyFile, body, { mode: 0o600 });
    identity = keyFile;
  }
  const env = { ...process.env };
  if (identity) {
    env.GIT_SSH_COMMAND = `ssh -i ${identity} -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null`;
  }
  return { keyFile, env };
}

// ─── Process spawn helpers ─────────────────────────────────────────────────

type ProcResult = { code: number; stdout: string; stderr: string };

function runProc(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
): Promise<ProcResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString("utf8");
    });
    const t = opts.timeoutMs
      ? setTimeout(() => {
          child.kill("SIGKILL");
        }, opts.timeoutMs)
      : null;
    child.on("close", (code) => {
      if (t) clearTimeout(t);
      resolve({ code: code ?? -1, stdout: out, stderr: err });
    });
    child.on("error", (e) => {
      if (t) clearTimeout(t);
      resolve({ code: -1, stdout: out, stderr: `${err}\nspawn error: ${e.message}` });
    });
  });
}

function runProcStreaming(
  cmd: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    onChunk: (chunk: string) => Promise<void> | void;
    timeoutMs?: number;
  }
): Promise<{ code: number }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const flush = (buf: Buffer) => {
      const s = buf.toString("utf8");
      if (s) {
        Promise.resolve(opts.onChunk(s)).catch(() => {
          /* logging into the build row is best-effort */
        });
      }
    };
    child.stdout.on("data", flush);
    child.stderr.on("data", flush);
    const t = opts.timeoutMs
      ? setTimeout(() => {
          child.kill("SIGKILL");
        }, opts.timeoutMs)
      : null;
    child.on("close", (code) => {
      if (t) clearTimeout(t);
      resolve({ code: code ?? -1 });
    });
    child.on("error", (e) => {
      if (t) clearTimeout(t);
      Promise.resolve(opts.onChunk(`spawn error: ${e.message}\n`)).catch(() => {});
      resolve({ code: -1 });
    });
  });
}

// ─── Misc helpers ──────────────────────────────────────────────────────────

// ─── Dockerfile-mode build ────────────────────────────────────────────────

/**
 * `docker build` + `docker push` against the host daemon. The image
 * itself (entrypoint, env, exposed ports, etc.) is what the Dockerfile
 * declares — we don't post-process with crane.
 *
 * Push goes to the EXTERNAL hostname (panel.dev.kaiad.dev), not the
 * compose-internal `registry:5000`, because the host docker daemon
 * can't resolve compose DNS. The host's openresty terminates TLS and
 * forwards to the registry container.
 */
async function buildViaDockerfile(params: {
  query: QueryFn;
  buildId: string;
  /** Container-side root used for staging (DOCKER_CONFIG + saved tar). */
  rootDir: string;
  /** Container-side path to the cloned workspace. */
  ws: string;
  pipeline: PipelineDefinition;
  serviceName: string;
  sha: string;
  /**
   * Image refs of resolved dependsOn deps. Their kaiad-hosted repos get
   * pull scope on the `docker build` token so `FROM ${DEP_IMAGE}` (via
   * a `{dep_image_ref}` build-arg) can pull a private tenant image.
   */
  pullImageRefs?: string[];
}): Promise<{ ok: true; imageRef: string } | { ok: false; reason: string }> {
  const { query, buildId, rootDir, ws, pipeline, serviceName, sha, pullImageRefs = [] } = params;
  const df = pipeline.dockerfile;
  if (!df) {
    return { ok: false, reason: "buildViaDockerfile called without pipeline.dockerfile" };
  }

  // The internal ref (registry:5000/...) is what crane actually pushes
  // to — the kaiad registry there accepts the same Basic→JWT exchange
  // that build+runtime mode uses. The external ref (panel.dev.kaiad.dev/
  // ...) is what we record in the DB so agents pull from the operator-
  // facing hostname. Blobs are identical; only the path differs.
  const internalRef = `${REGISTRY_INTERNAL}/${serviceName}:${sha}`;
  const internalLatestRef = `${REGISTRY_INTERNAL}/${serviceName}:latest`;
  const externalRef = `${REGISTRY_HOST}/${serviceName}:${sha}`;

  await appendBuildLog(query, buildId, banner(`dockerfile mode — ${df.path} @ ${df.context}`));

  const ctxPath = path.posix.join(ws, df.context);
  const dockerfilePath = path.posix.join(ws, df.path);

  // Build with the INTERNAL ref as the only tag the daemon sees. We
  // could leave the external tag off entirely — `crane push` ships
  // the layers and `crane tag` aliases :latest, both via the kaiad
  // registry's own auth surface that doesn't depend on the host
  // docker daemon being logged in.
  // `--pull` so FROM images are re-resolved against the registry on
  // every build instead of reusing a stale base cached on the host.
  const buildArgs: string[] = ["build", "--pull", "-f", dockerfilePath, "-t", internalRef];
  for (const [k, v] of Object.entries(df.args)) {
    buildArgs.push("--build-arg", `${k}=${v}`);
  }
  if (df.target) {
    buildArgs.push("--target", df.target);
  }
  buildArgs.push(ctxPath);

  // Per-build DOCKER_CONFIG for `docker build`: pull scope on this
  // service's own repo plus every kaiad-hosted dependsOn image, so a
  // Dockerfile whose base is a private tenant image can pull it. Only
  // dependsOn repos are granted — deps are resolved within the tenant,
  // so a Dockerfile can't name its way into another tenant's repo.
  const buildPullRepos = [serviceName];
  for (const ref of pullImageRefs) {
    const repo = kaiadRepoFromImageRef(ref);
    if (repo && !buildPullRepos.includes(repo)) buildPullRepos.push(repo);
  }
  const buildEnv = await writeKaiadDockerConfig(
    path.join(rootDir, "docker-build-config"),
    buildPullRepos.map((name) => ({ type: "repository", name, actions: ["pull"] }))
  );
  await appendBuildLog(query, buildId, `registry pull scope: ${buildPullRepos.join(", ")}\n`);

  const buildRes = await runProcStreaming("docker", buildArgs, {
    env: buildEnv,
    onChunk: (chunk) => appendBuildLog(query, buildId, chunk),
    timeoutMs: BUILD_TIMEOUT_MS
  });
  if (buildRes.code !== 0) {
    return { ok: false, reason: `docker build exited with code ${buildRes.code}` };
  }

  // ── Crane-based push (replaces `docker push`) ─────────────────────
  //
  // Why not `docker push`: the host docker daemon authenticates with
  // Basic auth from ~/.docker/config.json, but the kaiad registry
  // demands a JWT. docker login can't do the JWT exchange; crane CAN.
  // So we route the dockerfile-mode image through crane via
  // `docker save | crane push -`.
  //
  // Separate config minted AFTER the build: push scope on this
  // service's repo, and a fresh token — a long build can outlive the
  // build token's TTL.
  const craneEnv = await writeKaiadDockerConfig(path.join(rootDir, "docker-config"), [
    { type: "repository", name: serviceName, actions: ["push", "pull"] }
  ]);

  // 1) Export the built image as an OCI tarball.
  const imageTar = path.join(rootDir, "image.tar");
  const saveRes = await runProcStreaming("sh", ["-c", `docker save ${internalRef} -o ${imageTar}`], {
    onChunk: (chunk) => appendBuildLog(query, buildId, chunk),
    timeoutMs: BUILD_TIMEOUT_MS
  });
  if (saveRes.code !== 0) {
    return { ok: false, reason: `docker save exited with code ${saveRes.code}` };
  }

  // 2) Push the tar to the kaiad registry via crane.
  const pushArgs = [...(REGISTRY_INSECURE ? ["--insecure"] : []), "push", imageTar, internalRef];
  const pushRes = await runProcStreaming("crane", pushArgs, {
    env: craneEnv,
    onChunk: (chunk) => appendBuildLog(query, buildId, chunk),
    timeoutMs: BUILD_TIMEOUT_MS
  });
  if (pushRes.code !== 0) {
    return { ok: false, reason: `crane push exited with code ${pushRes.code}` };
  }

  // 3) Move the :latest tag. Non-fatal: :latest going stale is a
  //    degraded but recoverable state — the immutable :<sha> tag is
  //    what the agent actually deploys.
  const tagRes = await runProcStreaming(
    "crane",
    [...(REGISTRY_INSECURE ? ["--insecure"] : []), "tag", internalRef, "latest"],
    {
      env: craneEnv,
      onChunk: (chunk) => appendBuildLog(query, buildId, chunk),
      timeoutMs: BUILD_TIMEOUT_MS
    }
  );
  if (tagRes.code !== 0) {
    await appendBuildLog(
      query,
      buildId,
      `WARNING: crane tag ${internalLatestRef} exited ${tagRes.code} — :latest may not move\n`
    );
  }

  return { ok: true, imageRef: externalRef };
}

// ─── Chain-build trigger ──────────────────────────────────────────────────
//
// When a service finishes building (success), services that listed it
// in `dependsOn` need a fresh build so they pick up the new image.
//
//   - SAME-REPO dependents (same normalised repo URL + branch) are built
//     at the dependency build's OWN commit — never the branch head — and
//     only once ALL their same-repo deps have a successful build at that
//     commit. The enqueue is idempotent (enqueueBuildAtShaIfMissing) and
//     shared with the poller's catch-up pass.
//   - Dependents in another repo/branch keep the previous behaviour: a
//     manual-style build (empty SHA, HEAD of their branch resolved at run
//     time), since the dependency's commit means nothing in their repo.

async function triggerDependentBuilds(
  query: QueryFn,
  tx: TransactionRunner,
  dep: { id: string; tenantId: string; name: string; gitRepoUrl: string; branch: string },
  gitSha: string,
  logger: Logger
): Promise<void> {
  const graph = await listServiceDependencyRefs(query, dep.tenantId);
  // Locked dependents are on a manual release cadence: never auto-build
  // them off a dependency's success (same rule as the poller).
  const dependents = graph.filter(
    (s) => s.id !== dep.id && s.dependsOn.includes(dep.name) && !s.locked
  );
  const failures: string[] = [];
  for (const d of dependents) {
    try {
      if (!isSameRepo(d, dep)) {
        const enq = await enqueueManualBuild(query, {
          tenantId: dep.tenantId,
          serviceId: d.id,
          branch: d.branch
        });
        logger.info("dependent build queued", {
          triggeredBy: dep.name,
          dependentServiceId: d.id,
          dependentName: d.name,
          buildId: enq.id,
          pinnedSha: null
        });
        continue;
      }
      const sameRepoDeps = sameRepoDependencies(d, graph);
      const ready = await listServicesWithSuccessfulBuildAtSha(
        query,
        sameRepoDeps.map((s) => s.id),
        gitSha
      );
      const waiting = sameRepoDeps.filter((s) => !ready.includes(s.id)).map((s) => s.name);
      if (waiting.length > 0) {
        logger.info("dependent build waiting for other same-repo deps", {
          triggeredBy: dep.name,
          dependentServiceId: d.id,
          dependentName: d.name,
          sha: gitSha.slice(0, 12),
          waiting
        });
        continue;
      }
      const enq = await enqueueBuildAtShaIfMissing(tx, {
        tenantId: d.tenantId,
        serviceId: d.id,
        gitSha,
        branch: d.branch,
        triggeredBy: "poll"
      });
      logger.info(enq ? "dependent build queued" : "dependent build already exists at sha", {
        triggeredBy: dep.name,
        dependentServiceId: d.id,
        dependentName: d.name,
        pinnedSha: gitSha.slice(0, 12),
        buildId: enq?.id ?? null
      });
    } catch (err) {
      logger.error("dependent enqueue failed", {
        depName: dep.name,
        dependentServiceId: d.id,
        sha: gitSha.slice(0, 12),
        err: (err as Error).message
      });
      failures.push(`${d.name}: ${(err as Error).message}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`dependent enqueue failed for ${failures.join("; ")}`);
  }
}

// ─── Manual-build redeploy dispatch ────────────────────────────────────────

/**
 * Send a redeploy_service agent command to every agent bound to this
 * service. We POST to the API's existing /api/v1/internal/agent-commands
 * endpoint rather than reach into the realtime manager directly — the
 * worker may run in its own process (SM_EMBED_WORKER=0) and the API is
 * the canonical dispatch surface.
 *
 * The agent-side handler is currently a stub (see apps/agent/internal/
 * executor/executor.go:case "redeploy_service"); it acks the command
 * but doesn't yet pull/recreate. The dispatch round-trip is wired now
 * so the panel surfaces "redeploy dispatched" and so the per-runtime
 * handlers (docker pull+recreate; kubectl rollout restart) have a
 * stable command shape to land against.
 */
async function dispatchRedeployToBoundAgents(
  query: QueryFn,
  buildId: string,
  serviceId: string,
  serviceName: string,
  imageRef: string,
  pipeline: PipelineDefinition,
  logger: Logger
): Promise<void> {
  const apiUrl = process.env.INTERNAL_API_URL?.trim() ?? `http://127.0.0.1:${process.env.PORT ?? "8092"}`;
  const internalToken = (process.env.INTERNAL_API_TOKEN?.trim() || "dev-token");

  // Join agent_services with agents so we know each bound agent's
  // environment up-front. The operator/agent uses it to pick the
  // right per-env block from the pipeline.
  const { rows } = await query(
    `SELECT a.id AS agent_id, a.environment
       FROM agent_services s
       JOIN agents a ON a.id = s.agent_id
      WHERE s.service_id = $1`,
    [serviceId]
  );
  if (rows.length === 0) {
    await appendBuildLog(query, buildId, "no agents bound to this service — skipping redeploy dispatch\n");
    return;
  }

  await appendBuildLog(
    query,
    buildId,
    banner(`redeploy_service → ${rows.length} bound agent(s)`)
  );

  // Healthcheck + securityContext are per-service, not per-env —
  // fetch once outside the per-agent loop so a many-agent fanout
  // doesn't repeat the query.
  const healthcheck = await getServiceHealthcheck(query, serviceId);
  const securityContext = await getServiceSecurityContext(query, serviceId);

  for (const row of rows) {
    const agentId = String(row.agent_id);
    const agentEnv = String(row.environment ?? "development");
    const resolved = resolveEnvironment(pipeline, agentEnv);
    const commandId = crypto.randomUUID();
    const job = {
      agentId,
      commandId,
      payload: {
        type: "redeploy_service",
        commandId,
        serviceId,
        serviceName,
        imageRef,
        buildId,
        // Per-agent resolved deployment metadata. Agents/operators in
        // different environments get different instances/domains/
        // loadBalancer values for the same image.
        environment: agentEnv,
        instances: resolved.instances,
        domains: resolved.domains,
        loadBalancer: resolved.loadBalancer,
        namespace: resolved.namespace,
        env: resolved.env,
        volumes: resolved.volumes,
        secretEnv: resolved.secretEnv,
        ports: resolved.ports,
        healthcheck,
        securityContext
      }
    };
    try {
      const res = await fetch(`${apiUrl}/api/v1/internal/agent-commands`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${internalToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(job)
      });
      const bodyText = await res.text();
      if (!res.ok) {
        await appendBuildLog(
          query,
          buildId,
          `  ${agentId.slice(0, 32)} [env=${agentEnv}]: dispatch ${res.status} — ${bodyText.slice(0, 200)}\n`
        );
        logger.warn("redeploy dispatch non-2xx", { buildId, agentId, status: res.status });
        continue;
      }
      // /agent-commands responds with { delivered, queued }.
      let parsed: { delivered?: boolean; queued?: boolean } = {};
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        /* ignore */
      }
      const where = parsed.delivered ? "delivered (online)" : parsed.queued ? "queued (offline)" : "accepted";
      await appendBuildLog(
        query,
        buildId,
        `  ${agentId.slice(0, 32)} [env=${agentEnv} replicas=${resolved.instances}]: ${where}\n`
      );
    } catch (err) {
      await appendBuildLog(
        query,
        buildId,
        `  ${agentId.slice(0, 32)}: dispatch failed — ${(err as Error).message}\n`
      );
      logger.warn("redeploy dispatch error", { buildId, agentId, err: (err as Error).message });
    }
  }
}

// Build-failure incidents — mirror what we do for runtime ERROR/FATAL
// log frames, but the source is the build pipeline itself: every time a
// build transitions to status=failed, raise (or bump) an incident
// scoped to (tenant, service, failureReason-shape) with the build's
// own log attached. Closes the gap where a service was "broken" but
// the incident view stayed empty because no Pod was up yet to emit
// runtime errors.
const BUILD_INCIDENT_LOG_TAIL_BYTES = 16 * 1024;

// Cheap normalizer for failure reasons — strips timestamps, hex/sha
// tokens, multi-digit numbers, and whitespace runs so two failures with
// the same shape (e.g. different commit SHAs) fingerprint to the same
// group. Intentionally smaller than the full normalizeErrorMessage in
// the API package — keeping the worker independent of @sm/api avoids
// a dependency cycle (api ↔ worker run in the same kaiad container).
function normalizeBuildFailureReason(reason: string): string {
  let s = reason || "";
  s = s.replace(
    /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g,
    "<TS>"
  );
  s = s.replace(/\b[0-9a-f]{8,}\b/gi, "<HEX>");
  s = s.replace(/\b\d{3,}\b/g, "<N>");
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

function buildFailureFingerprint(serviceId: string, failureReason: string): string {
  return crypto
    .createHash("sha1")
    .update(`${serviceId}|build:failure|${normalizeBuildFailureReason(failureReason)}`)
    .digest("hex")
    .slice(0, 16);
}

function tailBuildLog(log: string | null | undefined): string | undefined {
  if (typeof log !== "string" || log.length === 0) return undefined;
  if (log.length <= BUILD_INCIDENT_LOG_TAIL_BYTES) return log;
  return (
    `[…truncated, showing last ${BUILD_INCIDENT_LOG_TAIL_BYTES} bytes of ${log.length}]\n` +
    log.slice(-BUILD_INCIDENT_LOG_TAIL_BYTES)
  );
}

// Raise (or bump) an incident for a build that just transitioned to
// status=failed. Best-effort — a DB hiccup here must not poison the
// rest of the build worker's loop. Re-reads the build row so the log
// attached to the incident reflects every appendBuildLog from the
// run, not the snapshot we took at claim time.
async function raiseBuildIncident(
  query: QueryFn,
  build: { id: string; tenantId: string; serviceId: string },
  failureReason: string,
  logger?: { warn(msg: string, fields?: Record<string, unknown>): void }
): Promise<void> {
  try {
    const { rows } = await query(`SELECT log FROM service_builds WHERE id = $1`, [build.id]);
    const log = rows.length > 0 ? (rows[0] as { log?: unknown }).log : null;
    const fullLog = tailBuildLog(typeof log === "string" ? log : null);
    await upsertIncident(query, build.tenantId, {
      serviceId: build.serviceId,
      fingerprint: buildFailureFingerprint(build.serviceId, failureReason),
      message: `Build failed: ${failureReason}`.slice(0, 500),
      fullLog
    });
  } catch (err) {
    logger?.warn?.("raiseBuildIncident failed", {
      buildId: build.id,
      err: (err as Error).message
    });
  }
}

// Combined helper: mark the build failed in the DB AND raise an
// incident. All sites that previously called
//   finishBuild(query, build.id, { status: "failed", failureReason })
// should call this so failures consistently surface on the panel.
async function failBuild(
  query: QueryFn,
  build: ServiceBuildRow,
  failureReason: string,
  logger?: { warn(msg: string, fields?: Record<string, unknown>): void }
): Promise<void> {
  await finishBuild(query, build.id, { status: "failed", failureReason });
  await raiseBuildIncident(query, build, failureReason, logger);
}

async function safelyFailBuild(query: QueryFn, buildId: string, reason: string): Promise<void> {
  try {
    await appendBuildLog(query, buildId, `\n${reason}\n`);
    await finishBuild(query, buildId, { status: "failed", failureReason: reason });
    // Look up the build row so we can attach its tail log to the
    // incident; without (tenant, service) we can't upsert.
    const { rows } = await query(
      `SELECT id, tenant_id, service_id FROM service_builds WHERE id = $1`,
      [buildId]
    );
    if (rows.length > 0) {
      const r = rows[0] as { id: unknown; tenant_id: unknown; service_id: unknown };
      await raiseBuildIncident(
        query,
        { id: String(r.id), tenantId: String(r.tenant_id), serviceId: String(r.service_id) },
        reason
      );
    }
  } catch {
    /* best effort */
  }
}

function banner(text: string): string {
  const bar = "─".repeat(Math.max(2, 70 - text.length));
  return `\n── ${text} ${bar}\n`;
}

