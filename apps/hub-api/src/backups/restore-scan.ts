/**
 * R37: a FOREIGN PostgreSQL dump (a move from another server, a URL import) is restored as the database superuser, so it is inspected
 * on its way in instead of being trusted. The source host of a move is not trusted (agent/internal/migrate/doc.go): a crafted archive could
 * otherwise run `COPY ... FROM PROGRAM` (a program inside the Tugra database container) or a psql client command (`\!`, `\o |`, ...).
 *
 * How: the dump becomes SQL text in the target container (`pg_restore -f -` for a custom archive, the text itself for plain SQL), runs
 * through {@link PG_RESTORE_SCAN_AWK} and only then reaches `psql`. The scan is a small SQL lexer that follows psql's own rules (quoted
 * text and its continuation lines, `E'...'` escapes, dollar quotes, quoted names, nested comments, parentheses, the BEGIN ... END of a
 * function body, COPY data blocks), so it sees statements exactly where psql sends them. It passes every line through unchanged and STOPS,
 * before the offending line reaches psql, at:
 *  - any psql client command (a backslash outside quoted text), except pg_dump's own `\restrict` / `\unrestrict` lines. Those are replaced:
 *    the first `\restrict` carries a key drawn on the target at restore time, which no dump can know, so psql itself refuses every client
 *    command after it (PostgreSQL 13.22 / 14.19 / 15.14 / 16.10 / 17.6 and later); `\unrestrict` lines are dropped;
 *  - a `COPY ... FROM|TO PROGRAM` statement, also inside quoted text (a function body that a default, an index or a trigger could run
 *    during the restore, and the quoted text inside that body): quoted text is lexed as SQL in turn, `E'...'` escapes decoded first;
 *  - a statement that changes how the text is read (`client_encoding` to a client-only encoding, `standard_conforming_strings` off),
 *    quoting psql reads differently from a plain lexer (`U&'...'`, a quote right after a number, a non-ASCII dollar-quote tag),
 *  - a dump that ends inside quoted text, a comment, table data or a statement (it would otherwise "restore" with nothing committed).
 * A refused dump writes the reason to stderr, marks the flag file and exits {@link DUMP_REFUSED_EXIT}; the restore runs in ONE transaction,
 * so nothing of it is kept. What no scan can see is SQL a function builds at run time from pieces; the restore still runs inside the
 * database's own container. Plain `pg_dump` output never trips the scan.
 *
 * The program is POSIX awk (busybox, mawk 1.3.3, gawk, BSD awk): no character classes, no intervals. It runs with LC_ALL=C.
 */

/** The exit code of a restore whose dump the scan refused. */
export const DUMP_REFUSED_EXIT = 73;

