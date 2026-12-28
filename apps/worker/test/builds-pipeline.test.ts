import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";

const SHA = "a".repeat(40);
const RUNTIME_YAML = `
version: 1
runtime:
  image: nginx:alpine
  command: ["nginx", "-g", "daemon off;"]
ports:
  - port: 80
    name: http
`;
const DOCKERFILE_YAML = `
version: 1
dockerfile:
  path: Dockerfile
ports:
  - port: 9000
`;

// Mutable, hoisted so the vi.mock factories (hoisted above imports) can
// read it; tests flip these to drive branches.
const state = vi.hoisted(() => {
  // Read by builds.ts at import time; without it the build-step stage
  // fails fast and `docker run` is never spawned.
  process.env.KAIAD_BUILDS_HOST_DIR = "/host/builds";
  return {
    yaml: "" as string,
    yamlThrows: false,
    dockerCfg: "" as string, // contents of ~/.docker/config.json
    failCmd: "" as string, // a command substring that should exit non-zero
    spawns: [] as Array<{ cmd: string; args: string[]; env?: Record<string, string | undefined> }>
  };
});

vi.mock("node:child_process", () => ({
  spawn: (cmd: string, args: string[] = [], opts: { env?: Record<string, string | undefined> } = {}) => {
    state.spawns.push({ cmd, args, env: opts.env });
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      if (cmd === "git" && args.includes("ls-remote")) {
        child.stdout.emit("data", Buffer.from(`${SHA}\trefs/heads/main\n`));
      }
      const line = `${cmd} ${args.join(" ")}`;
      const bad = state.failCmd && line.includes(state.failCmd);
      if (bad) child.stderr.emit("data", Buffer.from("boom\n"));
      child.emit("close", bad ? 1 : 0);
    });
    return child;
  }
}));

vi.mock("node:fs", () => {
  const promises = {
    mkdir: vi.fn().mockResolvedValue(undefined),
    rm: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn().mockResolvedValue(undefined),
    copyFile: vi.fn().mockResolvedValue(undefined),
    readdir: vi.fn().mockResolvedValue([]),
    stat: vi.fn().mockResolvedValue({ isDirectory: () => true, isFile: () => true, size: 1 }),
    readFile: vi.fn(async (p: string) => {
      if (String(p).endsWith("/.docker/config.json")) return state.dockerCfg;
      if (String(p).includes("kaiad")) {
        if (state.yamlThrows) {
          const e: any = new Error("ENOENT");
          e.code = "ENOENT";
          throw e;
        }
        return state.yaml;
      }
      return "";
    })
  };
  const m = { existsSync: () => true, promises };
  return { ...m, default: m };
});
import { runPollOnce, runDrainOnce as runDrainOnceRaw, startBuildLoops } from "../src/builds.js";
import type { QueryFn, TransactionRunner } from "@sm/db";

// The claim now runs inside a transaction; bind a pass-through runner to
// the same mocked query so every existing call site keeps its shape.
const txFor = (q: QueryFn): TransactionRunner => (fn) => fn(q);
const runDrainOnce = (q: QueryFn, l: Parameters<typeof runDrainOnceRaw>[1]) => runDrainOnceRaw(q, l, txFor(q));
import type { QueryFn } from "@sm/db";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function makeQuery(opts: { noBuild?: boolean } = {}): QueryFn {
  const svcRow = {
    id: "svc-1", tenant_id: "t-1", name: "svc-1",
    git_repo_url: "https://example.com/r.git", branch: "main",
    ssh_key_id: null, pipeline_name: null, kind: "deployable", depends_on: []
  };
  return vi.fn(async (sql: string) => {
    const s = String(sql);
    if (/FROM monitored_services/i.test(s) && /SELECT/i.test(s)) return { rows: [svcRow] };
    if (/FROM ssh_keys/i.test(s)) return { rows: [] };
    if (/SELECT git_sha FROM service_builds/i.test(s)) return { rows: [] };
    if (/INSERT INTO service_builds/i.test(s)) {
      return { rows: [{ id: "bld-1", tenant_id: "t-1", service_id: "svc-1", git_sha: SHA, branch: "main", status: "queued" }] };
    }
    if (/UPDATE service_builds SET status = 'running'|FOR UPDATE SKIP LOCKED/i.test(s)) {
      return { rows: opts.noBuild ? [] : [{ id: "bld-1", tenant_id: "t-1", service_id: "svc-1", git_sha: SHA, branch: "main", status: "running", log: "", created_at: new Date().toISOString() }] };
    }
    return { rows: [] };
  }) as unknown as QueryFn;
}

