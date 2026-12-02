import { execFile } from "node:child_process";
import { lstat, open, readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { APP_IDENTITIES, OWN_IDENTITY } from "@shared/codeNames";
import {
  FSEVENTSD_AUTO_RESTART_BYTES,
  type FseventsdAutomatic,
  type FseventsdReading,
  fseventsdAutomaticSchema,
} from "@shared/resources";
import { hostEnv } from "../hostEnv";
import { hostPlatform } from "../platform";
import { FSEVENTSD_PATH } from "./fseventsdReading";
import { footprintOver, quote } from "./fseventsdShell";

/**
 * One job per Mac, whichever build or data folder turned it on, so its label
 * carries no development suffix (docs/fseventsd.md, "Automatic restart").
 */
export const AUTO_RESTART_LABEL = `${APP_IDENTITIES[OWN_IDENTITY].bundleId}.fseventsd-restart`;

/**
 * Every folder on these paths is writable only by root on macOS, so nothing
 * the account runs can change what the job runs or where it writes.
 */
export const autoRestartPaths = {
  script: `/Library/PrivilegedHelperTools/${AUTO_RESTART_LABEL}`,
  plist: `/Library/LaunchDaemons/${AUTO_RESTART_LABEL}.plist`,
  log: `/Library/Logs/${AUTO_RESTART_LABEL}.log`,
};

export const jobTools = {
  pgrep: "/usr/bin/pgrep",
  ps: "/bin/ps",
  top: "/usr/bin/top",
  sample: "/usr/bin/sample",
  signal: "/bin/kill",
  date: "/bin/date",
  log: autoRestartPaths.log,
  sampleDirectory: "/private/var/tmp/infinitary-fseventsd.XXXXXXXX",
  limit: FSEVENTSD_AUTO_RESTART_BYTES,
};

/** Seconds between two restart attempts, the plan's "at most once a day". */
const ATTEMPT_GAP_SECONDS = 86_400;
const INTERVAL_SECONDS = 300;

/**
 * The root job's whole program. It reads no argument, environment value or
 * file the account can write: only the system's own process tables and its
 * own root-owned log, whose last line spaces attempts a day apart. A failed
 * sample is logged too, so a daemon that cannot be sampled is retried a day
 * later instead of every five minutes.
 */
export function fseventsdJobScript(tools = jobTools): string {
  // i18n-exempt: a machine-readable program for the system shell.
  return [
    "#!/bin/sh",
    "export LC_ALL=C TZ=UTC PATH=/usr/bin:/bin:/usr/sbin:/sbin",
    "umask 022",
    `log=${quote(tools.log)}`,
    // A link in place of the log would make root append to whatever it names.
    `[ ! -L "$log" ] || exit 1`,
    `now=$(${quote(tools.date)} +%s) || exit 1`,
    `last=$(/usr/bin/tail -n 1 "$log" 2>/dev/null | /usr/bin/cut -f 1)`,
    `case "$last" in ''|*[!0-9]*) last=0 ;; esac`,
    `[ $((now - last)) -ge ${ATTEMPT_GAP_SECONDS} ] || exit 0`,
    `pid=$(${quote(tools.pgrep)} -x fseventsd) || exit 0`,
    `case "$pid" in ''|*[!0-9]*) exit 0 ;; esac`,
    `row() { ${quote(tools.ps)} -ww -p "$pid" -o lstart=,ppid=,uid=,comm= | /usr/bin/awk '{$1=$1; print}'; }`,
    `born=$(row)`,
    `case "$born" in *${quote(` 1 0 ${FSEVENTSD_PATH}`)}) ;; *) exit 0 ;; esac`,
    footprintOver(tools.top, '"$pid"', tools.limit),
    `footprint >/dev/null || exit 0`,
    `dir=$(/usr/bin/mktemp -d ${quote(tools.sampleDirectory)}) || exit 1`,
    `if ! { ${quote(tools.sample)} "$pid" 10 10 -file "$dir/fseventsd.sample.txt" >/dev/null 2>&1 && [ -s "$dir/fseventsd.sample.txt" ]; }; then printf '%s\\tfailed\\t%s\\t0\\n' "$now" "$pid" >> "$log"; exit 1; fi`,
    `bytes=$(footprint) && [ "$(row)" = "$born" ] || exit 0`,
    `${quote(tools.signal)} -TERM "$pid" || exit 1`,
    `printf '%s\\trestarted\\t%s\\t%s\\n' "$now" "$pid" "$bytes" >> "$log"`,
    "",
  ].join("\n");
}

export function fseventsdJobPlist(script = autoRestartPaths.script): string {
  // i18n-exempt: a launchd property list.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${AUTO_RESTART_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${script}</string>
  </array>
  <key>StartInterval</key>
  <integer>${INTERVAL_SECONDS}</integer>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`;
}

/**
 * The administrator step that turns the job on: every file is written whole
 * from this build's fixed text, owned by root and writable by nobody else,
 * then launchd loads the job again.
 */
export function autoRestartInstall(paths = autoRestartPaths): string {
  const { script, plist, log } = paths;
  const owned = (file: string, mode: string) =>
    `/usr/sbin/chown root:wheel ${quote(`${file}.new`)}; /bin/chmod ${mode} ${quote(`${file}.new`)}; /bin/mv -f ${quote(`${file}.new`)} ${quote(file)}`;
  // i18n-exempt: a machine-readable command for the system shell.
  const steps = [
    "set -e",
    "umask 022",
    "/bin/mkdir -p /Library/PrivilegedHelperTools",
    `/bin/rm -f ${quote(`${script}.new`)} ${quote(`${plist}.new`)}`,
    `printf %s ${quote(fseventsdJobScript())} > ${quote(`${script}.new`)}`,
    owned(script, "755"),
    `printf %s ${quote(fseventsdJobPlist(script))} > ${quote(`${plist}.new`)}`,
    owned(plist, "644"),
    `if [ -L ${quote(log)} ] || [ ! -f ${quote(log)} ]; then /bin/rm -f ${quote(log)}; : > ${quote(log)}; fi`,
    `/usr/sbin/chown root:wheel ${quote(log)}; /bin/chmod 644 ${quote(log)}`,
    `/bin/launchctl bootout system/${AUTO_RESTART_LABEL} 2>/dev/null || :`,
    `/bin/launchctl bootstrap system ${quote(plist)}`,
  ].join("; ");
  return `/bin/sh -c ${quote(steps)}`;
}

/**
 * The restart's own receipt is the answer, and whether the job is on shows in
 * the next reading. The job has no run at load: its first look comes one
 * interval later, after the copy this restart stopped has exited.
 */
export function withAutomaticRestart(restart: string, install: string): string {
  // i18n-exempt: a machine-readable command for the system shell.
  return `/bin/sh -c ${quote(`r=$(${restart}); ${install} >/dev/null 2>&1 || :; printf %s "$r"`)}`;
}

/** The one administrator line that turns the job off; the log stays. */
export function autoRestartOffLine(paths = autoRestartPaths): string {
  // i18n-exempt: a machine-readable command for the system shell.
  return `/usr/bin/sudo /bin/sh -c ${quote(`/bin/launchctl bootout system/${AUTO_RESTART_LABEL}; /bin/rm -f ${paths.plist} ${paths.script}`)}`;
}

async function rootOwned(file: string, expected?: string): Promise<boolean> {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) return false;
  return expected === undefined || (await readFile(file, "utf8")) === expected;
}

/** The log's last line, `<seconds>\t<restarted|failed>\t<pid>\t<bytes>`. */
export function lastLogLine(text: string): FseventsdAutomatic["last"] {
  const line = text.trimEnd().split("\n").at(-1) ?? "";
  const fields = /^(\d+)\t(restarted|failed)\t(\d+)\t(\d+)$/.exec(line);
  if (!fields) return undefined;
  const parsed = fseventsdAutomaticSchema.shape.last.safeParse({
    at: Number(fields[1]) * 1000,
    result: fields[2],
    pid: Number(fields[3]),
    footprintBytes: Number(fields[4]),
  });
  return parsed.success ? parsed.data : undefined;
}

async function logTail(file: string): Promise<string> {
  if (!(await rootOwned(file))) return "";
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, 4096);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

const exec = promisify(execFile);

/**
 * Whether launchd holds the job: files in place can still be unloaded by a
 * failed bootstrap, a bootout, or the person switching it off in Login Items.
 * Reading the system domain needs no administrator rights.
 */
async function jobLoaded(): Promise<boolean> {
  return exec("/bin/launchctl", ["print", `system/${AUTO_RESTART_LABEL}`], {
    env: hostEnv({ LC_ALL: "C" }),
    timeout: 3_500,
    maxBuffer: 1024 * 1024,
  }).then(
    () => true,
    () => false,
  );
}

/** Reads the job's state without administrator rights; undefined off macOS. */
export async function readAutoRestart(
  paths = autoRestartPaths,
  loaded = jobLoaded,
): Promise<FseventsdAutomatic | undefined> {
  if (hostPlatform() !== "darwin") return undefined;
  const files = await Promise.all([
    rootOwned(paths.script, fseventsdJobScript()),
    rootOwned(paths.plist, fseventsdJobPlist(paths.script)),
  ]).then(
    (owned) => owned.every(Boolean),
    () => false,
  );
  const on = files && (await loaded());
  const last = lastLogLine(await logTail(paths.log).catch(() => ""));
  return { on, ...(last ? { last } : {}) };
}

/** A reading of the daemon with the Mac's automatic restart beside it. */
export function withAutomatic(
  read: () => Promise<FseventsdReading | undefined>,
  automatic = readAutoRestart,
): () => Promise<FseventsdReading | undefined> {
  return async () => {
    const reading = await read();
    if (!reading) return reading;
    const state = await automatic().catch(() => undefined);
    return state ? { ...reading, automatic: state } : reading;
  };
}