export const PG_RESTORE_SCAN_AWK = String.raw`
function refuse(why) {
  if (!bad) { printf "tugra: the dump was not restored: %s\n", why > "/dev/stderr"; if (flag != "") { printf "refused\n" > flag; close(flag) } }
  bad = 1; exit 73
}
function identc(c) { return c ~ /[A-Za-z0-9_$]/ || c > "~" }
function identstart(c) { return c ~ /[A-Za-z_]/ || c > "~" }
function hexv(h,   i, v) { v = 0; for (i = 1; i <= length(h); i++) v = v * 16 + index("0123456789abcdef", tolower(substr(h, i, 1))) - 1; return v }
function octv(h,   i, v) { v = 0; for (i = 1; i <= length(h); i++) v = v * 8 + substr(h, i, 1); return v }
function chr(v) { return (v > 0 && v < 127) ? sprintf("%c", v) : "?" }
function runof(s, i, set, max,   j) { j = i; while (j <= length(s) && j < i + max && index(set, substr(s, j, 1))) j++; return substr(s, i, j - i) }
function edecode(s,   out, i, n, c, d, h) {
  if (index(s, bs) == 0) return s
  out = ""; n = length(s); i = 1
  while (i <= n) {
    c = substr(s, i, 1)
    if (c != bs) { out = out c; i++; continue }
    d = substr(s, i + 1, 1)
    if (d ~ /[0-7]/) { h = runof(s, i + 1, "01234567", 3); out = out chr(octv(h)); i += 1 + length(h); continue }
    if (d == "x") { h = runof(s, i + 2, HEX, 2); if (h != "") { out = out chr(hexv(h)); i += 2 + length(h); continue } }
    if (d == "u") { h = runof(s, i + 2, HEX, 4); if (length(h) == 4) { out = out chr(hexv(h)); i += 6; continue } }
    if (d == "U") { h = runof(s, i + 2, HEX, 8); if (length(h) == 8) { out = out chr(hexv(h)); i += 10; continue } }
    if (d ~ /[bfnrt]/) d = " "
    out = out d; i += 2
  }
  return out
}
function words(s,   t) { t = " " tolower(s) " "; gsub(/[^a-z0-9_$]+/, " ", t); return t }
function bodyfound() { refuse("a function body or quoted text holds COPY ... PROGRAM, which would run a program on the Tugra server") }
function strcheck(s, depth) {
  if (index(tolower(s), "program") == 0 || index(tolower(s), "copy") == 0) return
  if (depth > 4) { if (words(s) ~ / copy( .*)? (from|to)( .*)? program /) bodyfound(); return }
  inner(s, depth)
}
# Quoted text that may be code (a function body, a string a body runs): lexed like SQL, comments dropped, its own quoted text checked
# in turn; a statement (split at semicolons) that holds COPY ... FROM|TO PROGRAM is refused.
function inner(t, depth,   n, i, c, d, j, k, r, ww, s2, isE, tag, cd, parts, np) {
  n = length(t); i = 1; ww = ""
  while (i <= n) {
    r = substr(t, i)
    if (!match(r, /[-\/"$']/)) { ww = ww r; break }
    ww = ww substr(r, 1, RSTART - 1); i += RSTART - 1
    c = substr(t, i, 1); d = substr(t, i + 1, 1)
    if (c == "-" && d == "-") { j = index(substr(t, i), "\n"); ww = ww " "; if (j == 0) break; i += j; continue }
    if (c == "/" && d == "*") {
      cd = 1; i += 2
      while (cd > 0) {
        r = substr(t, i); j = index(r, "/*"); k = index(r, "*/")
        if (j == 0 && k == 0) { i = n + 1; break }
        if (j > 0 && (k == 0 || j < k)) { cd++; i += j + 1 } else { cd--; i += k + 1 }
      }
      ww = ww " "; continue
    }
    if (c == q) {
      isE = (i > 1 && substr(t, i - 1, 1) ~ /[eE]/ && (i == 2 || !identc(substr(t, i - 2, 1))))
      s2 = ""; i++
      while (i <= n) {
        r = substr(t, i)
        if (isE) { j = index(r, bs); k = index(r, q); if (j > 0 && (k == 0 || j < k)) { s2 = s2 substr(r, 1, j + 1); i += j + 1; continue } }
        else k = index(r, q)
        if (k == 0) { s2 = s2 r; i = n + 1; break }
        s2 = s2 substr(r, 1, k - 1); i += k
        if (substr(t, i, 1) == q) { s2 = s2 q; i++; continue }
        break
      }
      strcheck(isE ? edecode(s2) : s2, depth + 1); ww = ww " ' "; continue
    }
    if (c == "\"") {
      i++
      while (i <= n) { k = index(substr(t, i), "\""); if (k == 0) { i = n + 1; break }; i += k; if (substr(t, i, 1) == "\"") { i++; continue }; break }
      ww = ww " # "; continue
    }
    if (c == "$") {
      if (i > 1 && identstart(substr(t, i - 1, 1))) { ww = ww c; i++; continue }
      tag = runof(t, i + 1, IDCH, n)
      if (substr(t, i + 1 + length(tag), 1) == "$" && tag !~ /^[0-9]/) {
        tag = "$" tag "$"; i += length(tag); k = index(substr(t, i), tag)
        if (k == 0) { strcheck(substr(t, i), depth + 1); break }
        strcheck(substr(t, i, k - 1), depth + 1); i += k - 1 + length(tag); ww = ww " ' "; continue
      }
    }
    ww = ww c; i++
  }
  np = split(ww, parts, ";")
  for (k = 1; k <= np; k++) if (words(parts[k]) ~ / copy( .*)? (from|to) program /) bodyfound()
}
function content(s, isE,   ls) {
  if (isE) s = edecode(s)
  ls = tolower(s)
  if (index(ls, "client_encoding") || index(ls, "standard_conforming_strings")) senc = 1
  strcheck(s, 1)
  nstr++; lastc = ls
}
function endword(   w) {
  if (wb == "") return
  if (identstart(substr(wb, 1, 1))) {
    w = tolower(wb); nw++
    if (nw <= 4) ws[nw] = w
    if (w == "client_encoding" || w == "standard_conforming_strings") senc = 1
    if (pd == 0 && ws[1] == "create" && (ws[2] == "function" || ws[2] == "procedure" || (ws[2] == "or" && ws[3] == "replace" && (ws[4] == "function" || ws[4] == "procedure")))) {
      if (w == "begin") bd++
      else if (w == "case") { if (bd >= 1) bd++ }
      else if (w == "end") { if (bd > 0) bd-- }
    }
  }
  wb = ""
}
function keep() { return nw == 0 || ws[1] == "copy" || ws[1] == "set" }
function add(s) { nb = 1; if (keep()) { tok = tok s; if (length(tok) > 1048576) refuse("a statement is too long to check") } }
function norm(t) { gsub(/[ \t\r\f]+/, " ", t); sub(/^ /, "", t); sub(/ $/, "", t); return t }
function checkcopy(   t, u) {
  if (ws[1] != "copy") return 0
  t = norm(tok); u = words(t)
  if (u ~ / (from|to) program /) refuse("it holds COPY ... PROGRAM, which would run a program on the Tugra server")
  return t !~ /^copy *\(/ && u ~ / from stdin /
}
function checkenc(   t, v) {
  t = (ws[1] == "set") ? norm(tok) : ""
  if (t ~ /^set (session )?standard_conforming_strings ?(=|to) ?(on|true)$/ && nstr == 0) return
  if (t ~ /^set (session )?standard_conforming_strings ?(=|to) ?.$/ && nstr == 1 && (lastc == "on" || lastc == "true")) return
  v = ""
  if (t ~ /^set (session )?client_encoding ?(=|to) ?.$/ && nstr == 1) v = lastc
  else if (t ~ /^set (session )?client_encoding ?(=|to) ?[a-z0-9_]+$/ && nstr == 0) { v = t; sub(/.*[ =]/, "", v) }
  if (v ~ /^(utf8|utf-8|unicode|sql_ascii|latin[0-9]+|win12[0-9][0-9]|win866|win874|koi8|koi8r|koi8u|mule_internal|euc_[a-z0-9_]+|iso_?8859_[0-9]+)$/) return
  refuse("it changes how the client reads the text (client_encoding or standard_conforming_strings)")
}
function endstmt() {
  if (checkcopy()) pendcopy = 1
  if (senc) checkenc()
  tok = ""; nb = 0; senc = 0; nstr = 0; lastc = ""; nw = 0; ws[1] = ws[2] = ws[3] = ws[4] = ""; bd = 0; pd = 0
}
function closestr(isE) { st = "N"; content(sb, isE); sb = ""; add(" " q " ") }
function lexline(l,   n, i, c, d, j, m, r, ws0) {
  n = length(l); i = 1; ws0 = 0
  if (st == "EC" || st == "SC") {
    if (l ~ /^[ \t\f\r]*$/ || l ~ /^[ \t\f\r]*--/) return
    if (l ~ ("^[ \t\f\r]*" q)) { i = index(l, q) + 1; st = (st == "EC") ? "E" : "S" } else closestr(st == "EC")
  }
  while (i <= n) {
    if (st == "S") {
      j = index(substr(l, i), q)
      if (j == 0) { sb = sb substr(l, i) "\n"; return }
      sb = sb substr(l, i, j - 1); i += j
      if (substr(l, i, 1) == q) { sb = sb q; i++; continue }
      if (substr(l, i) ~ /^[ \t\f\r]*$/) { st = "SC"; return }
      closestr(0); continue
    }
    if (st == "E") {
      r = substr(l, i); j = index(r, bs); m = index(r, q)
      if (j == 0 && m == 0) { sb = sb r "\n"; return }
      if (j > 0 && (m == 0 || j < m)) { sb = sb substr(r, 1, j + 1); i += j + 1; continue }
      sb = sb substr(r, 1, m - 1); i += m
      if (substr(l, i, 1) == q) { sb = sb q; i++; continue }
      if (substr(l, i) ~ /^[ \t\f\r]*$/) { st = "EC"; return }
      closestr(1); continue
    }
    if (st == "Q") {
      j = index(substr(l, i), "\"")
      if (j == 0) return
      i += j
      if (substr(l, i, 1) == "\"") { i++; continue }
      st = "N"; add(" # "); continue
    }
    if (st == "D") {
      j = index(substr(l, i), dt)
      if (j == 0) { sb = sb substr(l, i) "\n"; return }
      sb = sb substr(l, i, j - 1); i += j - 1 + length(dt)
      closestr(0); continue
    }
    if (st == "C") {
      r = substr(l, i); j = index(r, "/*"); m = index(r, "*/")
      if (j == 0 && m == 0) return
      if (j > 0 && (m == 0 || j < m)) { cd++; i += j + 1; continue }
      cd--; i += m + 1
      if (cd == 0) st = "N"
      continue
    }
    c = substr(l, i, 1)
    if (identc(c) && (c != "$" || (ws0 > 0 && identstart(substr(l, ws0, 1))))) { if (ws0 == 0) ws0 = i; i++; continue }
    if (ws0 > 0) { wb = substr(l, ws0, i - ws0); ws0 = 0; add(tolower(wb)) }
    d = substr(l, i + 1, 1)
    if (c == q || c == "\"") {
      if (tolower(substr(l, i - 2, 2)) == "u&" && (i < 4 || !identc(substr(l, i - 3, 1)))) refuse("it uses U& quoting, which this check does not read")
      if (wb != "" && substr(wb, 1, 1) ~ /[0-9]/) refuse("it puts a quote right after a number, which psql may read differently")
      if (c == q && wb ~ /^[eE]$/) { wb = ""; tok = substr(tok, 1, length(tok) - 1); st = "E"; sb = ""; i++; continue }
      endword()
      if (c == q) { st = "S"; sb = "" } else st = "Q"
      i++; continue
    }
    endword()
    if (c == "$") {
      r = runof(l, i + 1, IDCH, n)
      if (r ~ /[^A-Za-z0-9_]/) refuse("it uses a dollar quote with an unusual tag")
      if (substr(l, i + 1 + length(r), 1) == "$" && r !~ /^[0-9]/) { dt = "$" r "$"; st = "D"; sb = ""; i += length(dt); continue }
      add(c); i++; continue
    }
    if (c == "-" && d == "-") return
    if (c == "/" && d == "*") { st = "C"; cd = 1; add(" "); i += 2; continue }
    if (c == bs) refuse("it holds a psql client command (a backslash command)")
    if (c == "(") pd++
    else if (c == ")") { if (pd > 0) pd-- }
    else if (c == ";" && pd == 0 && bd == 0) { endstmt(); i++; continue }
    if (c == " " || c == "\t" || c == "\r" || c == "\f") { if (keep()) tok = tok " " } else add(c)
    i++
  }
  if (ws0 > 0) { wb = substr(l, ws0, n + 1 - ws0); add(tolower(wb)) }
  if (st == "E") sb = sb "\n"
}
BEGIN {
  q = sprintf("%c", 39); bs = sprintf("%c", 92); HEX = "0123456789abcdefABCDEF"
  IDCH = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_"
  for (k = 128; k < 256; k++) IDCH = IDCH sprintf("%c", k)
  st = "N"; restricted = 0
}
{
  line = $0
  if (dm) { print line; if (line == bs "." || line == bs ".\r") dm = 0; next }
  if (st == "N" && line ~ /^\\(un)?restrict [A-Za-z0-9]+\r?$/) {
    if (line ~ /^\\restrict/ && !restricted && key != "") { print bs "restrict " key; restricted = 1 }
    next
  }
  lexline(line)
  endword()
  if (st == "N" && keep()) tok = tok " "
  if (st == "N" || st == "EC" || st == "SC") checkcopy()
  print line
  if (pendcopy) { dm = 1; pendcopy = 0 }
}
END {
  if (bad) exit 73
  if (dm) refuse("it ends inside the data of a table")
  if (st == "EC" || st == "SC") closestr(st == "EC")
  if (st != "N") refuse("it ends inside quoted text or a comment")
  if (nb) refuse("it ends in the middle of a statement")
}
`;

