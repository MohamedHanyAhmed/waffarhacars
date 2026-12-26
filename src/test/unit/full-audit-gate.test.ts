import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { evaluateAuditReport, parseAuditJson } from "../../../scripts/check-full-audit.mjs";

const lock = JSON.parse(readFileSync(path.resolve(process.cwd(), "package-lock.json"), "utf8"));

function finding(
  name: string,
  severity: string,
  isDirect: boolean,
  via: Array<string | Record<string, unknown>>,
  effects: string[],
  nodes: string[]
) {
  return { name, severity, isDirect, via, effects, nodes, range: "*", fixAvailable: false };
}

/** A clean report: nothing at all, which is the project's current state. */
function cleanReport() {
  return {
    auditReportVersion: 2,
    vulnerabilities: {} as Record<string, ReturnType<typeof finding>>,
    metadata: {
      vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 },
    },
  };
}

/** A report carrying only moderate findings, which the gate reports but allows. */
function moderateOnlyReport() {
  const report = cleanReport();
  Object.assign(report.vulnerabilities, {
    "postcss-nested": finding(
      "postcss-nested",
      "moderate",
      false,
      ["postcss-selector-parser"],
      ["tailwindcss"],
      ["node_modules/postcss-nested"]
    ),
    "postcss-selector-parser": finding(
      "postcss-selector-parser",
      "moderate",
      false,
      [{ name: "postcss-selector-parser", severity: "moderate", url: "https://example.test/a" }],
      ["postcss-nested"],
      ["node_modules/postcss-selector-parser"]
    ),
  });
  report.metadata.vulnerabilities.moderate = 2;
  report.metadata.vulnerabilities.total = 2;
  return report;
}

describe("full npm audit gate", () => {
  it("passes on a clean report with no findings", () => {
    const summary = evaluateAuditReport(cleanReport(), lock);
    expect(summary.blocking).toEqual([]);
    expect(summary.moderate).toEqual([]);
  });

  it("passes on moderate-only findings and reports them", () => {
    const summary = evaluateAuditReport(moderateOnlyReport(), lock);
    expect(summary.blocking).toEqual([]);
    expect(summary.moderate).toHaveLength(2);
    expect(summary.counts.moderate).toBe(2);
  });

  it("rejects a high advisory with no standing exception", () => {
    // The braces exception that used to permit a dev-only high finding is gone:
    // braces now resolves to the fixed 3.0.3, so nothing is excepted any more.
    const report = cleanReport();
    Object.assign(report.vulnerabilities, {
      braces: finding(
        "braces",
        "high",
        false,
        [{ name: "braces", severity: "high", url: "https://example.test/braces" }],
        ["chokidar"],
        ["node_modules/braces"]
      ),
    });
    report.metadata.vulnerabilities.high = 1;
    report.metadata.vulnerabilities.total = 1;
    expect(() => evaluateAuditReport(report, lock)).toThrow(
      /high or critical advisories present.*braces/s
    );
  });

  it("rejects a critical advisory", () => {
    const report = cleanReport();
    Object.assign(report.vulnerabilities, {
      "better-auth": finding(
        "better-auth",
        "critical",
        true,
        [{ name: "better-auth", severity: "critical", url: "https://example.test/ba" }],
        [],
        ["node_modules/better-auth"]
      ),
    });
    report.metadata.vulnerabilities.critical = 1;
    report.metadata.vulnerabilities.total = 1;
    expect(() => evaluateAuditReport(report, lock)).toThrow(
      /high or critical advisories present.*better-auth/s
    );
  });

  it("rejects a dev-only high finding just as it rejects a production one", () => {
    // Dev-only exposure is no longer a reason to pass: build tooling runs on CI
    // runners that hold repository credentials.
    const report = cleanReport();
    Object.assign(report.vulnerabilities, {
      vite: finding(
        "vite",
        "high",
        false,
        [{ name: "vite", severity: "high", url: "https://example.test/vite" }],
        [],
        ["node_modules/vite"]
      ),
    });
    report.metadata.vulnerabilities.high = 1;
    report.metadata.vulnerabilities.total = 1;
    expect(() => evaluateAuditReport(report, lock)).toThrow(/high or critical advisories present/);
  });

  it("rejects a finding reported below the severity of its own advisory", () => {
    const report = cleanReport();
    Object.assign(report.vulnerabilities, {
      "sneaky-package": finding(
        "sneaky-package",
        "moderate",
        false,
        [{ name: "sneaky-package", severity: "critical", url: "https://example.test/s" }],
        [],
        ["node_modules/sneaky-package"]
      ),
    });
    report.metadata.vulnerabilities.moderate = 1;
    report.metadata.vulnerabilities.total = 1;
    expect(() => evaluateAuditReport(report, lock)).toThrow(/unreported high-severity advisory/);
  });

  it("rejects missing and malformed audit JSON", () => {
    expect(() => parseAuditJson("")).toThrow(/no JSON/);
    expect(() => parseAuditJson("{not json")).toThrow(/malformed JSON/);
    expect(() => evaluateAuditReport({ error: "registry unavailable" }, lock)).toThrow(
      /invalid npm audit vulnerabilities report/
    );
  });

  it("rejects a changed audit summary instead of trusting incomplete JSON", () => {
    const report = moderateOnlyReport();
    report.metadata.vulnerabilities.moderate = 1;
    expect(() => evaluateAuditReport(report, lock)).toThrow(/summary does not match/);
  });

  it("rejects a total that disagrees with the findings", () => {
    const report = moderateOnlyReport();
    report.metadata.vulnerabilities.total = 5;
    expect(() => evaluateAuditReport(report, lock)).toThrow(/total does not match/);
  });

  it("rejects malformed dependency evidence", () => {
    const report = cleanReport();
    Object.assign(report.vulnerabilities, {
      "no-nodes": { ...finding("no-nodes", "moderate", false, [], [], []), nodes: [] },
    });
    report.metadata.vulnerabilities.moderate = 1;
    report.metadata.vulnerabilities.total = 1;
    expect(() => evaluateAuditReport(report, lock)).toThrow(/malformed dependency evidence/);
  });

  it("rejects an invalid lockfile instead of auditing against nothing", () => {
    expect(() => evaluateAuditReport(cleanReport(), { lockfileVersion: 2 })).toThrow(
      /invalid npm v3 lockfile/
    );
  });
});
