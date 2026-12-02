import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildFseventsdRestartHelper } from "../../../scripts/build-load-supervisor";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { hostEnv } from "../hostEnv";
import {
  fseventsdHelperPath,
  fseventsdJobPlist,
  fseventsdJobScript,
  jobTools,
  lastLogLine,
  readAutoRestart,
} from "./fseventsdAutoRestart";
import { FSEVENTSD_PATH } from "./fseventsdReading";

// INF-8106's plan, part fseventsd-auto-restart: the root job restarts fseventsd past 2 GB,
// at most once a day, saves a sample first, and writes one line to its own log.
// ps's actual row for the copy observed in that incident.
const row = `Tue Dec  1 18:11:29 2026         1     0 ${FSEVENTSD_PATH}`;
const NOW = 1_796_000_000;
const repoRoot = resolve(__dirname, "../../..");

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

let standIns: Record<"pgrep" | "ps" | "top" | "sample" | "signal" | "date", string> | undefined;

/**
 * Disposable tools that replay the case in `$JOB_CASE`. They are written once
 * per file: macOS checks each newly written program the first time it runs,
 * about 100 ms apiece, which fresh tools per case would pay every time.
 */
function tools() {
  if (standIns) return standIns;
  const root = scratchDir("infinitary-fseventsd-tools-");
  const program = (name: string, body: string) => {
    const path = join(root, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    return path;
  };
  const after = (name: string) =>
    `if [ -e "$JOB_CASE/sampled" ]; then cat "$JOB_CASE/${name}-after"; else cat "$JOB_CASE/${name}"; fi`;
  standIns = {
    pgrep: program("pgrep", 'cat "$JOB_CASE/pids"'),
    ps: program("ps", after("rows")),
    top: program(
      "top",
      `s=$(${after("size")}); printf 'PID COMMAND MEM\\n%s fseventsd %s\\n' "$4" "$s"`,
    ),
    sample: program(
      "sample",
      [
        'kind=$(cat "$JOB_CASE/sample")',
        '[ "$kind" != fails ] || exit 1',
        ': > "$JOB_CASE/sampled"',
        `if [ "$kind" = saved ]; then printf 'Process: fseventsd [%s]\\n' "$1" > "$5"; else : > "$5"; fi`,
      ].join("\n"),
    ),
    signal: program("signal", `printf '%s %s\\n' "$1" "$2" >> "$JOB_CASE/signals"`),
    date: program("date", `printf '%s\\n' ${NOW}`),
  };
  return standIns;
}

/** Runs the job's real script with disposable tools that replay `c`; nothing is stopped. */
function runJob(c: Case, beforeRun?: (log: string) => void) {
  const root = scratchDir("infinitary-fseventsd-job-");
  const file = (name: string, text: string) => writeFileSync(join(root, name), text);
  file("pids", `${c.pids}\n`);
  file("rows", `${c.rows[0]}\n`);
  file("rows-after", `${c.rows[1]}\n`);
  file("size", c.sizes[0]);
  file("size-after", c.sizes[1]);
  file("sample", c.sample);
  const log = join(root, "job.log");
  if (c.last !== undefined) file("job.log", `${c.last}\n`);
  beforeRun?.(log);
  const script = fseventsdJobScript({
    ...jobTools,
    ...tools(),
    log,
    sampleDirectory: join(root, "diagnostic.XXXXXXXX"),
  });
  const path = join(root, "job.sh");
  writeFileSync(path, script);
  try {
    execFileSync("/bin/sh", [path], { env: hostEnv({ JOB_CASE: root }), stdio: "pipe" });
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

  it("leaves a copy alone that fell to the limit during the sample", () => {
    const run = runJob({ ...healthy, sizes: ["75G", "2048M"] });
    expect(run.sample).toBe("Process: fseventsd [3385]\n");
    expect(run.signals).toBe("");
    expect(run.log).toBe("");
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
    const target = join(scratchDir("infinitary-fseventsd-link-"), "target");
    writeFileSync(target, "kept\n");
    const run = runJob(healthy, (log) => symlinkSync(target, log));
    expect(run.signals).toBe("");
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
    const reachedPaths = { sampled: 0, signalled: 0 };
    for (let i = 0; i < 40; i++) {
      // Each case starts from a due, over-limit system copy and breaks each condition with some
      // chance, so most cases reach the sample and many reach the signal.
      const sometimes = <T>(chance: number, broken: () => T, kept: T): T =>
        random() < chance ? broken() : kept;
      const gap = sometimes(
        0.35,
        () => pick(["junk", 0, 3_600, 86_399, 86_400, 200_000] as const),
        undefined,
      );
      const c: Case = {
        ...(gap === undefined
          ? {}
          : { last: gap === "junk" ? "junk" : `${NOW - gap}\trestarted\t412\t2400000000` }),
        pids: sometimes(0.15, () => "3385\n3390", "3385"),
        rows: [
          sometimes(0.2, () => pick(otherRows), row),
          sometimes(0.2, () => pick(otherRows), row),
        ],
        sizes: [
          sometimes(0.25, () => pick(sizes), "75G"),
          sometimes(0.25, () => pick(sizes), "75G"),
        ],
        sample: sometimes(0.25, () => pick(["fails", "empty"] as const), "saved"),
      };
      const due = typeof gap !== "number" || gap >= 86_400;
      const reached = due && c.pids === "3385" && systemCopy(c.rows[0]) && overLimit(c.sizes[0]);
      const sampled = reached && c.sample === "saved";
      const signals = sampled && overLimit(c.sizes[1]) && c.rows[1] === c.rows[0];
      if (sampled) reachedPaths.sampled++;
      if (signals) reachedPaths.signalled++;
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
    // The seed must keep reaching both paths, or the loop checks only the job's early exits.
    expect(reachedPaths.sampled).toBeGreaterThanOrEqual(10);
    expect(reachedPaths.signalled).toBeGreaterThanOrEqual(5);
  }, 10_000);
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
        helper: join(root, "job"),
        script: join(root, "job.sh"),
        plist: join(root, "job.plist"),
        log: join(root, "job.log"),
      };
      const shipped = join(root, "shipped-helper");
      writeFileSync(shipped, "helper bytes");
      writeFileSync(paths.helper, "helper bytes");
      writeFileSync(paths.script, fseventsdJobScript());
      writeFileSync(paths.plist, fseventsdJobPlist(paths));
      writeFileSync(paths.log, `${NOW}\trestarted\t3385\t80530636800\n`);
      // launchd is answered as holding the job, so only the files' owner can make it read off.
      expect(await readAutoRestart(shipped, paths, async () => true)).toEqual({ on: false });
    },
  );
});

