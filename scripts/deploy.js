import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { probe, summarize, thresholds } from "./canary.js";
import { releaseOverrideFor, verifiedImages } from "./release.js";

const dockerCompose = (composeFile, overrideFile, services = []) => spawnSync(
  "docker",
  [
    "compose", "-f", composeFile, "-f", overrideFile, "up", "-d", "--no-build", "--wait",
    ...(services.length ? ["--no-deps", ...services] : []),
  ],
  { stdio: "inherit" },
);

const dockerHealth = (composeFile, overrideFile, services) => spawnSync(
  "docker",
  [
    "compose", "-f", composeFile, "-f", overrideFile,
    "ps", "--all", "--format", "json", ...services,
  ],
  { encoding: "utf8" },
);

const rolloutStages = [
  {
    name: "background-consumers",
    services: ["payment-worker", "notification-router", "analytics-ingestor"],
  },
  {
    name: "request-services",
    services: ["identity-api", "inventory-api", "order-orchestrator"],
  },
  { name: "edge-control", services: ["gateway", "control-plane"] },
];
const runtimeServices = rolloutStages.flatMap(({ services }) => services);

const deploymentStatuses = new Set([
  "PREPARING", "DEPLOYING", "VERIFYING", "ROLLING_BACK", "SUCCEEDED", "ROLLED_BACK", "FAILED",
]);
const terminalStatuses = new Set(["SUCCEEDED", "ROLLED_BACK", "FAILED"]);

export function stageServicesHealthy(output, services) {
  try {
    const text = output.trim();
    const states = JSON.parse(
      text.startsWith("[") ? text : `[${text.split("\n").filter(Boolean).join(",")}]`,
    );
    return Array.isArray(states) && services.every((service) => {
      const matches = states.filter((state) => state?.Service === service);
      return matches.length === 1
        && matches[0].State === "running"
        && matches[0].Health === "healthy";
    });
  } catch {
    return false;
  }
}

function inspectStageHealth(composeFile, overrideFile, services) {
  const result = dockerHealth(composeFile, overrideFile, services);
  return result.status === 0 && stageServicesHealthy(result.stdout, services);
}

export function writeJournal(path, journal, {
  write = writeFileSync,
  replace = renameSync,
} = {}) {
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    write(temporaryPath, `${JSON.stringify(journal, null, 2)}\n`, { flush: true });
    replace(temporaryPath, path);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

function validateInterruptedJournal(journal) {
  if (
    !journal
    || typeof journal.id !== "string"
    || !/^[A-Za-z0-9._-]{1,128}$/.test(journal.id)
    || terminalStatuses.has(journal.status)
    || !deploymentStatuses.has(journal.status)
    || !Array.isArray(journal.transitions)
    || !journal.transitions.length
    || journal.transitions.at(-1)?.status !== journal.status
    || journal.transitions.some((transition) => (
      !deploymentStatuses.has(transition?.status) || typeof transition.timestamp !== "string"
    ))
  ) throw new Error("Deployment journal is not a recoverable nonterminal deployment");
  releaseOverrideFor(journal.stableImage);
  releaseOverrideFor(journal.candidateImage);
}

export async function verifyCandidate(url = "http://127.0.0.1:8080", runProbe = probe) {
  const samples = [];
  const sampleCount = thresholds.minSamples;
  const requiredSuccesses = Math.ceil(sampleCount * thresholds.minSuccessRate);
  for (let attempt = 0; attempt < sampleCount; attempt++) {
    samples.push(await runProbe(url, true));
    const successes = samples.filter((sample) => sample.ok).length;
    if (successes + sampleCount - samples.length < requiredSuccesses) break;
  }
  const evidence = summarize(samples);
  return {
    ...evidence,
    passed: evidence.samples === sampleCount
      && evidence.successRate >= thresholds.minSuccessRate
      && evidence.p95LatencyMs <= thresholds.maxP95Ms,
  };
}

export async function deploy(report, {
  journalPath = "deployment.json",
  composeFile = "compose.yaml",
  runCompose = dockerCompose,
  runVerification = verifyCandidate,
  runHealth = inspectStageHealth,
  now = () => new Date().toISOString(),
  id = randomUUID(),
} = {}) {
  const images = verifiedImages(report);
  const lockPath = `${resolve(composeFile)}.deploy.lock`;
  const journal = {
    id,
    stableImage: images.stable,
    candidateImage: images.candidate,
    status: null,
    stages: [],
    transitions: [],
  };
  const record = (status, reason, stage) => {
    journal.status = status;
    journal.transitions.push({
      status, timestamp: now(), ...(stage ? { stage } : {}), ...(reason ? { reason } : {}),
    });
    writeJournal(journalPath, journal);
  };
  const apply = (overrideFile, services = []) => {
    try { return runCompose(composeFile, overrideFile, services)?.status === 0; }
    catch { return false; }
  };

  try {
    writeFileSync(lockPath, `${id}\n`, { flag: "wx", flush: true });
  } catch (error) {
    if (error.code === "EEXIST") {
      throw new Error(`deployment already in progress for ${resolve(composeFile)}`);
    }
    throw error;
  }
  let directory;
  try {
    directory = mkdtempSync(join(tmpdir(), "nimbus-deploy-"));
    const candidateOverride = join(directory, "candidate.override.yaml");
    const stableOverride = join(directory, "stable.override.yaml");
    writeFileSync(candidateOverride, releaseOverrideFor(images.candidate));
    writeFileSync(stableOverride, releaseOverrideFor(images.stable));
    record("PREPARING");
    let failedStage;
    let failureReason;
    for (const stage of rolloutStages) {
      record("DEPLOYING", undefined, stage.name);
      if (!apply(candidateOverride, stage.services)) {
        failedStage = stage.name;
        failureReason = `candidate apply failed during ${failedStage}`;
        break;
      }
      record("VERIFYING", undefined, stage.name);
      try {
        const { passed, ...evidence } = await runVerification();
        let runtimeHealthy = false;
        if (passed) {
          try {
            runtimeHealthy = runHealth(composeFile, candidateOverride, stage.services);
          } catch {}
        }
        journal.stages.push({ ...stage, verification: evidence, runtimeHealthy });
        journal.verification = evidence;
        if (passed && runtimeHealthy) continue;
        failureReason = passed
          ? `candidate runtime health failed during ${stage.name}`
          : `candidate traffic verification failed during ${stage.name}`;
      } catch {}
      failedStage = stage.name;
      failureReason ||= `candidate traffic verification failed during ${failedStage}`;
      break;
    }
    if (!failedStage) {
      record("SUCCEEDED");
      return { journal, exitCode: 0 };
    }
    journal.failedStage = failedStage;
    const reason = failureReason;
    record("ROLLING_BACK", reason, failedStage);
    const rollbackApplied = apply(stableOverride);
    let rollbackRuntimeHealthy = false;
    if (rollbackApplied) {
      try {
        rollbackRuntimeHealthy = runHealth(composeFile, stableOverride, runtimeServices);
      } catch {}
    }
    journal.rollbackRuntimeHealthy = rollbackRuntimeHealthy;
    if (rollbackRuntimeHealthy) {
      record("ROLLED_BACK", reason, failedStage);
    } else {
      record(
        "FAILED",
        rollbackApplied
          ? "candidate rollback runtime health failed"
          : "candidate rollback apply failed",
        failedStage,
      );
    }
    return { journal, exitCode: 1 };
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true });
    rmSync(lockPath, { force: true });
  }
}

