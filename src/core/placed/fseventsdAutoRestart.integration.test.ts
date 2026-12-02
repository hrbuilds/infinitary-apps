import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { hostEnv } from "../hostEnv";
import { fseventsdJobScript, jobTools, lastLogLine, readAutoRestart } from "./fseventsdAutoRestart";
import { FSEVENTSD_PATH } from "./fseventsdReading";

// INF-8106's plan, part fseventsd-auto-restart: the root job restarts fseventsd past 2 GB,
// at most once a day, saves a sample first, and writes one line to its own log.
// ps's actual row for the copy observed in that incident.
const row = `Tue Dec  1 18:11:29 2026         1     0 ${FSEVENTSD_PATH}`;
const NOW = 1_796_000_000;

type Case = {
  /** The log's last line before the run, or undefined for no log. */
  last?: string;
  pids: string;
  /** ps rows before and after the sample. */
  rows: [string, string];
  /** top's footprint column before and after the sample. */
  sizes: [string, string];
  sample: "saved" | "fails" | "empty";
};

const healthy: Case = {
  pids: "3385",
  rows: [row, row],
  sizes: ["75G", "75G"],
  sample: "saved",
};

/** Runs the job's real script with disposable tools that replay `c`; nothing is stopped. */
function runJob(c: Case) {
  const root = scratchDir("infinitary-fseventsd-job-");
  const file = (name: string, text: string) => writeFileSync(join(root, name), text);
  const program = (name: string, body: string) => {
    const path = join(root, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    return path;
  };
  file("rows", `${c.rows[0]}\n`);
  file("rows-after", `${c.rows[1]}\n`);
  file("size", c.sizes[0]);
  file("size-after", c.sizes[1]);
  const log = join(root, "job.log");
  if (c.last !== undefined) file("job.log", `${c.last}\n`);
  const sampled = join(root, "sampled");
  const sample =
    c.sample === "fails"
      ? "exit 1"
      : `: > ${sampled}; ${c.sample === "saved" ? `printf 'Process: fseventsd [%s]\\n' "$1" > "$5"` : ': > "$5"'}`;
  const script = fseventsdJobScript({
    ...jobTools,
    pgrep: program("pgrep", `printf '%s\\n' '${c.pids.replaceAll("\n", "' '")}'`),
    ps: program(
      "ps",
      `if [ -e ${sampled} ]; then cat ${root}/rows-after; else cat ${root}/rows; fi`,
    ),
    top: program(
      "top",
      `if [ -e ${sampled} ]; then s=$(cat ${root}/size-after); else s=$(cat ${root}/size); fi; printf 'PID COMMAND MEM\\n%s fseventsd %s\\n' "$4" "$s"`,
    ),
    sample: program("sample", sample),
    signal: program("signal", `printf '%s %s\\n' "$1" "$2" >> ${root}/signals`),
    date: program("date", `printf '%s\\n' ${NOW}`),
    log,
    sampleDirectory: join(root, "diagnostic.XXXXXXXX"),
  });
  const path = join(root, "job.sh");
  writeFileSync(path, script);
  try {
    execFileSync("/bin/sh", [path], { env: hostEnv(), stdio: "pipe" });
  } catch {
    // The job's exit status is launchd's business; the trace below is what it did.
  }
  const read = (name: string) =>
    existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : "";
  const folder = readdirSync(root).find((name) => name.startsWith("diagnostic."));
  return {
    signals: read("signals"),
    log: read("job.log"),
    sample: folder ? read(join(folder, "fseventsd.sample.txt")) : undefined,
  };
}

describe.skipIf(process.platform === "win32")("the automatic restart job", () => {
  it("saves a sample, stops the copy and logs one restarted line", () => {
    const run = runJob(healthy);
    expect(run.sample).toBe("Process: fseventsd [3385]\n");
    expect(run.signals).toBe("-TERM 3385\n");
    expect(run.log).toBe(`${NOW}\trestarted\t3385\t80530636800\n`);
  });

  it("does nothing within a day of its last attempt", () => {
    const run = runJob({ ...healthy, last: `${NOW - 86_399}\trestarted\t412\t2400000000` });
    expect(run.signals).toBe("");
    expect(run.sample).toBeUndefined();
  });

  it("tries again a day after its last attempt", () => {
    const run = runJob({ ...healthy, last: `${NOW - 86_400}\tfailed\t412\t0` });
    expect(run.signals).toBe("-TERM 3385\n");
  });

  it("leaves a copy at exactly 2 GB alone", () => {
    expect(runJob({ ...healthy, sizes: ["2048M", "2048M"] }).signals).toBe("");
    expect(runJob({ ...healthy, sizes: ["2049M", "2049M"] }).signals).toBe("-TERM 3385\n");
  });

  it("logs a failed sample and leaves the copy running", () => {
    const run = runJob({ ...healthy, sample: "fails" });
    expect(run.signals).toBe("");
    expect(run.log).toBe(`${NOW}\tfailed\t3385\t0\n`);
  });

  it("leaves a copy alone when another took its place during the sample", () => {
    const run = runJob({ ...healthy, rows: [row, row.replace("18:11:29", "18:11:30")] });
    expect(run.sample).toBe("Process: fseventsd [3385]\n");
    expect(run.signals).toBe("");
    expect(run.log).toBe("");
  });

  it("refuses to write through a link in place of its log", () => {
    const root = scratchDir("infinitary-fseventsd-link-");
    const target = join(root, "target");
    writeFileSync(target, "kept\n");
    const script = fseventsdJobScript({ ...jobTools, log: join(root, "job.log") });
    execFileSync("/bin/ln", ["-s", target, join(root, "job.log")]);
    expect(() => execFileSync("/bin/sh", ["-c", script], { stdio: "pipe" })).toThrow();
    expect(readFileSync(target, "utf8")).toBe("kept\n");
  });

  // Rule: the job signals only the system's fseventsd (parent 1, root, its system path), unchanged
  // across the sample, over 2 GB at both readings, after a non-empty sample, and when its log names
  // no attempt in the last 24 hours; it logs exactly one line for each restart or failed sample.
  it("signals only when every condition holds, across generated cases", () => {
    let seed = 0x5eed_8110;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    const otherRows = [
      row,
      row.replace("    1     0", "  412     0"),
      row.replace("    1     0", "    1   501"),
      row.replace(FSEVENTSD_PATH, "/tmp/fseventsd"),
      row.replace("18:11:29", "18:11:30"),
    ];
    const sizes = ["3376K", "2048M", "2049M", "2G", "2.1G", "75G"] as const;
    const overLimit = (size: string) => ["2049M", "2.1G", "75G"].includes(size);
    // Any birth time names a copy; parent 1, owner root and the system path name the system's.
    const systemCopy = (r: string) => r.replace(/\s+/g, " ").endsWith(` 1 0 ${FSEVENTSD_PATH}`);
    for (let i = 0; i < 24; i++) {
      const gap = pick([undefined, "junk", 0, 3_600, 86_399, 86_400, 200_000] as const);
      const c: Case = {
        ...(gap === undefined
          ? {}
          : { last: gap === "junk" ? "junk" : `${NOW - gap}\trestarted\t412\t2400000000` }),
        pids: pick(["3385", "3385", "3385", "3385\n3390"]),
        rows: [pick([row, row, ...otherRows]), pick([row, row, ...otherRows])],
        sizes: [pick(sizes), pick(sizes)],
        sample: pick(["saved", "saved", "fails", "empty"] as const),
      };
      const due = typeof gap !== "number" || gap >= 86_400;
      const reached = due && c.pids === "3385" && systemCopy(c.rows[0]) && overLimit(c.sizes[0]);
      const sampled = reached && c.sample === "saved";
      const signals = sampled && overLimit(c.sizes[1]) && c.rows[1] === c.rows[0];
      const run = runJob(c);
      const before = c.last === undefined ? "" : `${c.last}\n`;
      expect(run.signals, JSON.stringify(c)).toBe(signals ? "-TERM 3385\n" : "");
      const added = run.log.slice(before.length);
      // The logged footprint is the reading taken after the sample, just before the signal.
      expect(added, JSON.stringify(c)).toBe(
        signals
          ? `${NOW}\trestarted\t3385\t${Math.round(sizeBytes(c.sizes[1]))}\n`
          : reached && !sampled
            ? `${NOW}\tfailed\t3385\t0\n`
            : "",
      );
    }
  }, 20_000);
});

function sizeBytes(size: string): number {
  const unit = size.at(-1) ?? "";
  return Number(size.slice(0, -1)) * 1024 ** "BKMGT".indexOf(unit);
}

describe("the automatic restart's log as the app reads it", () => {
  it("reads the last line's time, result, process and footprint", () => {
    expect(
      lastLogLine(`1795900000\tfailed\t412\t0\n${NOW}\trestarted\t3385\t80530636800\n`),
    ).toEqual({ at: NOW * 1000, result: "restarted", pid: 3385, footprintBytes: 80_530_636_800 });
    expect(lastLogLine("")).toBeUndefined();
    expect(lastLogLine("1795900000 restarted 3385 1\n")).toBeUndefined();
  });

  it.skipIf(process.platform !== "darwin")(
    "reads a job the account itself could have written as off",
    async () => {
      const root = scratchDir("infinitary-fseventsd-reader-");
      const paths = {
        script: join(root, "job"),
        plist: join(root, "job.plist"),
        log: join(root, "job.log"),
      };
      writeFileSync(paths.script, fseventsdJobScript());
      writeFileSync(paths.plist, "");
      writeFileSync(paths.log, `${NOW}\trestarted\t3385\t80530636800\n`);
      expect(await readAutoRestart(paths)).toEqual({ on: false });
    },
  );
});
