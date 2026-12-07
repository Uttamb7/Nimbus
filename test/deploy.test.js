import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  deploy, recover, stageServicesHealthy, verifyCandidate, writeJournal,
} from "../scripts/deploy.js";

const digest = (character) => `ghcr.io/uttamb7/nimbus@sha256:${character.repeat(64)}`;
const report = () => ({
  decision: "PASS",
  reasons: [],
  cleanupErrors: [],
  images: { stable: { digest: digest("a") }, candidate: { digest: digest("b") } },
});

function workspace(t) {
  const directory = mkdtempSync(join(tmpdir(), "nimbus-deploy-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, journal: join(directory, "deployment.json") };
}

const lockFor = (composeFile) => `${resolve(composeFile)}.deploy.lock`;

test("deployment journals replace atomically and preserve the previous record on failure", (t) => {
  const { directory, journal } = workspace(t);
  const previous = '{"status":"PREPARING"}\n';
  writeFileSync(journal, previous);

  assert.throws(() => writeJournal(journal, { status: "DEPLOYING" }, {
    replace: () => { throw new Error("replace failed"); },
  }), /replace failed/);
  assert.equal(readFileSync(journal, "utf8"), previous);
  assert.deepEqual(readdirSync(directory), ["deployment.json"]);

  writeJournal(journal, { status: "DEPLOYING" });
  assert.equal(JSON.parse(readFileSync(journal, "utf8")).status, "DEPLOYING");
  assert.deepEqual(readdirSync(directory), ["deployment.json"]);
});

test("local deployment applies and verifies the candidate before succeeding", async (t) => {
  const { directory, journal } = workspace(t);
  const composeFile = join(directory, "base.yaml");
  const calls = [];
  const healthChecks = [];
  let verifications = 0;
  const result = await deploy(report(), {
    journalPath: journal,
    composeFile,
    id: "deployment",
    now: () => "2026-11-27T12:00:00.000Z",
    runCompose: (compose, override) => {
      calls.push({ compose, override, contents: readFileSync(override, "utf8") });
      return { status: 0 };
    },
    runVerification: async () => {
      verifications += 1;
      return { passed: true, samples: 50, successes: 50, successRate: 1, p95LatencyMs: 100 };
    },
    runHealth: (compose, override, services) => {
      healthChecks.push({ compose, override, services });
      return true;
    },
  });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.journal.transitions.map(({ status }) => status), [
    "PREPARING", "DEPLOYING", "VERIFYING", "DEPLOYING", "VERIFYING",
    "DEPLOYING", "VERIFYING", "SUCCEEDED",
  ]);
  assert.equal(verifications, 3);
  assert.deepEqual(result.journal.verification, {
    samples: 50, successes: 50, successRate: 1, p95LatencyMs: 100,
  });
  assert.deepEqual(result.journal.stages.map(({ name, services }) => ({ name, services })), [
    {
      name: "background-consumers",
      services: ["payment-worker", "notification-router", "analytics-ingestor"],
    },
    {
      name: "request-services",
      services: ["identity-api", "inventory-api", "order-orchestrator"],
    },
    { name: "edge-control", services: ["gateway", "control-plane"] },
  ]);
  assert(result.journal.stages.every(({ runtimeHealthy }) => runtimeHealthy === true));
  assert.equal(calls.length, 3);
  assert.deepEqual(healthChecks.map(({ services }) => services), [
    ["payment-worker", "notification-router", "analytics-ingestor"],
    ["identity-api", "inventory-api", "order-orchestrator"],
    ["gateway", "control-plane"],
  ]);
  assert(healthChecks.every(({ compose }) => compose === composeFile));
  assert(healthChecks.every(({ override }) => override === healthChecks[0].override));
  assert.equal(calls[0].compose, composeFile);
  assert.match(calls[0].contents, new RegExp(digest("b")));
  assert.equal(existsSync(calls[0].override), false);
  assert.equal(existsSync(lockFor(composeFile)), false);
  assert.equal(JSON.parse(readFileSync(journal, "utf8")).status, "SUCCEEDED");
});

test("failed candidate deployment restores the verified stable image", async (t) => {
  const { directory, journal } = workspace(t);
  const composeFile = join(directory, "compose.yaml");
  const images = [];
  const result = await deploy(report(), {
    journalPath: journal,
    composeFile,
    runCompose: (compose, override) => {
      images.push(readFileSync(override, "utf8"));
      return { status: images.length === 1 ? 1 : 0 };
    },
    runHealth: () => true,
  });

  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.journal.transitions.map(({ status }) => status), [
    "PREPARING", "DEPLOYING", "ROLLING_BACK", "ROLLED_BACK",
  ]);
  assert.match(images[0], new RegExp(digest("b")));
  assert.match(images[1], new RegExp(digest("a")));
  assert.equal(result.journal.rollbackRuntimeHealthy, true);
  assert.equal(existsSync(lockFor(composeFile)), false);
  assert.equal(JSON.parse(readFileSync(journal, "utf8")).status, "ROLLED_BACK");
});

