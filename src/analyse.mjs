import fs from "node:fs";
import path from "node:path";

/**
 * Read a session log back as numbers and as text.
 *
 * Latency is the easy half. The half that decides whether the thing is
 * usable is whether the translation makes sense, and the main threat to
 * that is segmentation: a phrase cut by the timer rather than by meaning
 * reaches the translator as a fragment, and fragments translate badly. So
 * this reports how often that happened alongside the timings, and then
 * prints every source and translation so they can be read.
 */

const KINDS = new Set([
  "start", "final", "interim", "translate", "skip", "stream", "queue",
  "release", "panel", "board", "force", "dropped", "error", "stt", "end",
]);

function parse(file) {
  const rows = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = /^\+\s*([\d.]+)\s{2}(\S+)\s*(.*)$/.exec(line);
    if (!m) continue;
    const [, at, kind, rest] = m;
    if (!KINDS.has(kind)) continue;
    const quoted = /"(.*)"\s*$/.exec(rest);
    rows.push({
      at: Number.parseFloat(at),
      kind,
      note: (quoted ? rest.slice(0, quoted.index) : rest).trim(),
      text: quoted ? quoted[1] : "",
    });
  }
  return rows;
}

const median = (v) => {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const pct = (v, p) => {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)];
};

/**
 * Pair each settled phrase with what followed it, bounded by the next
 * phrase. Without that bound a phrase whose translation never streamed gets
 * paired with the next phrase's output, which reads as a huge stall that
 * never happened.
 */
function segments(rows) {
  const marks = rows.flatMap((r, i) => (r.kind === "final" ? [i] : []));
  return marks.map((i, n) => {
    const end = n + 1 < marks.length ? marks[n + 1] : rows.length;
    const window = rows.slice(i + 1, end);
    const first =
      window.find((r) => r.kind === "stream") ??
      window.find((r) => r.kind === "translate") ??
      window.find((r) => r.kind === "skip");
    const done = window.find((r) => r.kind === "translate");
    const skipped = Boolean(window.find((r) => r.kind === "skip"));
    return {
      at: rows[i].at,
      source: rows[i].text,
      note: rows[i].note,
      forced: rows[i].note.includes("forced"),
      language: /lang=(\w+)/.exec(rows[i].note)?.[1] ?? "?",
      translation: done?.text ?? "",
      skipped,
      firstWordMs: first ? (first.at - rows[i].at) * 1000 : null,
      fullMs: done ? Number.parseInt(/(\d+)ms/.exec(done.note)?.[1] ?? "0", 10) : null,
    };
  });
}