export function recover(journal, {
  journalPath = "deployment.json",
  composeFile = "compose.yaml",
  runCompose = dockerCompose,
  runHealth = inspectStageHealth,
  now = () => new Date().toISOString(),
} = {}) {
  validateInterruptedJournal(journal);
  const lockPath = `${resolve(composeFile)}.deploy.lock`;
  if (readFileSync(lockPath, "utf8") !== `${journal.id}\n`) {
    throw new Error("Deployment lock does not belong to the interrupted journal");
  }
  const record = (status, reason) => {
    journal.status = status;
    journal.transitions.push({ status, timestamp: now(), reason });
    writeJournal(journalPath, journal);
  };
  let directory;
  try {
    directory = mkdtempSync(join(tmpdir(), "nimbus-recover-"));
    const stableOverride = join(directory, "stable.override.yaml");
    writeFileSync(stableOverride, releaseOverrideFor(journal.stableImage));
    record("ROLLING_BACK", "recovering interrupted deployment");
    let restoreApplied = false;
    let restored = false;
    try {
      restoreApplied = runCompose(composeFile, stableOverride)?.status === 0;
      restored = restoreApplied && runHealth(composeFile, stableOverride, runtimeServices);
    } catch {}
    journal.rollbackRuntimeHealthy = restored;
    record(
      restored ? "ROLLED_BACK" : "FAILED",
      restored
        ? "interrupted deployment recovered"
        : restoreApplied
          ? "interrupted deployment runtime health failed"
          : "interrupted deployment recovery apply failed",
    );
    return { journal, exitCode: restored ? 0 : 1 };
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true });
    rmSync(lockPath, { force: true });
  }
}

export async function run(reportPath, journalPath) {
  if (!reportPath) {
    throw new Error(
      "Usage: node scripts/deploy.js <canary-report.json> [deployment.json] | --recover <deployment.json>",
    );
  }
  if (reportPath === "--recover") {
    if (!journalPath) throw new Error("Usage: node scripts/deploy.js --recover <deployment.json>");
    return recover(JSON.parse(readFileSync(journalPath, "utf8")), { journalPath });
  }
  return deploy(JSON.parse(readFileSync(reportPath, "utf8")), {
    journalPath: journalPath || "deployment.json",
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = (await run(process.argv[2], process.argv[3])).exitCode; }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