test("failed mid-rollout verification restores every service to stable", async (t) => {
  const { journal } = workspace(t);
  const calls = [];
  let verifications = 0;
  const result = await deploy(report(), {
    journalPath: journal,
    runCompose: (compose, override, services) => {
      calls.push({ contents: readFileSync(override, "utf8"), services });
      return { status: 0 };
    },
    runVerification: async () => {
      verifications += 1;
      return verifications === 1
        ? { passed: true, samples: 50, successes: 50, successRate: 1, p95LatencyMs: 100 }
        : { passed: false, samples: 1, successes: 0, successRate: 0, p95LatencyMs: 100 };
    },
    runHealth: () => true,
  });

  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.journal.transitions.map(({ status }) => status), [
    "PREPARING", "DEPLOYING", "VERIFYING", "DEPLOYING", "VERIFYING",
    "ROLLING_BACK", "ROLLED_BACK",
  ]);
  assert.deepEqual(calls.slice(0, 2).map(({ services }) => services), [
    ["payment-worker", "notification-router", "analytics-ingestor"],
    ["identity-api", "inventory-api", "order-orchestrator"],
  ]);
  assert.deepEqual(calls[2].services, []);
  assert.match(calls[2].contents, new RegExp(digest("a")));
  assert.equal(result.journal.failedStage, "request-services");
  assert.equal(result.journal.stages.length, 2);
  assert.match(result.journal.transitions.at(-1).reason, /request-services/);
});

test("candidate verification gates success on sample count, success rate, and p95", async () => {
  const calls = [];
  const passing = await verifyCandidate("http://gateway", async (...args) => {
    calls.push(args);
    return { ok: true, latencyMs: calls.length };
  });
  assert.deepEqual(passing, {
    passed: true, samples: 50, successes: 50, successRate: 1, p95LatencyMs: 48,
  });
  assert.equal(calls.length, 50);
  assert.deepEqual(calls[0], ["http://gateway", true]);

  const failed = await verifyCandidate("http://gateway", async () => ({
    ok: false, latencyMs: 10,
  }));
  assert.deepEqual(failed, {
    passed: false, samples: 1, successes: 0, successRate: 0, p95LatencyMs: 10,
  });

  const slow = await verifyCandidate("http://gateway", async () => ({
    ok: true, latencyMs: 501,
  }));
  assert.equal(slow.samples, 50);
  assert.equal(slow.successRate, 1);
  assert.equal(slow.p95LatencyMs, 501);
  assert.equal(slow.passed, false);
});

test("staged runtime health requires one healthy running state per service", () => {
  const services = ["payment-worker", "notification-router"];
  const healthy = services.map((Service) => ({ Service, State: "running", Health: "healthy" }));
  assert.equal(stageServicesHealthy(JSON.stringify(healthy), services), true);
  assert.equal(stageServicesHealthy(healthy.map(JSON.stringify).join("\n"), services), true);
  assert.equal(stageServicesHealthy(JSON.stringify(healthy.slice(1)), services), false);
  assert.equal(stageServicesHealthy(JSON.stringify([
    healthy[0], { ...healthy[1], Health: "unhealthy" },
  ]), services), false);
  assert.equal(stageServicesHealthy("not json", services), false);
});

