// Passwords in SQL text and stored hashes never reach stdout: IDENTIFIED BY [PASSWORD] '...',
// IDENTIFIED {VIA|WITH} <plugin> {USING|AS} '...' [OR <plugin> USING '...'], SET PASSWORD = [OLD_]PASSWORD('...'),
// MASTER_PASSWORD = '...' and CREATE/ALTER SERVER ... OPTIONS (PASSWORD '...').
// A quote that never closes (text cut off, as in SHOW PROCESSLIST) hides everything after it.
const QUOTED = String.raw`(?:'(?:[^'\\]|\\[\s\S]|'')*(?:'|$)|"(?:[^"\\]|\\[\s\S]|"")*(?:"|$))`;
const NAME = String.raw`(?:\w+|` + "`[^`]*`" + String.raw`|'[^']*'|"[^"]*")`;
const PLUGIN = NAME;
/** user, 'my app'@'%', `a`@localhost; anything else up to the next space. */
const ACCOUNT = String.raw`(?:${NAME}(?:@(?:${NAME}|[\w.%-]+))?(?=\s|=)|\S+)`;
const PASSWORD_CALL = String.raw`(?:(?:OLD_)?PASSWORD\s*\(\s*)?`;
const AUTH = String.raw`(?:USING|AS)\s+${PASSWORD_CALL}`;
const SECRET_SQL = new RegExp(
  String.raw`(\bIDENTIFIED\s+(?:WITH\s+${PLUGIN}\s+)?BY\s+(?:PASSWORD\s+)?|\bMASTER_PASSWORD\s*=\s*|\bPASSWORD(?:\s+FOR\s+${ACCOUNT})?\s*=\s*${PASSWORD_CALL})` + QUOTED,
  "gi",
);
// CREATE SERVER s FOREIGN DATA WRAPPER w OPTIONS (USER 'u', PASSWORD '...'): only the PASSWORD value.
const SERVER_OPTIONS = new RegExp(
  String.raw`\bSERVER\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}\s+(?:FOREIGN\s+DATA\s+WRAPPER\s+${NAME}\s+)?OPTIONS\s*\((?:${QUOTED}|[^'"()])*\)?`,
  "gi",
);
const OPTION_PASSWORD = new RegExp(String.raw`(\bPASSWORD\s+)` + QUOTED, "gi");
// OR <plugin> USING '...' counts only inside an IDENTIFIED VIA clause, not in a WHERE.
const AUTH_ITEM = String.raw`${PLUGIN}(?:\s+${AUTH}${QUOTED}(?:\s*\))?)?`;
const VIA_CLAUSE = new RegExp(String.raw`\bIDENTIFIED\s+(?:VIA|WITH)\s+${AUTH_ITEM}(?:\s+OR\s+${AUTH_ITEM})*`, "gi");
const AUTH_STRING = new RegExp(String.raw`(\b${AUTH})` + QUOTED, "gi");

// MariaDB's mysql.global_priv.Priv is JSON with the hash in "authentication_string" (also inside auth_or entries).
const SECRET_JSON = /"authentication_string"\s*:\s*"(?:[^"\\]|\\[\s\S])*(?:"|$)/gi;

export const REDACTED = "<redacted>";

export function redactSecrets(text: string): string {
  return text
    .replace(VIA_CLAUSE, (clause) => clause.replace(AUTH_STRING, `$1'${REDACTED}'`))
    .replace(SERVER_OPTIONS, (clause) => clause.replace(OPTION_PASSWORD, `$1'${REDACTED}'`))
    .replace(SECRET_SQL, `$1'${REDACTED}'`)
    .replace(SECRET_JSON, `"authentication_string":"${REDACTED}"`);
}

/** Columns that hold credential hashes (mysql.user and friends). */
export const isSecretColumn = (name: string): boolean => /^(authentication_string|password)$/i.test(name);
