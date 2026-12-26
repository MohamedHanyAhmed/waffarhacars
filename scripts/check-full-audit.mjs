import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * Full (production + development) npm audit gate.
 *
 * No standing exceptions. The gate previously carried a temporary dev-only
 * exception for GHSA-vfj7-8cjw-p6xm (braces < 3.0.3), pinned to an exact
 * propagation through tailwindcss and eslint-config-next and expiring
 * 2026-11-08. The dependency tree now resolves braces 3.0.3, which is the fixed
 * version, so the advisory no longer applies and the exception has been removed
 * rather than extended. A lapsed expiry failed this gate — and therefore every
 * pull request, including the dependency bumps that fix other advisories — for
 * seven weeks, so re-dating an exception is not a maintenance strategy.
 *
 * If a high or critical advisory appears again, fix or replace the dependency.
 * Reintroduce an exception only with a dated security review, and prefer pinning
 * or overriding the vulnerable transitive package, which this project already
 * does through `overrides`.
 *
 * The structural checks below are retained deliberately: they stop a truncated,
 * errored or internally inconsistent audit report from being read as a pass.
 */

const SEVERITIES = ["info", "low", "moderate", "high", "critical"];
const BLOCKING_SEVERITIES = ["high", "critical"];

function fail(message) {
  throw new Error(`Full audit gate failed: ${message}`);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseAuditJson(raw) {
  if (typeof raw !== "string" || !raw.trim()) fail("npm audit returned no JSON report");
  try {
    return JSON.parse(raw);
  } catch {
    fail("npm audit returned malformed JSON");
  }
}

export function evaluateAuditReport(report, lock) {
  if (
    !isRecord(report) ||
    report.error ||
    report.auditReportVersion !== 2 ||
    !isRecord(report.vulnerabilities)
  ) {
    fail("missing or invalid npm audit vulnerabilities report");
  }
  if (!isRecord(report.metadata?.vulnerabilities)) fail("missing audit severity summary");
  if (!isRecord(lock) || lock.lockfileVersion !== 3 || !isRecord(lock.packages)) {
    fail("missing or invalid npm v3 lockfile");
  }

  const counts = Object.fromEntries(SEVERITIES.map((severity) => [severity, 0]));
  const blocking = [];
  const moderate = [];
  const entries = Object.entries(report.vulnerabilities);

  for (const [name, finding] of entries) {
    if (!isRecord(finding) || finding.name !== name || !SEVERITIES.includes(finding.severity)) {
      fail(`malformed finding for ${name}`);
    }
    if (
      typeof finding.isDirect !== "boolean" ||
      !Array.isArray(finding.via) ||
      !Array.isArray(finding.effects) ||
      !finding.effects.every((effect) => typeof effect === "string") ||
      !Array.isArray(finding.nodes) ||
      finding.nodes.length === 0 ||
      !finding.nodes.every((node) => typeof node === "string")
    ) {
      fail(`malformed dependency evidence for ${name}`);
    }

    for (const via of finding.via) {
      if (typeof via === "string") continue;
      if (!isRecord(via) || !SEVERITIES.includes(via.severity)) {
        fail(`malformed advisory evidence for ${name}`);
      }
      // A package reported below the severity of an advisory attached to it means
      // the report is inconsistent; treat it as blocking rather than trusting the
      // lower figure.
      if (
        BLOCKING_SEVERITIES.includes(via.severity) &&
        !BLOCKING_SEVERITIES.includes(finding.severity)
      ) {
        fail(`unreported high-severity advisory affects ${name}`);
      }
    }

    counts[finding.severity]++;
    if (finding.severity === "moderate") moderate.push(name);
    if (BLOCKING_SEVERITIES.includes(finding.severity)) {
      blocking.push(`${finding.severity}: ${name} (${finding.nodes.join(", ")})`);
    }
  }

  // The summary must agree with the findings, so a partial report cannot pass.
  for (const severity of SEVERITIES) {
    if (report.metadata.vulnerabilities[severity] !== counts[severity]) {
      fail(`audit ${severity} summary does not match findings`);
    }
  }
  if (report.metadata.vulnerabilities.total !== entries.length) {
    fail("audit total does not match findings");
  }

  if (blocking.length > 0) {
    fail(`high or critical advisories present: ${blocking.join("; ")}`);
  }

  return { blocking, moderate, counts };
}

function runAudit() {
  const windows = process.platform === "win32";
  const command = windows ? "cmd.exe" : "npm";
  const args = windows ? ["/d", "/s", "/c", "npm.cmd audit --json"] : ["audit", "--json"];
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 20_000_000,
  });
  if (result.error || ![0, 1].includes(result.status)) {
    fail("npm audit could not complete reliably");
  }
  const report = parseAuditJson(result.stdout);
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  const summary = evaluateAuditReport(report, lock);
  for (const [name, finding] of Object.entries(report.vulnerabilities)) {
    process.stdout.write(`[full-audit] ${finding.severity}: ${name}\n`);
  }
  process.stdout.write(
    `[full-audit] ${summary.counts.moderate} moderate finding(s) reported; no high or critical findings; no standing exceptions.\n`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runAudit();
  } catch (error) {
    const message =
      error instanceof Error && error.message.startsWith("Full audit gate failed:")
        ? error.message
        : "Full audit gate failed: unexpected execution error";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