test("failed staged runtime health restores every service to stable", async (t) => {
  const { journal } = workspace(t);
  const calls = [];
  const result = await deploy(report(), {
    journalPath: journal,
    runCompose: (compose, override, services) => {
      calls.push({ contents: readFileSync(override, "utf8"), services });
      return { status: 0 };
    },
    runVerification: async () => ({
      passed: true, samples: 50, successes: 50, successRate: 1, p95LatencyMs: 100,
    }),
    runHealth: () => {
      if (calls.length === 1) throw new Error("inspection failed");
      return true;
    },
  });

  assert.equal(result.exitCode, 1);
  assert.deepEqual(calls.map(({ services }) => services), [
    ["payment-worker", "notification-router", "analytics-ingestor"], [],
  ]);
  assert.equal(result.journal.failedStage, "background-consumers");
  assert.equal(result.journal.stages[0].runtimeHealthy, false);
  assert.equal(result.journal.rollbackRuntimeHealthy, true);
  assert.match(result.journal.transitions.at(-1).reason, /runtime health.*background-consumers/);
  assert.match(calls[1].contents, new RegExp(digest("a")));
});

test("unhealthy restored runtime is retained as a terminal deployment failure", async (t) => {
  const { journal } = workspace(t);
  const result = await deploy(report(), {
    journalPath: journal,
    runCompose: () => ({ status: 0 }),
    runVerification: async () => { throw new Error("verification failed"); },
    runHealth: () => false,
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.journal.status, "FAILED");
  assert.equal(result.journal.rollbackRuntimeHealthy, false);
  assert.match(result.journal.transitions.at(-1).reason, /rollback runtime health failed/);
});

test("failed rollback is retained as a terminal deployment failure", async (t) => {
  const { directory, journal } = workspace(t);
  const composeFile = join(directory, "compose.yaml");
  let calls = 0;
  const result = await deploy(report(), {
    journalPath: journal,
    composeFile,
    runCompose: () => { calls += 1; return { status: calls === 1 ? 0 : 1 }; },
    runVerification: async () => { throw new Error("verification failed"); },
  });

  assert.equal(result.exitCode, 1);
  assert.equal(calls, 2);
  assert.equal(result.journal.status, "FAILED");
  assert.match(result.journal.transitions.at(-1).reason, /rollback/);
  assert.equal(existsSync(lockFor(composeFile)), false);
});

test("local deployments serialize by resolved Compose file", async (t) => {
  const { directory, journal } = workspace(t);
  const composeFile = join(directory, "compose.yaml");
  writeFileSync(lockFor(composeFile), "existing\n");
  let calls = 0;

  await assert.rejects(
    deploy(report(), {
      journalPath: journal,
      composeFile,
      runCompose: () => { calls += 1; return { status: 0 }; },
    }),
    /deployment already in progress/,
  );
  assert.equal(calls, 0);
  assert.equal(existsSync(journal), false);
  assert.equal(readFileSync(lockFor(composeFile), "utf8"), "existing\n");

  const otherCompose = join(directory, "other.yaml");
  const result = await deploy(report(), {
    journalPath: journal,
    composeFile: otherCompose,
    runCompose: () => ({ status: 0 }),
    runVerification: async () => ({
      passed: true, samples: 50, successes: 50, successRate: 1, p95LatencyMs: 1,
    }),
    runHealth: () => true,
  });
  assert.equal(result.exitCode, 0);
});

test("invalid reports fail before Compose or journal writes", async (t) => {
  const { journal } = workspace(t);
  let calls = 0;
  for (const invalid of [
    { ...report(), decision: "FAIL" },
    { ...report(), images: { ...report().images, stable: { digest: "invalid" } } },
    { ...report(), images: { ...report().images, candidate: { digest: `ghcr.io/uttamb7/nimbus:${"c".repeat(40)}` } } },
  ]) {
    await assert.rejects(deploy(invalid, {
      journalPath: journal,
      runCompose: () => { calls += 1; return { status: 0 }; },
    }));
  }
  assert.equal(calls, 0);
  assert.equal(existsSync(journal), false);
});

function interrupted(id = "deployment") {
  return {
    id,
    stableImage: digest("a"),
    candidateImage: digest("b"),
    status: "VERIFYING",
    transitions: [
      { status: "PREPARING", timestamp: "2026-12-01T12:00:00.000Z" },
      { status: "DEPLOYING", timestamp: "2026-12-01T12:00:01.000Z" },
      { status: "VERIFYING", timestamp: "2026-12-01T12:00:02.000Z" },
    ],
  };
}

test("recovery restores the interrupted deployment's stable image", (t) => {
  const { directory, journal } = workspace(t);
  const composeFile = join(directory, "compose.yaml");
  const deployment = interrupted();
  writeFileSync(journal, JSON.stringify(deployment));
  writeFileSync(lockFor(composeFile), `${deployment.id}\n`);
  let overridePath;

  const result = recover(deployment, {
    journalPath: journal,
    composeFile,
    now: () => "2026-12-01T12:01:00.000Z",
    runCompose: (compose, override) => {
      assert.equal(compose, composeFile);
      assert.match(readFileSync(override, "utf8"), new RegExp(digest("a")));
      overridePath = override;
      return { status: 0 };
    },
    runHealth: (compose, override, services) => {
      assert.equal(compose, composeFile);
      assert.equal(override, overridePath);
      assert.deepEqual(services, [
        "payment-worker", "notification-router", "analytics-ingestor",
        "identity-api", "inventory-api", "order-orchestrator",
        "gateway", "control-plane",
      ]);
      return true;
    },
  });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.journal.transitions.slice(-2).map(({ status }) => status), [
    "ROLLING_BACK", "ROLLED_BACK",
  ]);
  assert.equal(JSON.parse(readFileSync(journal, "utf8")).status, "ROLLED_BACK");
  assert.equal(result.journal.rollbackRuntimeHealthy, true);
  assert.equal(existsSync(overridePath), false);
  assert.equal(existsSync(lockFor(composeFile)), false);
});