describe("builds pipeline (mocked spawn/fs/db)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.yaml = RUNTIME_YAML;
    state.yamlThrows = false;
    state.failCmd = "";
    state.spawns = [];
    state.dockerCfg = "";
  });

  it("runPollOnce lists services, resolves SHA, enqueues", async () => {
    const query = makeQuery();
    await expect(runPollOnce(query, logger)).resolves.toBeUndefined();
    expect((query as any).mock.calls.length).toBeGreaterThan(1);
  });

  it("runPollOnce no-ops on empty service list", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] }) as unknown as QueryFn;
    await expect(runPollOnce(query, logger)).resolves.toBeUndefined();
  });

  it("runDrainOnce runs a runtime (crane) build to completion", async () => {
    await expect(runDrainOnce(makeQuery(), logger)).resolves.toBeUndefined();
  });

  it("runDrainOnce runs a Dockerfile-mode build", async () => {
    state.yaml = DOCKERFILE_YAML;
    await expect(runDrainOnce(makeQuery(), logger)).resolves.toBeUndefined();
  });

  it("runDrainOnce fails the build on unparseable kaiad.yaml", async () => {
    state.yaml = "this: : : not yaml ::::";
    await expect(runDrainOnce(makeQuery(), logger)).resolves.toBeUndefined();
  });

  it("runDrainOnce marks no_pipeline when kaiad.yaml is absent", async () => {
    state.yamlThrows = true;
    await expect(runDrainOnce(makeQuery(), logger)).resolves.toBeUndefined();
  });

  it("runDrainOnce handles a git clone failure", async () => {
    state.failCmd = "git";
    await expect(runDrainOnce(makeQuery(), logger)).resolves.toBeUndefined();
  });

  it("runDrainOnce is a no-op with no claimable build", async () => {
    await runDrainOnce(makeQuery({ noBuild: true }), logger);
  });

  it("startBuildLoops returns null when disabled / no DATABASE_URL", async () => {
    expect(await startBuildLoops({ KAIAD_BUILDS_DISABLED: "1" }, logger)).toBeNull();
    expect(await startBuildLoops({}, logger)).toBeNull();
  });

  it("runDrainOnce handles a crane-assembly failure (runtime mode)", async () => {
    state.failCmd = "crane";
    await expect(runDrainOnce(makeQuery(), logger)).resolves.toBeUndefined();
  });

  it("runDrainOnce handles a docker build failure (Dockerfile mode)", async () => {
    state.yaml = DOCKERFILE_YAML;
    state.failCmd = "docker";
    await expect(runDrainOnce(makeQuery(), logger)).resolves.toBeUndefined();
  });

  it("runtime build with registry-auth env resolves the auth config", async () => {
    process.env.REGISTRY_AUTH_KEY_PATH = "/tmp/k.pem";
    process.env.REGISTRY_AUTH_CERT_PATH = "/tmp/c.pem";
    process.env.KAIAD_REGISTRY_HOST = "panel.kaiad.dev";
    process.env.KAIAD_REGISTRY_INTERNAL = "127.0.0.1:8091";
    try {
      await expect(runDrainOnce(makeQuery(), logger)).resolves.toBeUndefined();
    } finally {
      delete process.env.REGISTRY_AUTH_KEY_PATH;
      delete process.env.REGISTRY_AUTH_CERT_PATH;
      delete process.env.KAIAD_REGISTRY_HOST;
      delete process.env.KAIAD_REGISTRY_INTERNAL;
    }
  });

  it("full deployable build: build-steps + artifacts + dependents + redeploy dispatch", async () => {
    state.yaml = `
version: 1
build:
  image: alpine
  steps:
    - echo hi > /artifacts/out.txt
artifacts:
  - out.txt
runtime:
  image: nginx:alpine
  command: ["nginx"]
ports:
  - port: 80
`;
    const query = vi.fn(async (sql: string) => {
      const s = String(sql);
      if (/FROM monitored_services/i.test(s) && /depends_on @>/i.test(s)) {
        return { rows: [{ id: "dep-1", name: "dep-svc", branch: "main" }] };
      }
      if (/FROM monitored_services/i.test(s) && /SELECT/i.test(s)) {
        return { rows: [{ id: "svc-1", tenant_id: "t-1", name: "svc-1", git_repo_url: "https://e/r.git", branch: "main", ssh_key_id: null, pipeline_name: null, kind: "deployable", depends_on: [] }] };
      }
      if (/FROM agent_services/i.test(s) || /JOIN agents a/i.test(s)) {
        return { rows: [{ agent_id: "ag-1", environment: "production" }] };
      }
      if (/FROM ssh_keys/i.test(s)) return { rows: [] };
      if (/UPDATE service_builds SET status = 'running'|FOR UPDATE SKIP LOCKED/i.test(s)) {
        return { rows: [{ id: "bld-1", tenant_id: "t-1", service_id: "svc-1", git_sha: SHA, branch: "main", status: "running", log: "", created_at: new Date().toISOString() }] };
      }
      if (/INSERT INTO service_builds/i.test(s)) {
        return { rows: [{ id: "dep-bld", tenant_id: "t-1", service_id: "dep-1", git_sha: "", branch: "main", status: "queued" }] };
      }
      return { rows: [] };
    }) as unknown as QueryFn;
    await expect(runDrainOnce(query, logger)).resolves.toBeUndefined();
    // The build step always re-pulls build.image so a moving tag can't
    // run from a stale host-cached copy.
    const run = state.spawns.find((c) => c.cmd === "docker" && c.args[0] === "run");
    expect(run, "docker run was spawned").toBeDefined();
    expect(run!.args.slice(0, 4)).toEqual(["run", "--rm", "--pull", "always"]);
    expect(run!.args).toContain("alpine");
  });

  it("runtime build resolves declared dependencies", async () => {
    state.yaml = `
version: 1
dependsOn:
  - other-svc
runtime:
  image: reg/{other_svc_version}
  command: ["run"]
ports:
  - port: 80
`;
    const dsha = "b".repeat(40);
    const query = vi.fn(async (sql: string) => {
      const s = String(sql);
      if (/FROM monitored_services/i.test(s) && /SELECT/i.test(s)) {
        return { rows: [{ id: "svc-1", tenant_id: "t-1", name: "svc-1", git_repo_url: "https://e/r.git", branch: "main", ssh_key_id: null, pipeline_name: null, kind: "deployable", depends_on: ["other-svc"] }] };
      }
      if (/FROM ssh_keys/i.test(s)) return { rows: [] };
      if (/UPDATE service_builds SET status = 'running'|FOR UPDATE SKIP LOCKED/i.test(s)) {
        return { rows: [{ id: "bld-1", tenant_id: "t-1", service_id: "svc-1", git_sha: SHA, branch: "main", status: "running", log: "", created_at: new Date().toISOString() }] };
      }
      // getLatestSuccessfulBuildByServiceName → dependency resolved
      if (/JOIN monitored_services s ON s\.id = b\.service_id/i.test(s)) {
        return { rows: [{ id: "dep-bld", service_id: "other-svc-id", git_sha: dsha, image_ref: `reg/other:${dsha}` }] };
      }
      return { rows: [] };
    }) as unknown as QueryFn;
    await expect(runDrainOnce(query, logger)).resolves.toBeUndefined();
  });

  it("Dockerfile mode passes a per-build DOCKER_CONFIG with dependsOn pull scope to docker build", async () => {
    state.yaml = `
version: 1
dependsOn:
  - base-app
dockerfile:
  path: Dockerfile
  args:
    APP_IMAGE: "{base_app_image_ref}"
ports:
  - port: 9000
`;
    const dsha = "c".repeat(40);
    const query = vi.fn(async (sql: string) => {
      const s = String(sql);
      if (/FROM monitored_services/i.test(s) && /SELECT/i.test(s)) {
        return { rows: [{ id: "svc-1", tenant_id: "t-1", name: "svc-1", git_repo_url: "https://e/r.git", branch: "main", ssh_key_id: null, pipeline_name: null, kind: "deployable", depends_on: ["base-app"] }] };
      }
      if (/FROM ssh_keys/i.test(s)) return { rows: [] };
      if (/UPDATE service_builds SET status = 'running'|FOR UPDATE SKIP LOCKED/i.test(s)) {
        return { rows: [{ id: "bld-1", tenant_id: "t-1", service_id: "svc-1", git_sha: SHA, branch: "main", status: "running", log: "", created_at: new Date().toISOString() }] };
      }
      if (/JOIN monitored_services s ON s\.id = b\.service_id/i.test(s)) {
        return { rows: [{ id: "dep-bld", service_id: "base-app-id", git_sha: dsha, image_ref: `panel.dev.kaiad.dev/base-app:${dsha}` }] };
      }
      return { rows: [] };
    }) as unknown as QueryFn;
    await runDrainOnce(query, logger);

    const build = state.spawns.find((c) => c.cmd === "docker" && c.args[0] === "build");
    expect(build, "docker build was spawned").toBeDefined();
    expect(build!.args.slice(0, 2)).toEqual(["build", "--pull"]);
    expect(build!.args).toContain(`APP_IMAGE=panel.dev.kaiad.dev/base-app:${dsha}`);
    expect(build!.env?.DOCKER_CONFIG).toMatch(/docker-build-config$/);
    const push = state.spawns.find((c) => c.cmd === "crane" && c.args.includes("push"));
    expect(push!.env?.DOCKER_CONFIG).toMatch(/docker-config$/);

    const logged = (query as any).mock.calls.map((c: unknown[]) => JSON.stringify(c)).join("\n");
    expect(logged).toContain("registry pull scope: svc-1, base-app");
  });

  it("per-build docker config inherits upstream auths and overrides the kaiad entry", async () => {
    state.yaml = DOCKERFILE_YAML;
    state.dockerCfg = JSON.stringify({
      auths: { "ghcr.io": { auth: "Z2g=" }, "panel.dev.kaiad.dev": { auth: "bWFudWFs" } }
    });
    const fsMod = await import("node:fs");
    await runDrainOnce(makeQuery(), logger);
    const writes = (fsMod.promises.writeFile as any).mock.calls.filter((c: unknown[]) =>
      String(c[0]).endsWith("docker-build-config/config.json")
    );
    expect(writes).toHaveLength(1);
    const cfg = JSON.parse(writes[0][1]);
    expect(cfg.auths["ghcr.io"]).toEqual({ auth: "Z2g=" });
    expect(cfg.auths["panel.dev.kaiad.dev"]).not.toEqual({ auth: "bWFudWFs" });
  });

  it("fails the build when ~/.docker/config.json is not valid JSON", async () => {
    state.yaml = DOCKERFILE_YAML;
    state.dockerCfg = "{not json";
    await runDrainOnce(makeQuery(), logger);
    expect(logger.error).toHaveBeenCalledWith(
      "build crashed",
      expect.objectContaining({ err: expect.stringContaining("config.json") })
    );
    expect(state.spawns.find((c) => c.cmd === "docker" && c.args[0] === "build")).toBeUndefined();
  });
});
