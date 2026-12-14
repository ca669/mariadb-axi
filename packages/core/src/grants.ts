/**
 * Privileges that cannot change data, schema or server state. EXECUTE is not one:
 * a definer-rights routine runs with its creator's privileges (e.g. SET GLOBAL).
 */
const READ_PRIVILEGES = new Set(["USAGE", "SELECT", "SHOW VIEW", "SHOW DATABASES", "PROCESS", "BINLOG MONITOR", "SLAVE MONITOR"]);

export interface GrantSummary {
  /** Privileges outside the read set, de-duplicated, in first-seen order. */
  write: string[];
  read: string[];
  /** Granted roles; only the active role's privileges are in SHOW GRANTS. */
  roles: string[];
}

/**
 * Classifies MariaDB `SHOW GRANTS` lines. Only privileges are extracted, so
 * `IDENTIFIED BY PASSWORD '<hash>'` never reaches the summary; other lines
 * (SET DEFAULT ROLE) are ignored and grants TO PUBLIC count like any other.
 */
export function summarizeGrants(lines: readonly string[]): GrantSummary {
  const write = new Set<string>();
  const read = new Set<string>();
  const roles: string[] = [];
  for (const line of lines) {
    const match = /^GRANT\s+(.+?)\s+ON\s+.+?\s+TO\s+.+$/is.exec(line);
    if (!match) {
      const role = /^GRANT\s+(.+?)\s+TO\s+/is.exec(line);
      if (role) roles.push(...role[1]!.split(",").map((r) => r.trim().replace(/`/g, "")));
      continue;
    }
    // Column-level grants: SELECT (a, b) -> SELECT
    const privileges = match[1]!.replace(/\([^)]*\)/g, "").split(",").map((p) => p.trim().toUpperCase()).filter(Boolean);
    for (const privilege of privileges) (READ_PRIVILEGES.has(privilege) ? read : write).add(privilege);
    // WITH may also carry resource limits: WITH GRANT OPTION MAX_QUERIES_PER_HOUR 10, WITH MAX_... GRANT OPTION.
    if (/\bTO\s.*\bWITH\b.*\bGRANT\s+OPTION\b/is.test(line)) write.add("GRANT OPTION");
  }
  return { write: [...write], read: [...read], roles };
}