const ENDS_A_SENTENCE = /[.!?…]["»”)]?$/;

function report(file, rows) {
  const segs = segments(rows);
  const translated = segs.filter((s) => !s.skipped);
  const start = rows.find((r) => r.kind === "start");
  const duration = rows.at(-1)?.at ?? 0;

  console.log(`\n${"=".repeat(72)}`);
  console.log(path.basename(file));
  if (start?.note) console.log(start.note);
  console.log(`${duration.toFixed(0)}s, ${segs.length} phrases`);
  console.log("=".repeat(72));

  // --- does it make sense -------------------------------------------------
  const cutByTimer = segs.filter((s) => s.forced).length;
  const unfinished = segs.filter((s) => s.source && !ENDS_A_SENTENCE.test(s.source.trim()));
  const words = segs.map((s) => s.source.split(/\s+/).filter(Boolean).length);

  console.log("\nSense");
  console.log(`  phrases cut by the timer       ${cutByTimer} of ${segs.length}`);
  console.log(`  ending mid-sentence            ${unfinished.length} of ${segs.length}`);
  console.log(`  words per phrase               median ${median(words).toFixed(0)}, shortest ${Math.min(...words)}, longest ${Math.max(...words)}`);
  if (unfinished.length / Math.max(1, segs.length) > 0.5) {
    console.log("  → most phrases reach the translator unfinished. Raising");
    console.log("    --force-final gives it whole sentences to work with.");
  }

  // --- latency ------------------------------------------------------------
  const firsts = translated.map((s) => s.firstWordMs).filter((v) => v !== null);
  const fulls = translated.map((s) => s.fullMs).filter(Boolean);
  const link = [];
  const rel = rows.flatMap((r, i) => (r.kind === "release" ? [i] : []));
  rel.forEach((i, n) => {
    const end = n + 1 < rel.length ? rel[n + 1] : rows.length;
    const drawn = rows.slice(i + 1, end).find((r) => r.kind === "board" && r.text.startsWith("shown"));
    if (drawn) link.push((drawn.at - rows[i].at) * 1000);
  });

  // The configured wait is a ceiling, not a bill. Recognition usually closes
  // a segment on a pause long before the timer fires, so measuring from the
  // last interim is the only honest reading of what a speaker waits.
  const waited = [];
  rows.forEach((r, i) => {
    if (r.kind !== "final") return;
    const lastInterim = rows.slice(0, i).filter((x) => x.kind === "interim").at(-1);
    if (lastInterim) waited.push((r.at - lastInterim.at) * 1000);
  });

  console.log("\nDelay");
  const row = (name, v) =>
    console.log(
      v.length
        ? `  ${name.padEnd(30)} median ${median(v).toFixed(0).padStart(5)}  p90 ${pct(v, 90).toFixed(0).padStart(5)}  max ${Math.max(...v).toFixed(0).padStart(5)} ms`
        : `  ${name.padEnd(30)} none`,
    );
  row("waited after speech stopped", waited);
  row("phrase → first word shown", firsts);
  row("phrase → translation done", fulls);
  row("host → drawn on the panel", link);
  if (waited.length && firsts.length) {
    const total = (median(waited) + median(firsts) + median(link)) / 1000;
    console.log(`  ${"speech stops → read on panel".padEnd(30)} about ${total.toFixed(2)} s`);
  }

  const problems = rows.filter((r) => r.kind === "error" || r.kind === "dropped");
  if (problems.length) {
    console.log(`\n  ${problems.length} problem(s):`);
    for (const p of problems.slice(0, 5)) console.log(`    +${p.at.toFixed(1)}s ${p.kind} ${p.note} ${p.text}`);
  }

  // --- read it ------------------------------------------------------------
  console.log("\nWhat it actually said");
  for (const s of segs) {
    if (!s.source) continue;
    const mark = s.skipped ? "=" : s.forced ? "~" : " ";
    console.log(`  ${mark} [${s.language}] ${s.source}`);
    if (!s.skipped) console.log(`       → ${s.translation || "(nothing)"}`);
  }
  console.log("\n  ~ cut by the timer rather than by meaning, = already in the target language");
  return {
    file,
    firsts,
    fulls,
    cutByTimer,
    total: segs.length,
    unfinished: unfinished.length,
    endToEnd: median(waited) + median(firsts) + median(link),
  };
}

// --- entry point ------------------------------------------------------------

const args = process.argv.slice(2);
let files = args.filter((a) => !a.startsWith("--"));

if (!files.length) {
  try {
    files = [
      fs
        .readdirSync("logs")
        .filter((f) => f.endsWith(".log"))
        .sort()
        .at(-1),
    ].filter(Boolean).map((f) => path.join("logs", f));
  } catch {
    files = [];
  }
}

if (!files.length) {
  console.error("no session logs found — run the pipeline first, or name a file");
  process.exit(1);
}

const summaries = files.map((f) => report(f, parse(f)));

if (summaries.length > 1) {
  console.log(`\n${"=".repeat(72)}\nSide by side\n${"=".repeat(72)}`);
  console.log(
    "  " +
      "run".padEnd(34) +
      "speech→panel".padStart(14) +
      "cut by timer".padStart(14) +
      "unfinished".padStart(12),
  );
  for (const s of summaries) {
    console.log(
      "  " +
        path.basename(s.file).padEnd(34) +
        `${(s.endToEnd / 1000).toFixed(2)} s`.padStart(14) +
        `${s.cutByTimer}/${s.total}`.padStart(14) +
        `${s.unfinished}/${s.total}`.padStart(12),
    );
  }
}
