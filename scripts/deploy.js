import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { probe, summarize, thresholds } from "./canary.js";
import { releaseOverrideFor, verifiedImages } from "./release.js";

const dockerCompose = (composeFile, overrideFile) => spawnSync(
  "docker",
  ["compose", "-f", composeFile, "-f", overrideFile, "up", "-d", "--no-build", "--wait"],
  { stdio: "inherit" },
);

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
    transitions: [],
  };
  const record = (status, reason) => {
    journal.status = status;
    journal.transitions.push({ status, timestamp: now(), ...(reason ? { reason } : {}) });
    writeFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`, { flush: true });
  };
  const apply = (overrideFile) => {
    try { return runCompose(composeFile, overrideFile)?.status === 0; }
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
    record("DEPLOYING");
    if (apply(candidateOverride)) {
      record("VERIFYING");
      try {
        const { passed, ...evidence } = await runVerification();
        journal.verification = evidence;
        if (passed) {
          record("SUCCEEDED");
          return { journal, exitCode: 0 };
        }
      } catch {}
    }
    const reason = journal.status === "VERIFYING"
      ? "candidate traffic verification failed"
      : "candidate apply failed";
    record("ROLLING_BACK", reason);
    if (apply(stableOverride)) {
      record("ROLLED_BACK", reason);
    } else {
      record("FAILED", "candidate and rollback apply failed");
    }
    return { journal, exitCode: 1 };
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true });
    rmSync(lockPath, { force: true });
  }
}

export async function run(reportPath, journalPath) {
  if (!reportPath) {
    throw new Error("Usage: node scripts/deploy.js <canary-report.json> [deployment.json]");
  }
  return deploy(JSON.parse(readFileSync(reportPath, "utf8")), {
    journalPath: journalPath || "deployment.json",
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = (await run(process.argv[2], process.argv[3])).exitCode; }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