/**
 * The restore of a FOREIGN PostgreSQL dump: `source` is the decoded dump stream, `restoreTo` the psql command in the target container.
 * A custom archive becomes SQL in the container first (`pg_restore -f -`, one transaction); plain SQL goes as it is. The scan sits in between,
 * and a refusal (flag file set) exits {@link DUMP_REFUSED_EXIT} even when psql itself ended well (it got a stream cut short of its COMMIT).
 */
export function scannedPgRestoreLines(source: string, container: string, psql: string, custom: boolean, shq: (v: string) => string): string[] {
  const toSql = custom ? ` | docker exec -i ${container} pg_restore -f - --no-owner --clean --if-exists --single-transaction` : "";
  return [
    `tugra_scan=$(mktemp)`,
    `tugra_key=$(od -An -tx1 -N16 /dev/urandom 2>/dev/null | tr -d ' \n' || true)`,
    `{ ${source}${toSql} | LC_ALL=C awk -v flag="$tugra_scan" -v key="$tugra_key" ${shq(PG_RESTORE_SCAN_AWK)} | ${psql}; } || { rc=$?; if [ -s "$tugra_scan" ]; then rc=${DUMP_REFUSED_EXIT}; fi; rm -f "$tugra_scan"; exit $rc; }`,
    `if [ -s "$tugra_scan" ]; then rm -f "$tugra_scan"; exit ${DUMP_REFUSED_EXIT}; fi`,
    `rm -f "$tugra_scan"`,
  ];
}
