/** Single-quotes a word for the system shell. */
export function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * A shell function, `footprint`, that prints the footprint `top` reports for
 * `pid` (a number or a shell word) in bytes, and fails unless exactly one
 * fseventsd row is over `limit`.
 */
export function footprintOver(top: string, pid: string, limit: number): string {
  // i18n-exempt: a machine-readable shell function.
  return `footprint() { ${quote(top)} -l 1 -pid ${pid} -stats pid,command,mem | /usr/bin/awk -v pid=${pid} '$1 == pid && $2 == "fseventsd" && $3 ~ /^[0-9]+([.][0-9]+)?[BKMGT][+-]?$/ { unit = $3; sub(/[+-]$/, "", unit); unit = substr(unit, length(unit)); bytes = ($3 + 0) * (1024 ^ (index("BKMGT", unit) - 1)); count++ } END { if (count == 1 && bytes > ${limit}) printf "%.0f", bytes; else exit 1 }'; }`;
}
