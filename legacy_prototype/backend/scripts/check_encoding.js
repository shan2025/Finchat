// scripts/check_encoding.js — mojibake sweep (Sprint Z · Polish).
//
// The design tool that regenerates finchat_chat.html and the shared includes
// has a history of round-tripping UTF-8 through a legacy code page, so "—"
// comes back as "â€”" and emoji as "ðŸ…". Run this after any regeneration.
//
// Finds, in every text file under the app (node_modules excluded):
//   - files that are not valid UTF-8, or are UTF-16 (BOM)
//   - U+FFFD replacement characters (the bytes are already lost)
//   - UTF-8 that was decoded as Windows-1252 / Latin-1   ("â€”", "Ã©", "ðŸ‘")
//   - UTF-8 that was decoded as DOS code page 437        ("ΓÇö", "≡ƒæ")
//
// --fix repairs the Windows-1252 kind in place, and only a run that turns back
// into valid UTF-8 — so "café" or "naïve" are never touched. Everything else is
// reported for a human: an automatic guess at the other kinds can destroy text.
//
// Run: node scripts/check_encoding.js [--fix] [path ...]
// Exit code 1 when anything is left unfixed, so it can gate a commit.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', '..');      // the repository root
const FIX = process.argv.includes('--fix');
const targets = process.argv.slice(2).filter(a => !a.startsWith('--'));
const EXT = new Set(['.html', '.js', '.css', '.md', '.json', '.txt', '.yml', '.yaml', '.bat']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'uploads', 'circuits']);

// Windows-1252's 0x80–0x9F block; the rest of 0x00–0xFF maps to itself (Latin-1).
const CP1252 = {
  0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87,
  0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91,
  0x2019: 0x92, 0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02DC: 0x98,
  0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F
};
const toCp1252Byte = ch => {
  const c = ch.codePointAt(0);
  if (c < 0x100 && !(c >= 0x80 && c <= 0x9F)) return c;
  return CP1252[c] !== undefined ? CP1252[c] : (c >= 0x80 && c <= 0x9F ? c : -1); // C1 controls pass through
};

// A lead byte (Â–ô) followed by one or more continuation-range characters,
// as they look after a Windows-1252 decode. Candidate only — confirmed by
// re-encoding and checking the bytes are valid UTF-8.
const CONT = '\\u0080-\\u00BF\\u20AC\\u201A\\u0192\\u201E\\u2026\\u2020\\u2021\\u02C6\\u2030\\u0160\\u2039\\u0152\\u017D' +
  '\\u2018\\u2019\\u201C\\u201D\\u2022\\u2013\\u2014\\u02DC\\u2122\\u0161\\u203A\\u0153\\u017E\\u0178';
const CP1252_RUN = new RegExp(`[\\u00C2-\\u00F4][${CONT}]{1,3}`, 'g');
// The CP437 signatures: what "—", "’", "“" and the emoji lead bytes become.
const CP437_SIGNS = /ΓÇ[öôÖ£ÿª]|≡ƒ|ΓåÆ|ΓêÆ|Γû|ΓÇª/;

function repairCp1252(text) {
  let changed = 0;
  const out = text.replace(CP1252_RUN, run => {
    const bytes = [];
    for (const ch of run) {
      const b = toCp1252Byte(ch);
      if (b < 0) return run;
      bytes.push(b);
    }
    const decoded = Buffer.from(bytes).toString('utf8');
    if (decoded.includes('�') || [...decoded].length !== 1) return run; // not one real character
    changed++;
    return decoded;
  });
  return { out, changed };
}

function* walk(p) {
  const st = fs.statSync(p);
  if (st.isDirectory()) {
    if (SKIP_DIRS.has(path.basename(p))) return;
    for (const name of fs.readdirSync(p)) yield* walk(path.join(p, name));
  } else if (EXT.has(path.extname(p).toLowerCase()) && p !== __filename) {
    // (this file is skipped: its comments quote the very sequences it hunts)
    yield p;
  }
}

const problems = [];
let fixedFiles = 0, fixedRuns = 0;

for (const start of (targets.length ? targets.map(t => path.resolve(t)) : [ROOT])) {
  for (const file of walk(start)) {
    const rel = path.relative(process.cwd(), file);
    const buf = fs.readFileSync(file);

    if ((buf[0] === 0xFF && buf[1] === 0xFE) || (buf[0] === 0xFE && buf[1] === 0xFF)) {
      problems.push(`${rel}: saved as UTF-16 — convert to UTF-8`);
      continue;
    }
    const text = buf.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(buf)) {
      problems.push(`${rel}: not valid UTF-8 (a legacy code page byte?) — convert, e.g. iconv -f cp1252 -t utf-8`);
      continue;
    }

    let current = text;
    if (FIX) {
      const { out, changed } = repairCp1252(current);
      if (changed) {
        fs.writeFileSync(file, out, 'utf8');
        current = out;
        fixedFiles++; fixedRuns += changed;
        console.log(`fixed  ${rel}: ${changed} sequence(s)`);
      }
    }

    current.split('\n').forEach((line, i) => {
      const where = `${rel}:${i + 1}`;
      if (line.includes('�')) problems.push(`${where}: U+FFFD replacement character — the original bytes are gone, retype it`);
      if (CP437_SIGNS.test(line)) problems.push(`${where}: UTF-8 read as code page 437 ("${line.match(CP437_SIGNS)[0]}")`);
      const runs = (line.match(CP1252_RUN) || []).filter(r => repairCp1252(r).changed);
      if (runs.length) problems.push(`${where}: UTF-8 read as Windows-1252 (${[...new Set(runs)].slice(0, 3).map(r => `"${r}"`).join(', ')}) — rerun with --fix`);
    });
  }
}

if (FIX) console.log(`\n${fixedRuns} sequence(s) repaired in ${fixedFiles} file(s).`);
if (problems.length) {
  console.log(`\n${problems.length} problem(s):`);
  problems.forEach(p => console.log('  ' + p));
  process.exit(1);
}
console.log('No mojibake found.');