test("failed interrupted recovery records terminal evidence and releases the lock", (t) => {
  const { directory, journal } = workspace(t);
  const composeFile = join(directory, "compose.yaml");
  const deployment = interrupted();
  writeFileSync(journal, JSON.stringify(deployment));
  writeFileSync(lockFor(composeFile), `${deployment.id}\n`);

  const result = recover(deployment, {
    journalPath: journal,
    composeFile,
    runCompose: () => { throw new Error("Docker unavailable"); },
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.journal.status, "FAILED");
  assert.equal(existsSync(lockFor(composeFile)), false);
});

test("interrupted recovery fails closed when restored runtime inspection fails", (t) => {
  const { directory, journal } = workspace(t);
  const composeFile = join(directory, "compose.yaml");
  const deployment = interrupted();
  writeFileSync(journal, JSON.stringify(deployment));
  writeFileSync(lockFor(composeFile), `${deployment.id}\n`);

  const result = recover(deployment, {
    journalPath: journal,
    composeFile,
    runCompose: () => ({ status: 0 }),
    runHealth: () => { throw new Error("inspection failed"); },
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.journal.status, "FAILED");
  assert.equal(result.journal.rollbackRuntimeHealthy, false);
  assert.match(result.journal.transitions.at(-1).reason, /runtime health failed/);
  assert.equal(existsSync(lockFor(composeFile)), false);
});

test("recovery rejects terminal, malformed, and mismatched controller state without mutation", (t) => {
  const { directory, journal } = workspace(t);
  const composeFile = join(directory, "compose.yaml");
  let calls = 0;
  for (const [deployment, lock] of [
    [{ ...interrupted(), status: "SUCCEEDED", transitions: [
      ...interrupted().transitions,
      { status: "SUCCEEDED", timestamp: "2026-12-01T12:00:03.000Z" },
    ] }, "deployment\n"],
    [{ ...interrupted(), stableImage: "ghcr.io/uttamb7/nimbus:latest" }, "deployment\n"],
    [interrupted(), "other-controller\n"],
  ]) {
    writeFileSync(journal, JSON.stringify(deployment));
    writeFileSync(lockFor(composeFile), lock);
    const beforeJournal = readFileSync(journal, "utf8");
    assert.throws(() => recover(deployment, {
      journalPath: journal,
      composeFile,
      runCompose: () => { calls += 1; return { status: 0 }; },
    }));
    assert.equal(readFileSync(journal, "utf8"), beforeJournal);
    assert.equal(readFileSync(lockFor(composeFile), "utf8"), lock);
  }
  assert.equal(calls, 0);
});