// The captain's answer on the Login Items question: the job runs a signed Infinitary program, and
// the goal's "takes no input": it runs only the script its root-owned definition names, with no
// environment value of whoever started it.
describe.skipIf(process.platform !== "darwin")("the automatic restart's program", () => {
  const helper = (() => {
    let built: string | undefined;
    return () => {
      if (built) return built;
      buildFseventsdRestartHelper();
      built = fseventsdHelperPath({ packaged: false, resourcesDir: "", appDir: repoRoot });
      return built;
    };
  })();

  function run(args: string[]) {
    const root = scratchDir("infinitary-fseventsd-helper-");
    const script = join(root, "job.sh");
    const seen = join(root, "seen");
    writeFileSync(script, `printf '%s|%s|%s' "$PATH" "\${JOB_SECRET-unset}" "$#" > ${seen}\n`);
    const status = spawnSync(
      helper(),
      args.map((arg) => arg.replace("SCRIPT", script)),
      {
        env: hostEnv({ JOB_SECRET: "from the account" }),
      },
    ).status;
    return { status, seen: existsSync(seen) ? readFileSync(seen, "utf8") : undefined };
  }

  it("runs the named script with the system's search path and nothing else passed on", () => {
    expect(run(["SCRIPT"])).toEqual({ status: 0, seen: "/usr/bin:/bin:/usr/sbin:/sbin|unset|0" });
  });

  it("runs nothing without exactly one absolute script path", () => {
    expect(run([])).toEqual({ status: 64, seen: undefined });
    expect(run(["SCRIPT", "extra"])).toEqual({ status: 64, seen: undefined });
    expect(run(["job.sh"])).toEqual({ status: 64, seen: undefined });
  });
});
