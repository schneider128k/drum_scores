// renderer.js — minimal IR → VexFlow drum render. Classic script.
// Loads window.SCORE (set by a score_*.js file) and renders all measures.
// Expects Vex.Flow to be set by a prior <script src="vexflow.js"> tag.
//
// Scope of this prototype (Songsterr-style engraving):
//  - SINGLE voice, all stems DOWN — cymbals high, kick/snare low, one chord/event
//  - kick / snare / toms / hi-hat / ride / crash positioning + X noteheads
//  - flat horizontal beams on a fixed line below the staff
//  - accents (>) drawn in one uniform band above the staff
//  - ghost-note parentheses, dotted durations down to 64ths
//  - section markers (Intro / Verse / Chorus …) above the stave
//  - multi-measure rows with content-proportional widths
//  - let-ring ties (drawTies) between same-pitch notes, incl. across a bar line
//
// Intentionally out of scope for now (TODO list):
//  - tremolo rolls
//  - grace notes (except the flam ornament, which IS drawn)
//  - hairpin crescendos, dynamics, performance-text annotations
//  - lyrics row
//  - data-pos cursor metadata

const VF = Vex.Flow;

// Thinner stems than the 1.5 default (Stem.draw reads this global, ignoring any
// per-note style lineWidth).
VF.STEM_WIDTH = 1.1;

// ── Playback state (the travelling-bar cursor, Phase 1) ───────────────────────
// SCHED: { at(absPos)->score-seconds, total }. Null when the score has no
//        usable YouTube sync (no chosen video / no points[]) — then we render
//        statically with no bar, exactly as before.
// ROWS:  one record per rendered row, { div, svg, anchors:[{seconds,x}],
//        startSec, endSec, yTop, yBottom }, populated by renderRow.
let SCHED = null;
let ROWS = [];
// One box per rendered measure, in viewBox user-units of its row's <svg>:
// { index, x0, x1, svg, yTop, yBottom }. Cleared and repopulated every renderScore;
// drawLoopMarkers() reads it to place the blue begin/end repeat signs.
let MEASURE_BOXES = [];
let OFFSET = 0;               // youtube_offset: video-seconds where score time 0 lands
let YT_PLAYER = null;
let YT_READY = false;
let AUDIO_MODE = false;        // score.audio: an <audio> file stands in for YouTube — no ads, so Play auto-syncs
let IS_PLAYING = false;       // mirrors the YT PLAYING state (NOT Tone.Transport — see ios-audiocontext note)
let SYNCED = false;           // the PRESYNC gate: the bar stays parked at beat 1 until the user taps Sync.
                              // The YT IFrame API can't tell us a preroll ad is playing (getCurrentTime/
                              // getVideoData return the MAIN video during the ad), so a human taps Sync once
                              // the song is actually playing — same two-step UX as the deployed player.
let STARTED = false;          // has the video been told to play at least once (IDLE vs PRESYNC)
let RATES = [0.25, 0.5, 0.75, 1];     // YouTube-supported learning speeds (audio mode swaps in BPM steps)
let BASE_BPM = 0;                     // audio mode: the recording's tempo — speed shown as BPM, not %
let RATE_IDX = RATES.length - 1;      // start at 100%
let PLAYBACK_RATE = 1;        // scales the between-sample cursor advance (0.5× audio ⇒ half real-time)
let MEASURE_TIMELINE = [];    // [{sec, idx, marker}] per measure downbeat — drives the status line
let SCORE_REF = null;         // kept so a resize can re-render responsively
// Engraving mode, set per render from score.instrument. 'drums' = the original
// percussion path (DrumNote events, 5-line stave, custom noteheads). Anything
// else ('guitar'/'bass') = the TAB path: a TabStave of TUNING.length lines with
// fret numbers, reusing the same row-packing / proportional-spacing / cursor /
// sync / lyrics scaffold. IS_TAB gates every tab-only branch so the drum path
// runs byte-for-byte as before.
let INSTRUMENT = 'drums';
let IS_TAB = false;
// Jazz two-voice engraving. OFF by default: rock/metal drum scores keep the
// single-voice, all-stems-down Songsterr look. A score sets `split_stems: true`
// to get the traditional jazz layout instead — cymbal voice (ride, hi-hat,
// crash, bell) stems UP with beams above the staff, kit voice (snare, toms,
// kick, hi-hat foot) stems DOWN with beams below. A chord holding both stems up,
// since it reads as one unison hit.
let SPLIT_STEMS = false;
let FEET_DOWN = false;          // score.feet_down: hands stems up, feet stems down (two voices)
let BAR_NUMBERS_ROW_START = false;  // score.bar_numbers_row_start: number only the first bar of each line
let NO_CLEF = false;
// score.strict_timing: every bar the same width and every note at its exact time
// inside the bar (x linear in time), sized so the densest bar's closest onsets still
// get STRICT_GAP px. The cursor then sits on each note exactly when it sounds,
// at one constant speed (see STRICT_LEAD).
let STRICT = false;
const STRICT_GAP = 20;            // closest onsets: ~a notehead plus a small gap
// In strict mode the whole row is ONE linear time→x map: beat 1 of every bar sits
// STRICT_LEAD px right of its bar line, and the bar's time spans the full stave width.
// Bars are equal width, so the cursor (anchored only at those beat-1 points) moves at
// one constant speed, and each note is placed on that same line.
const TIME_TRUE_LEAD = 26;       // first note of a `time_true` bar: px right of its bar line
const STRICT_LEAD = 12;          // score.no_clef: drop the percussion clef (and its reserved width)
let NO_TIME_SIG = false;      // score.no_time_sig: don't print the meter (e.g. 4/4 on a one-page gig chart)
let CHORD_BAND = 0;            // px between the label line and the staff for bar chord names (`chord`)
let NO_BAR_NUMBERS = false;   // score.no_bar_numbers: print no measure numbers (less clutter on a gig chart)
let TUNING = null;            // MIDI numbers high→low (tab only)
let NUM_LINES = 5;            // tab stave line count = TUNING.length
// Cursor clock estimator: a type-2 (PI) tracking loop that fuses the quantised,
// ~250 ms-stale YouTube getCurrentTime() sensor into a smooth, monotonic media
// clock. State = phase (estimated score-seconds) + rate (score-sec per
// wall-sec). We PREDICT every frame from performance.now() and CORRECT only on a
// genuinely new sensor value. The loop is over-damped, so the phase never
// overshoots (no backward jump); CLK_OUT is a hard monotonic latch on top. A
// residual above CLK_SEEK_EPS is a real seek/(re)sync, so we hard-set there.
let CLK_M = 0;        // phase: estimated score-seconds
let CLK_R = 1;        // rate: estimated score-seconds per wall-second (nominal = PLAYBACK_RATE)
let CLK_TAU = 0;      // performance.now()/1000 at the last predict()
let CLK_RAW = NaN;    // last raw getCurrentTime() — the correction is skipped unless it changed
let CLK_OUT = 0;      // last emitted t; the bar never steps back below this while playing
let ACTIVE_ROW = -1;
let BAR_RECT = null;
const SVG_NS = 'http://www.w3.org/2000/svg';
const BAR_COLOR = '#36b35a';
const BAR_PEAK_OPACITY = 0.9;   // gradient is greenest in the middle, fading to 0 at both edges (no hard contour)
const BAR_WIDTH = 12;           // still narrow; the soft fade makes the visible core ~half this
// Estimator tuning. Kp/Ki give a critically-/over-damped loop that settles a
// 250 ms quantisation step in ~0.5-1 s with no overshoot. SEEK_EPS draws the
// line between sensor noise (corrected gently) and a real seek (hard-set).
// LATENCY_LEAD nudges the bar slightly ahead to offset audio-output latency
// (getCurrentTime reports a touch behind what you actually hear); tune by eye.
const CLK_KP = 0.2;          // phase gain (per correction)
const CLK_KI = 0.05;         // rate gain (per correction)
const CLK_SEEK_EPS = 0.35;   // |residual| (s) above which we hard-set (seek/resync)
const LATENCY_LEAD = 0.05;   // s the bar leads the reported time

// Build a score-position → score-seconds function from the chosen YouTube
// candidate's per-measure anchors. This is a faithful port of the deployed
// player's applyPointsToSchedule (player.js), which itself mirrors the Python
// _make_anchor_seconds_at: points[i] is the recording-time (YT seconds) of
// measure i's downbeat; we subtract the offset so position 0 maps to 0 s, and
// extrapolate any tail measures past the last anchor at the last anchored
// pair's seconds-per-whole-note. One timing implementation for both first load
// and (future) picker swaps.
function buildSecondsAt(score) {
  const measures = score.measures || [];
  // A self-hosted recording (score.audio = {src, offset, points}) uses the exact
  // same anchor model, in audio-file seconds instead of video seconds.
  const chosen = score.audio || (score.youtube_candidates || [])
    .find(c => c.video_id === score.youtube_id);
  let points = chosen && chosen.points;
  // Repeats (score.audio.order = chart bar per PERFORMED bar): the chart is written
  // once, so its own timeline is linear — each chart bar once, at the recording's
  // bar length. The audio shim maps file time ⇄ this chart time (see initAudio).
  if (score.audio && score.audio.order && points && points.length >= 2) {
    const barLen = points[1] - points[0];
    points = measures.map((_, i) => points[0] + i * barLen).concat([points[0] + measures.length * barLen]);
  }
  if (!points || points.length < 2) return null;

  const n = measures.length;
  const offset = Number(score.audio ? score.audio.offset : score.youtube_offset) || 0;
  const mPos = measures.map(m => m.position[0] / m.position[1]);
  const mDur = measures.map(m => m.duration[0] / m.duration[1]);

  // points[i] is the recording-time of measure i's downbeat. Songsterr often
  // supplies one extra trailing anchor — the downbeat *after* the final
  // measure (points.length === n + 1) — which is a useful end-anchor, not an
  // error. (It used to make us bail out entirely, leaving the song with no
  // cursor, no video and a disabled Play button.) Clamp to the measures we
  // have, give every anchored measure a real next-anchor end when one exists,
  // and extrapolate only the tail measures that fall past the last anchor.
  const anchored = Math.min(points.length, n);
  const starts = new Array(n);
  const ends = new Array(n);
  for (let i = 0; i < anchored; i++) starts[i] = points[i] - offset;
  for (let i = 0; i < anchored; i++) {
    if (i + 1 < points.length) ends[i] = points[i + 1] - offset;
  }

  // Close the last anchored measure (if it has no next-anchor) using the local
  // seconds-per-whole-note from the preceding anchored pair, then extrapolate
  // any remaining tail measures at that same rate.
  const last = anchored - 1;
  const spw = (last >= 1 && mDur[last - 1] > 0)
    ? (starts[last] - starts[last - 1]) / mDur[last - 1]
    : 1.0;
  if (ends[last] === undefined) ends[last] = starts[last] + spw * mDur[last];
  let cursor = ends[last];
  for (let i = last + 1; i < n; i++) {
    starts[i] = cursor;
    cursor += spw * mDur[i];
    ends[i] = cursor;
  }
  if (!isFinite(ends[n - 1])) return null;

  function at(absPos) {
    let i = 0;
    while (i < n - 1 && absPos >= mPos[i] + mDur[i]) i++;
    const f = mDur[i] > 0 ? (absPos - mPos[i]) / mDur[i] : 0;
    return starts[i] + f * (ends[i] - starts[i]);
  }
  return { at, total: ends[n - 1], offset };
}

// lily drum name → vexflow key on a 5-line treble-position percussion staff.
// Position choices favour visual separation over strict pitch correctness;
// adjust if specific instruments collide.
const DRUM_MAP = {
  bassdrum:       { key: 'f/4',    voice: 2 },
  pedalhihat:     { key: 'd/4/x2', voice: 2 },
  lowfloortom:    { key: 'a/4',    voice: 2 },
  highfloortom:   { key: 'g/4',    voice: 2 },
  lowtom:         { key: 'd/5',    voice: 2 },
  tommh:          { key: 'd/5',    voice: 2 },
  hightom:        { key: 'e/5',    voice: 2 },
  acousticsnare:  { key: 'c/5',    voice: 2 },
  sidestick:      { key: 'c/5/x2', voice: 2 },
  closedhihat:    { key: 'g/5/x2', voice: 1 },
  openhihat:      { key: 'g/5/x3', voice: 1 },
  halfopenhihat:  { key: 'g/5/x2', voice: 1 },
  ridecymbal:     { key: 'f/5/x2', voice: 1 },
  ridebell:       { key: 'f/5/d2', voice: 1 },
  crashcymbal:    { key: 'a/5/x2', voice: 1 },
  crashcymbalb:   { key: 'a/5/x2', voice: 1 },
  splashcymbal:   { key: 'a/5/x2', voice: 1 },
  chinesecymbal:  { key: 'a/5/x2', voice: 1 },
  cowbell:        { key: 'd/5/t2', voice: 1 },
  tambourine:     { key: 'b/5/x3', voice: 1 },
  vibraslap:      { key: 'b/5/x3', voice: 1 },
};

// Plain-language names for the drum key shown at the bottom of each score.
// Pieces that share the same notehead+position are grouped into one entry.
const PIECE_LABEL = {
  closedhihat:  'Hi-hat (closed)', openhihat: 'Hi-hat (open)',
  halfopenhihat:'Hi-hat (half-open)', pedalhihat: 'Hi-hat (foot)',
  ridecymbal:   'Ride', ridebell: 'Ride bell',
  crashcymbal:  'Crash', crashcymbalb: 'Crash',
  splashcymbal: 'Splash', chinesecymbal: 'China',
  cowbell:      'Cowbell', tambourine: 'Tambourine', vibraslap: 'Vibraslap',
  hightom:      'High tom', lowtom: 'Mid tom', tommh: 'Mid tom',
  highfloortom: 'Floor tom (high)', lowfloortom: 'Floor tom (low)',
  acousticsnare:'Snare', sidestick: 'Cross-stick', bassdrum: 'Bass drum (kick)',
};

// Fraction (of whole-note) → [vexflow duration string, dot count].
// Mirrors emitter._DURS so we accept the same set the LilyPond path emits.
const DUR_TABLE = [
  [[1, 1],  'w',   0],
  [[7, 8],  'h',   2],
  [[3, 4],  'h',   1],
  [[1, 2],  'h',   0],
  [[7, 16], 'q',   2],
  [[3, 8],  'q',   1],
  [[1, 4],  'q',   0],
  [[7, 32], '8',   2],
  [[3, 16], '8',   1],
  [[1, 8],  '8',   0],
  [[3, 32], '16',  1],
  [[1, 16], '16',  0],
  [[3, 64], '32',  1],
  [[1, 32], '32',  0],
  [[1, 64], '64',  0],
];

// Fraction helpers — IR stores fractions as [num, den] arrays.
const gcd = (a, b) => b ? gcd(b, a % b) : a;
const reduce = (n, d) => { const g = gcd(Math.abs(n), Math.abs(d)) || 1; return [n / g, d / g]; };
const fEq  = (a, b) => a[0] * b[1] === b[0] * a[1];
const fLT  = (a, b) => a[0] * b[1] <  b[0] * a[1];
const fLE  = (a, b) => a[0] * b[1] <= b[0] * a[1];
const fSub = (a, b) => reduce(a[0] * b[1] - b[0] * a[1], a[1] * b[1]);
const fAdd = (a, b) => reduce(a[0] * b[1] + b[0] * a[1], a[1] * b[1]);
const fMul = (a, b) => reduce(a[0] * b[0], a[1] * b[1]);

function lookupDur(frac) {
  for (const [f, vd, dots] of DUR_TABLE) {
    if (fEq(frac, f)) return [vd, dots];
  }
  return null;
}

// Greedy split of an arbitrary fraction into rest tokens that VexFlow can draw.
function fillRests(remaining) {
  const out = [];
  let rem = remaining;
  for (const [f, vd, dots] of DUR_TABLE) {
    while (fLE(f, rem)) {
      out.push([vd, dots]);
      rem = fSub(rem, f);
      if (rem[0] === 0) return out;
    }
  }
  return out;
}

// Pitch ordering so chord noteheads stack low→high and parenthesis/ghost
// modifier indices line up with the keys array we pass to StaveNote.
const STEP = { c: 0, d: 1, e: 2, f: 3, g: 4, a: 5, b: 6 };
function keyVal(key) {
  const [step, oct] = key.split('/');
  return parseInt(oct, 10) * 7 + (STEP[step[0]] || 0);
}

// Collapse one event's DrumNotes into a sorted, de-duplicated chord. Returns
// [{ key, dn }] low→high; identical noteheads (same staff position) are merged.
function chordFromNotes(notes) {
  const seen = new Set();
  const out = [];
  for (const dn of notes) {
    const key = (DRUM_MAP[dn.lily] || { key: 'b/4' }).key;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, dn });
  }
  out.sort((a, b) => keyVal(a.key) - keyVal(b.key));
  return out;
}

// Largest standard duration ≤ gap (used when gap isn't itself standard).
function largestDurLE(gap) {
  for (const [f, vd, dots] of DUR_TABLE) {
    if (fLE(f, gap)) return [f, vd, dots];
  }
  return null;
}

// Build VexFlow StaveNotes for one measure as a SINGLE voice, all stems down —
// the way Songsterr engraves drums. Every event becomes one chord (cymbals high
// + kick/snare low) so beams sit on one flat line at the bottom.
//
// Drums are instantaneous, so we stretch each event's notated duration to fill
// the gap to the next event. That collapses Songsterr's noisy "8th + 8th rest"
// tick-grid into clean quarter/8th hits. Trade-off: lose the IR's notated
// duration, but for drums that's purely cosmetic.
//
// Each returned StaveNote is tagged with `__accent` (0/1/2) so the row renderer
// can draw accent marks in a single uniform band above the staff.
// Returns { tickables: [StaveNote...], tuplets: [{notes, num_notes, notes_occupied,
// bracketed}] }. Tuplets are kept out of the stretch model: their members render
// at the written duration (actual × N/M, mirroring emitter.py's `\tuplet N/M`)
// and are wrapped in a VF.Tuplet so VexFlow draws the bracket/"3" and reduces the
// spacing. Everything else still stretches to the next event to collapse the
// tick-grid rest noise into clean hits.
// `vopt` (two-voice "feet down" engraving, score.feet_down): build ONE voice of the bar.
//   keep(dn)  → which drum notes belong to this voice (others are dropped; an event left
//               empty becomes a rest, except tuplet members which keep their slot)
//   stem      → +1 / -1 forced stem direction
//   capQuarter→ note values never longer than a quarter (kick on 1 reads as a quarter +
//               rest, not a half note); hideRests → the voice's rests are invisible.
// Feet voice: a note lasts at most to the end of its own beat (a kick on 1 = quarter,
// a kick on "3" + "3 &" = two 8ths beamed together), the rest of the beat is silent.
function capToBeat(rel) {
  const x = rel[0] * 16 / rel[1];                     // position in 16ths
  const r = Math.round(x);
  if (Math.abs(x - r) > 1e-6) {                       // off the 16th grid (tuplets): to the beat end
    const q = Math.floor(rel[0] * 4 / rel[1] + 1e-9);
    return fSub([q + 1, 4], rel);
  }
  const k = ((r % 4) + 4) % 4;
  return k === 0 ? [1, 4] : (k === 2 ? [1, 8] : [1, 16]);
}
function buildMeasureTickables(measure, vopt) {
  if (vopt && vopt.keep && !(measure.simile || measure.blank || measure.rest || measure.ghost || measure.multirest || measure.multirest_skip)) {
    measure = Object.assign({}, measure, {
      events: (measure.events || []).map(ev => Object.assign({}, ev, { notes: (ev.notes || []).filter(vopt.keep) })),
    });
  }
  const mPos = measure.position;

  // Simile bar ("play the previous bar again"). The book engraving for a steady
  // groove: write the pattern once, then mark the repeats with % instead of
  // re-printing every notehead. We still need a tickable so the bar reserves its
  // width and the formatter is happy — an invisible whole rest does that, and
  // renderRow paints the % glyph over the top.
  //
  // A `blank` bar takes the same empty-but-sized path and draws NOTHING at all:
  // ruled staff, barlines, bar number, and open space. That is a WORKSHEET bar —
  // the chart says a bar happens here and deliberately leaves what to play to the
  // player (or, on a lesson chart, to the teacher's pencil).
  //
  // A `rest` bar is the same path with the whole rest VISIBLE: a written bar of
  // silence (the drummer lays out — e.g. the call bars of a stop-time head).
  // A `ghost` bar takes this path too, but renderRow draws nothing for it — it only
  // reserves width (see renderRow).
  if (measure.simile || measure.blank || measure.rest || measure.ghost || measure.multirest || measure.multirest_skip) {
    const r = new VF.StaveNote({ keys: ['b/4'], duration: 'wr', align_center: !!measure.rest });
    if (!measure.rest) r.setStyle({ fillStyle: 'transparent', strokeStyle: 'transparent' });
    r.__accent = 0;
    return { tickables: [r], tuplets: [] };
  }

  // Partition events: tuplet members (grouped by tuplet_group, rests kept — they
  // fill the bracket) vs plain note events (stretched).
  const groups = new Map();   // gid -> { members:[{rel,ev}], n, m }
  const plain = [];           // [{rel, notes}]
  for (const ev of measure.events) {
    const rel = fSub(ev.position, mPos);
    if (ev.tuplet_group != null) {
      let g = groups.get(ev.tuplet_group);
      if (!g) { g = { members: [], n: ev.tuplet_n, m: ev.tuplet_m }; groups.set(ev.tuplet_group, g); }
      g.members.push({ rel, ev });
    } else if (ev.notes && ev.notes.length) {
      plain.push({ rel, notes: ev.notes, exact: ev.no_stretch ? ev.duration : (vopt && vopt.capQuarter ? capToBeat(rel) : null) });
    }
  }
  if (plain.length === 0 && groups.size === 0) return { tickables: [], tuplets: [] };

  // One timeline anchor per plain note (instantaneous) and per tuplet group
  // (spans its summed actual duration). Sorted, they drive the stretch walk.
  const anchors = plain.map(p => ({ kind: 'note', rel: p.rel, notes: p.notes, exact: p.exact }));
  for (const [gid, g] of groups) {
    g.members.sort((a, b) => a.rel[0] * b.rel[1] - b.rel[0] * a.rel[1]);
    let dur = [0, 1];
    for (const mem of g.members) dur = fAdd(dur, mem.ev.duration);
    anchors.push({ kind: 'tuplet', rel: g.members[0].rel, dur, gid, group: g });
  }
  anchors.sort((a, b) => a.rel[0] * b.rel[1] - b.rel[0] * a.rel[1]);

  const tokens = [];
  let cursor = [0, 1];
  if (fLT(cursor, anchors[0].rel)) {
    for (const [vd, d] of fillRests(fSub(anchors[0].rel, cursor))) tokens.push({ type: 'rest', dur: vd, dots: d });
    cursor = anchors[0].rel;
  }

  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    const nextPos = (i + 1 < anchors.length) ? anchors[i + 1].rel : measure.duration;

    if (a.kind === 'tuplet') {
      const g = a.group;
      for (const mem of g.members) {
        const written = fMul(mem.ev.duration, [g.n, g.m]);   // displayed note value
        let vd, dots;
        const ld = lookupDur(written);
        if (ld) { vd = ld[0]; dots = ld[1]; }
        else { const fb = largestDurLE(written); if (!fb) continue; vd = fb[1]; dots = fb[2]; }
        const hasNotes = mem.ev.notes && mem.ev.notes.length;
        tokens.push({
          type: hasNotes ? 'note' : 'rest',
          dur: vd, dots,
          notes: hasNotes ? mem.ev.notes : null,
          relpos: mem.rel,
          tupId: a.gid,
        });
      }
      cursor = fAdd(a.rel, a.dur);
      if (fLT(cursor, nextPos)) {
        for (const [rd, rdots] of fillRests(fSub(nextPos, cursor))) tokens.push({ type: 'rest', dur: rd, dots: rdots });
        cursor = nextPos;
      }
      continue;
    }

    // Plain note: stretch to the next anchor — unless the event opts out with
    // `no_stretch` (a short band hit followed by written rests: 8th + half rest
    // reads as "hit and stop", a half note would read as "let it ring").
    let gap = fSub(nextPos, a.rel);
    if (a.exact && fLT(a.exact, gap)) {
      const ld = lookupDur(a.exact);
      if (ld) {
        tokens.push({ type: 'note', dur: ld[0], dots: ld[1], notes: a.notes, relpos: a.rel });
        cursor = fAdd(a.rel, a.exact);
        for (const [rd, rdots] of fillRests(fSub(nextPos, cursor))) tokens.push({ type: 'rest', dur: rd, dots: rdots });
        cursor = nextPos;
        continue;
      }
    }
    const exact = lookupDur(gap);
    if (exact) {
      tokens.push({ type: 'note', dur: exact[0], dots: exact[1], notes: a.notes, relpos: a.rel });
      cursor = nextPos;
      continue;
    }
    const fallback = largestDurLE(gap);
    if (!fallback) { cursor = nextPos; continue; }
    const [f, vd, dots] = fallback;
    tokens.push({ type: 'note', dur: vd, dots, notes: a.notes, relpos: a.rel });
    cursor = fAdd(a.rel, f);
    if (fLT(cursor, nextPos)) {
      for (const [rd, rdots] of fillRests(fSub(nextPos, cursor))) tokens.push({ type: 'rest', dur: rd, dots: rdots });
      cursor = nextPos;
    }
  }

  // Materialize tokens → StaveNotes, bucketing tuplet members in order.
  const tickables = [];
  const buckets = new Map();   // tupId -> [StaveNote...]
  for (const t of tokens) {
    let n;
    if (t.type === 'rest') {
      // `dots` in the struct: VexFlow only counts a dot's ticks when given at construction
      // (Dot.buildAndAttach is visual only). Without it a dotted rest was short and every
      // later note of the voice slid earlier (WoM bar 47 feet line, 2026-12-29).
      // score.print_rest_glyph: rests grown with the taller print staff (VexFlow's default
      // size looks skinny there).
      const rg = IS_PRINT && window.SCORE && window.SCORE.print_rest_glyph;
      n = new VF.StaveNote(Object.assign({ keys: ['b/4'], duration: t.dur + 'r', dots: t.dots || 0 },
        rg ? { glyph_font_scale: rg } : {}));
      for (let k = 0; k < t.dots; k++) VF.Dot.buildAndAttach([n], { all: true });
      n.__accent = 0;
      if ((vopt && vopt.hideRests) || measure.fill_slot) n.setStyle({ fillStyle: 'transparent', strokeStyle: 'transparent' });
    } else {
      const chord = chordFromNotes(t.notes);
      // Open hi-hat: plain ✕ head + a small circle above (drawOpenMarks) — the drum-book
      // standard; the old ⊗ head was easy to miss in print (Pawel, 2026-12-29).
      const keys = chord.map(c => c.dn.lily === 'openhihat' ? c.key.replace('/x3', '/x2') : c.key);
      // Stem direction. Single-voice default: always down. In split-stem (jazz)
      // mode an event goes stem-up if it carries ANY cymbal-voice piece, so the
      // ride line floats above and the kit hangs below.
      // A drum note may opt into the up voice (`stem_up`) so it beams with the
      // cymbal line — e.g. a tom on "+ of 4" answering the ride on 4.
      const hasCymbal = t.notes.some(dn => (DRUM_MAP[dn.lily] || {}).voice === 1 || dn.stem_up);
      const stemDir = (vopt && vopt.stem) ? vopt.stem : ((SPLIT_STEMS && hasCymbal) ? 1 : -1);
      n = new VF.StaveNote({ keys, duration: t.dur, dots: t.dots || 0, stem_direction: stemDir });
      n.__stemUp = stemDir === 1;
      for (let k = 0; k < t.dots; k++) VF.Dot.buildAndAttach([n], { all: true });

      // Ghost notes: render the notehead in grey instead of parenthesising it —
      // "quieter = fainter", and far more compact than ( ) in dense 16th runs.
      // accent = strongest in the chord (drawn later as a uniform top band).
      let maxAccent = 0;
      chord.forEach((c, j) => {
        if (c.dn.ghost) n.setKeyStyle(j, { fillStyle: GHOST_COLOR, strokeStyle: GHOST_COLOR });
        if (c.dn.accent > maxAccent) maxAccent = c.dn.accent;
      });
      n.__accent = maxAccent;
      n.__open = t.notes.some(dn => dn.lily === 'openhihat');
      // Buzz roll: a note flagged `buzz` gets a "z" through its stem (drawBuzzMarks).
      n.__buzz = t.notes.some(dn => dn.buzz);
      // Single-stroke roll: a note flagged `roll` gets three tremolo slashes on its stem.
      n.__roll = t.notes.some(dn => dn.roll);
      n.__posf = t.relpos[0] / t.relpos[1];
      n.__abspos = mPos[0] / mPos[1] + n.__posf;

      // Tie start: a note flagged dn.tie (overlay `tie` op) opens an arc forward to
      // the next event carrying the same staff key — a let-ring cymbal whose second
      // hit isn't re-struck. Record the key(s); renderRow draws the StaveTie once the
      // whole row is laid out (the partner may be in the next bar of the same row).
      const tieKeys = chord.filter(c => c.dn.tie).map(c => c.key);
      if (tieKeys.length) n.__tieStartKeys = tieKeys;

      // Flam: a small grace notehead just before the main hit, on the flammed
      // note's own staff line (the drum flam — one grace note, no slash/slur).
      // Set by the overlay engine's `flam` op (dn.flam). Stem up so the tiny note
      // reads as an ornament distinct from the stems-down main voice.
      const flamKeys = chord.filter(c => c.dn.flam).map(c => c.key);
      if (flamKeys.length) {
        try {
          const graces = flamKeys.map(k => {
            const g = new VF.GraceNote({ keys: [k], duration: '8', slash: false, stem_direction: 1 });
            if (g.render_options) g.render_options.glyph_font_scale = GLYPH_SCALE * 0.66;
            return g;
          });
          n.addModifier(new VF.GraceNoteGroup(graces, false), 0);   // false = no slur
        } catch (e) { console.warn('flam attach failed m', measure.index, e); }
      }
    }
    // Notehead glyph size (screen default 39; print 45 so the thin ✕ closed-hi-hat
    // reads). Set before formatting so the spacing accounts for the larger heads.
    if (n.render_options) n.render_options.glyph_font_scale = GLYPH_SCALE;
    tickables.push(n);
    if (t.tupId != null) {
      n.__tuplet = true;   // beamed as its own group, excluded from the general beamer
      if (!buckets.has(t.tupId)) buckets.set(t.tupId, []);
      buckets.get(t.tupId).push(n);
    }
  }

  // A tuplet's bracket shows only when its notes can't be beamed (quarter or
  // longer); beamed 8th/16th triplets just carry the "3", like Songsterr.
  const beamable = new Set(['8', '16', '32', '64']);
  const tuplets = [];
  for (const [gid, notes] of buckets) {
    const g = groups.get(gid);
    const bracketed = notes.some(n => !beamable.has(n.getDuration && n.getDuration()));
    tuplets.push({ notes, num_notes: g.n, notes_occupied: g.m, bracketed });
  }
  return { tickables, tuplets };
}

// GuitarNotes → VexFlow TabNote positions. Our `string` is 0-based with 0 =
// highest-pitched string (top tab line); VexFlow's `str` is 1-based from the
// top, so str = string + 1. A dead/muted note prints an × instead of a fret.
// De-duplicated per string (a chord can't sound two frets on one string).
function tabPositions(notes) {
  const seen = new Set();
  const out = [];
  for (const gn of notes) {
    const str = (gn.string | 0) + 1;
    if (seen.has(str)) continue;
    seen.add(str);
    // Dead note → ×; natural/artificial harmonic → fret in angle brackets ⟨5⟩
    // (the standard tab convention), else the plain fret number.
    let fret = gn.fret;
    if (gn.dead) fret = 'X';
    else if (gn.harmonic) fret = '⟨' + gn.fret + '⟩';
    out.push({ str, fret, __gn: gn });
  }
  out.sort((a, b) => a.str - b.str);
  return out;
}

// A VF.Bend from Songsterr's bend object {tone, points}. tone is the peak in
// Songsterr units (50 = half step, 100 = whole). We label the amount; the
// constructor signature varies by VexFlow build, so try object then string form.
function makeBend(bend) {
  const tone = (bend && bend.tone) || 0;
  const text = tone >= 100 ? 'full' : tone >= 75 ? '¾' : tone >= 50 ? '½' : '¼';
  // This VexFlow build's Bend takes a STRING (passing an object renders the
  // literal "[object Object]"). A bend whose points return toward 0 is a
  // bend-and-release, so flag the release form.
  const pts = (bend && bend.points) || [];
  const release = pts.length > 2 && pts[pts.length - 1].tone < (bend.tone || 0);
  try { return new VF.Bend(text, release); } catch (e) { return null; }
}

// Build VexFlow TabNotes for one measure. Unlike drums (instantaneous hits that
// stretch to the next event), a guitar/bass note's NOTATED duration is musically
// real, so we render each event at its own duration and fill the remaining time
// with (invisible) rests — the proportional spacer + moving cursor convey the
// rhythm. Rests are VF.GhostNote: they occupy the right tick width (so spacing and
// the per-barline cursor anchors stay correct) but draw nothing, keeping the tab
// clean. Tuplet members render at their written value (actual × N/M), same as the
// drum path. Returns { tickables, tuplets } in the same shape buildMeasure expects.
function buildTabMeasureTickables(measure) {
  const mPos = measure.position;

  const groups = new Map();   // gid -> { members:[{rel,ev}], n, m }
  const plain = [];           // {rel, ev} — note OR rest events, in order
  for (const ev of measure.events) {
    const rel = fSub(ev.position, mPos);
    if (ev.tuplet_group != null) {
      let g = groups.get(ev.tuplet_group);
      if (!g) { g = { members: [], n: ev.tuplet_n, m: ev.tuplet_m }; groups.set(ev.tuplet_group, g); }
      g.members.push({ rel, ev });
    } else {
      plain.push({ rel, ev });
    }
  }

  const anchors = plain.map(p => ({ kind: 'plain', rel: p.rel, ev: p.ev }));
  for (const [gid, g] of groups) {
    g.members.sort((a, b) => a.rel[0] * b.rel[1] - b.rel[0] * a.rel[1]);
    anchors.push({ kind: 'tuplet', rel: g.members[0].rel, gid, group: g });
  }
  anchors.sort((a, b) => a.rel[0] * b.rel[1] - b.rel[0] * a.rel[1]);

  const tokens = [];
  let cursor = [0, 1];
  if (anchors.length && fLT(cursor, anchors[0].rel)) {
    for (const [vd, d] of fillRests(fSub(anchors[0].rel, cursor))) tokens.push({ type: 'rest', dur: vd, dots: d });
    cursor = anchors[0].rel;
  }

  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    if (a.kind === 'tuplet') {
      const g = a.group;
      for (const mem of g.members) {
        const written = fMul(mem.ev.duration, [g.n, g.m]);
        let vd, dots;
        const ld = lookupDur(written);
        if (ld) { vd = ld[0]; dots = ld[1]; }
        else { const fb = largestDurLE(written); if (!fb) continue; vd = fb[1]; dots = fb[2]; }
        const has = mem.ev.notes && mem.ev.notes.length;
        tokens.push({ type: has ? 'note' : 'rest', dur: vd, dots,
                      notes: has ? mem.ev.notes : null, relpos: mem.rel, tupId: a.gid,
                      chord: mem.ev.chord, pm: mem.ev.palm_mute });
      }
      let dur = [0, 1];
      for (const mem of g.members) dur = fAdd(dur, mem.ev.duration);
      cursor = fAdd(a.rel, dur);
      continue;
    }
    const ev = a.ev;
    const has = ev.notes && ev.notes.length;
    let vd, dots;
    const ld = lookupDur(ev.duration);
    if (ld) { vd = ld[0]; dots = ld[1]; }
    else { const fb = largestDurLE(ev.duration); if (!fb) { cursor = fAdd(a.rel, ev.duration); continue; } vd = fb[1]; dots = fb[2]; }
    tokens.push({ type: has ? 'note' : 'rest', dur: vd, dots, notes: has ? ev.notes : null,
                  relpos: a.rel, chord: ev.chord, pm: ev.palm_mute });
    cursor = fAdd(a.rel, ev.duration);
  }
  if (fLT(cursor, measure.duration)) {
    for (const [vd, d] of fillRests(fSub(measure.duration, cursor))) tokens.push({ type: 'rest', dur: vd, dots: d });
  }

  const tickables = [];
  const buckets = new Map();
  for (const t of tokens) {
    let n;
    if (t.type === 'rest') {
      n = new VF.GhostNote({ duration: t.dur });   // occupies ticks, draws nothing
      n.__isRest = true;
    } else {
      // draw_stem (2nd arg) renders a downward stem + flag below the tab so the
      // note VALUE reads at a glance — the Songsterr look. Beamed runs replace the
      // flags with beams (renderRow). draw_dots shows the augmentation dot.
      const positions = tabPositions(t.notes);
      n = new VF.TabNote({ positions, duration: t.dur, dots: t.dots || 0 }, true);
      if (n.render_options) { n.render_options.draw_stem = true; n.render_options.draw_dots = true; }
      if (n.setStemDirection) n.setStemDirection(-1);   // stem hangs BELOW the tab
      for (let k = 0; k < t.dots; k++) VF.Dot.buildAndAttach([n], { all: true });
      n.__posf = t.relpos[0] / t.relpos[1];
      n.__abspos = mPos[0] / mPos[1] + n.__posf;
      // Two-digit frets (10+) are ~twice as wide; flag so the bar floor reserves room.
      n.__wide = positions.some(p => String(p.fret).length > 1);
      // Tie support: map each string to its index in this TabNote's positions, and
      // record which strings are tie CONTINUATIONS (gn.tie = held from the previous
      // same-string note). drawTabTies joins them with an arc, like Songsterr.
      n.__strIndex = {};
      n.__fretByStr = {};
      positions.forEach((p, idx) => {
        n.__strIndex[p.str] = idx;
        const f = parseInt(p.__gn && p.__gn.fret, 10);
        n.__fretByStr[p.str] = isNaN(f) ? 0 : f;
      });
      n.__tieStrings = positions.filter(p => p.__gn && p.__gn.tie).map(p => p.str);
      // Forward connectors: a slide / hammer-on-pull-off joins this note to the
      // NEXT note on the same string (drawn at row level once both have x).
      n.__slideStrings = positions.filter(p => p.__gn && p.__gn.slide).map(p => p.str);
      n.__hpStrings = positions.filter(p => p.__gn && p.__gn.hammer).map(p => p.str);
      n.__chord = t.chord || null;     // chord name to draw above the tab
      n.__pm = !!t.pm;                 // palm-mute flag (drives the P.M. dashed line)
      // Per-note modifiers: vibrato (wavy line) and bend (arrow + amount).
      positions.forEach((p, idx) => {
        const gn = p.__gn; if (!gn) return;
        if (gn.vibrato && VF.Vibrato) {
          try { n.addModifier(new VF.Vibrato(), idx); } catch (e) { /* skip */ }
        }
        if (gn.bend && VF.Bend) {
          const bm = makeBend(gn.bend);
          if (bm) { try { n.addModifier(bm, idx); } catch (e) { /* skip */ } }
        }
      });
    }
    tickables.push(n);
    if (t.tupId != null) {
      n.__tuplet = true;
      if (!buckets.has(t.tupId)) buckets.set(t.tupId, []);
      buckets.get(t.tupId).push(n);
    }
  }

  const tuplets = [];
  for (const [gid, notes] of buckets) {
    const g = groups.get(gid);
    tuplets.push({ notes, num_notes: g.n, notes_occupied: g.m, bracketed: true });
  }
  return { tickables, tuplets };
}

const ROW_HEIGHT = 215;
const CAPTION_LOW_DROP = 18;  // extra px under the staff for a `caption_low` bar caption
const ROW_TOP = 55;          // headroom above the stave for section label + accent band
// Measure numbers live in the top annotation band — above EVERY notehead, accent and
// tie — at this fixed rise above the top staff line, the same band as section labels.
// (VexFlow's built-in number sits at notehead height and collides with a downbeat or
// "+ of 4" crash, a beat-1 accent, or a cross-bar tie; this lifts it clear for all songs.)
const MEASURE_NUM_RISE = 42;   // = SECTION_RISE: numbers and section labels share one top line
// Print packs rows closer vertically: the score content only spans ~[ROW_TOP-14 ..
// lyric baseline], so for print we shift it up (smaller top inset) and crop the SVG
// canvas just below the lyric line — cutting the empty headroom that caused the wide
// gaps, without clipping section labels (top) or lyrics/beams (bottom).
const PRINT_ROW_TOP = 2;        // the taller staff already gains label headroom (VexFlow's
                                // internal top padding scales with line spacing), so the row
                                // box only needs a hairline above the section-label line.
const PRINT_ROW_HEIGHT = 188;   // TAB scores only — drum/print rows now size themselves to
                                // their inked height (see printRowHeight in renderScore).
// Print spreads the five staff lines further apart than the screen's 10px. On paper the
// vertical POSITION is what distinguishes kick/snare/tom/cymbal (they share an oval head),
// so wider lanes = faster sight-reading — the honest "a bit larger" lever when 4-bars-fill-
// width fixes the overall scale. Screen keeps VexFlow's default (undefined → 10px).
const PRINT_LINE_SPACING = 14;   // taller drum lanes — the #1 readability lever on paper
                                 // (vertical position is what tells the kit pieces apart).
                                 // Eats the generous inter-row white space, not extra pages;
                                 // capped so the lyric line still fits the row box (≤ height).
const PAGE_WIDTH = 1100;     // fallback width when the container hasn't laid out yet
const MIN_PAGE_WIDTH = 360;  // floor so a tiny window still renders something legible
const CLEF_W = 70;           // width the clef + time signature eat on the first row
// Fixed bars-per-row contract: the song's 4-/8-measure structure is the spine you
// read its form down, so we ALWAYS pack a full BARS_PER_ROW per line and scale the
// engraving down (uniform CSS scale, below) to make them fit — never fewer-to-fit.
const BARS_PER_ROW = 4;      // iPad (either orientation) and print
const NARROW_BARS = 2;       // phones: 2 bars/row still keeps measure pairs together
const NARROW_BP = 700;       // px: container narrower than this is treated as a phone
const SIDE_MARGIN = 10;
const ACCENT_RISE = 26;      // px above the top staff line for the accent band
const BEAM_DROP = 35;        // px below the bottom staff line for the flat beam
// Print sets the staff lines further apart (PRINT_LINE_SPACING), so 35px below the
// bottom line is a bigger gap in staff-space terms than it is on screen — pull the
// beam band in a little. Every px here is a px off EVERY row's height, which is what
// decides how many systems fit a page.
const PRINT_BEAM_DROP = 26;
const beamDrop = () => (IS_PRINT ? PRINT_BEAM_DROP : BEAM_DROP);
const BEAM_RISE = 30;        // px above the top staff line for the split-stem cymbal beam
// Feet-down hands beams: VexFlow lifts a hi-hat group's beam to its stem tips (head in the
// space above the staff + 35 px default stem ≈ 40 px), so snare/tom groups and lone stems
// on the 30 px line sat visibly lower. 40 puts every hands beam/stem on the hi-hat height.
const FEET_BEAM_RISE = 40;
const SECTION_RISE = 42;     // px above the top staff line for the section label
// Under `split_stems` the cymbal voice stems and beams UP, into exactly the band the
// accents live in — a ">" then lands on a beam or a flag and the two smear together.
// So for those scores the whole top stack lifts: accents clear the up-beam, and the
// measure-number / section-label line clears the accents. Rock scores (stems down,
// nothing above the staff but accents) keep the tight original spacing.
const SPLIT_ACCENT_RISE = BEAM_RISE + 16;   // = 46: above the up-beam and its width
const SPLIT_LABEL_RISE = BEAM_RISE + 32;    // = 62: above the lifted accent glyphs
// Set per score by renderScore(); these are the values every draw call reads.
let ACCENT_Y_RISE = ACCENT_RISE;
let LABEL_Y_RISE = SECTION_RISE;
const LYRIC_GAP = 26;        // px below the flat beam for the (flat) lyric baseline
const PRINT_LYRIC_GAP = 16;  // print pulls the lyric line up a touch so the taller staff +
                             // lyrics still fit one row box (keeps the page count steady)
// Second lyric line (lyric.line === 1): the 2nd verse under the 1st, for a chart that
// prints a repeated section once (repeat_start/repeat_end) with both verses' words.
const LYRIC_LINE2_GAP = 16;  // px between the two lyric baselines
let HAS_LYRIC2 = false;      // set per score in renderScore()
// Print: section/bar labels (Fill, Chorus …) sit this much lower, and every row gets this
// much air under its lyrics, so a label reads as belonging to the staff BELOW it — not to
// the previous row's lyrics (Pawel, 2026-11-13).
const PRINT_LABEL_DROP = 8;
const PRINT_ROW_AIR = 10;

// Two palettes. SCREEN is the Songsterr look: note heads the only dark element,
// everything else grey, so on a bright display the eye lands on the notes. PRINT
// is high-contrast and heavier — on paper, in a dim music-room light, the grey
// staff/stems/beams nearly vanish, so for the printout we darken every line, thicken
// the staff/stems/beams, and enlarge+embolden the section labels and lyrics (the text
// a player reads at a glance). The active palette is swapped per render by applyPalette()
// (screen vs. print), so the same draw code serves both. Ghost notes stay clearly
// lighter than the black hits in BOTH palettes.
const SCREEN_PAL = {
  NOTE: '#1a1a1a', GHOST: '#9a9a9a', STAVE: '#b6b6b6', STAVE_LW: 1,
  STEM: '#8c8c8c', STEM_W: 1, BEAM: '#8c8c8c', BEAM_W: 4, ACCENT: '#777', SECTION: '#777',
  NOTE_LW: 1, GLYPH: 39,                            // 39 = VexFlow default notehead scale
  SEC_FONT: ['Georgia', 13, 'normal', 'italic'],   // grey italic, understated on screen
  NUM_FONT: ['Georgia', 11, 'normal'],             // measure numbers: upright, a touch smaller
  LYR_FONT: ['Arial', 9, 'normal'], LYR_COLOR: '#7a7a7a',
};
const PRINT_PAL = {
  NOTE: '#000', GHOST: '#5a5a5a', STAVE: '#202020', STAVE_LW: 1.9,
  STEM: '#141414', STEM_W: 3.4, BEAM: '#141414', BEAM_W: 5.5, ACCENT: '#000', SECTION: '#000',
  NOTE_LW: 1.7, GLYPH: 48,                          // larger noteheads so the thin ✕ (closed hi-hat) reads;
  SEC_FONT: ['Georgia', 17, 'bold'],               // spacing recomputes from the bigger heads, so no collisions
  NUM_FONT: ['Georgia', 13, 'normal'],             // measure numbers: heavier on paper, lighter than a section label
  LYR_FONT: ['Arial', 11, 'bold'], LYR_COLOR: '#000',
};
let NOTE_COLOR, GHOST_COLOR, STAVE_COLOR, STAVE_LINE_WIDTH, STEM_COLOR, STEM_WIDTH,
    BEAM_COLOR, BEAM_WIDTH, ACCENT_COLOR, SECTION_COLOR, NOTE_LINE_WIDTH, GLYPH_SCALE,
    SECTION_FONT, NUM_FONT, LYRIC_FONT, LYRIC_COLOR, IS_PRINT;
function applyPalette(print) {
  const p = print ? PRINT_PAL : SCREEN_PAL;
  NOTE_COLOR = p.NOTE; GHOST_COLOR = p.GHOST; STAVE_COLOR = p.STAVE;
  STAVE_LINE_WIDTH = p.STAVE_LW; STEM_COLOR = p.STEM; STEM_WIDTH = p.STEM_W;
  BEAM_COLOR = p.BEAM; BEAM_WIDTH = p.BEAM_W; ACCENT_COLOR = p.ACCENT;
  SECTION_COLOR = p.SECTION; NOTE_LINE_WIDTH = p.NOTE_LW; GLYPH_SCALE = p.GLYPH;
  // score.print_glyph: bigger noteheads on paper, so a head fills its staff space.
  if (print && window.SCORE && window.SCORE.print_glyph) GLYPH_SCALE = window.SCORE.print_glyph;
  SECTION_FONT = p.SEC_FONT; NUM_FONT = p.NUM_FONT; LYRIC_FONT = p.LYR_FONT; LYRIC_COLOR = p.LYR_COLOR;
  IS_PRINT = !!print;
  // score.print_section_font / print_num_font: bigger section names / bar numbers on paper.
  if (print && window.SCORE && window.SCORE.print_section_font) SECTION_FONT = ['Georgia', window.SCORE.print_section_font, 'bold'];
  if (print && window.SCORE && window.SCORE.print_num_font) NUM_FONT = ['Georgia', window.SCORE.print_num_font, 'normal'];
}
applyPalette(false);   // screen palette is the default until a render says otherwise

function isFirstRow(rowIdx) { return rowIdx === 0; }
function frac(f) { return f[0] / f[1]; }

// Minimum centre-to-centre breathing room between adjacent noteheads, on top of
// their two half-widths — the smallest legible gap. Used by applyProportionalSpacing
// for both the feasibility test and the spacing projection.
const SPACING_PAD = 4;
// A drawn notehead's right edge runs a few px past the tickable's getWidth() (glyph
// overhang beyond the measured box). Added to the right-boundary reservation so a
// note set flush to the bar's right edge still doesn't poke over the barline.
const HEAD_OVERHANG = 6;

// Draw accents as one uniform band above the staff (Songsterr style), instead
// of per-note articulations that bob up and down with the chord height.
function drawAccentBand(ctx, stave, notes) {
  const y = stave.getYForLine(0) - ACCENT_Y_RISE;
  ctx.save();
  ctx.setFont('Arial', 13, 'bold');
  ctx.setFillStyle(ACCENT_COLOR);
  for (const n of notes) {
    if (!n.__accent || (n.isRest && n.isRest())) continue;
    ctx.fillText(n.__accent === 2 ? '^' : '>', n.getNoteHeadBeginX(), y);
  }
  ctx.restore();
}

// Open hi-hat circle: just above the stem tip / beam for an up stem, else above the
// highest notehead. Drawn after the notes so stem extents are known.
function drawOpenMarks(ctx, notes) {
  ctx.save();
  ctx.setStrokeStyle(NOTE_COLOR);
  for (const n of notes) {
    if (!n.__open || (n.isRest && n.isRest())) continue;
    try {
      // Sized from the notehead, so it grows with the print glyph scale.
      const gw = n.getGlyphWidth();
      const r = Math.max(3.6, gw * 0.36);
      ctx.setLineWidth(Math.max(1.6, r * 0.42));
      const x = n.getNoteHeadBeginX() + gw / 2;
      const headTop = Math.min(...n.getYs());
      let y = headTop - r - 7;
      if (n.__stemUp && n.getStemExtents) y = Math.min(y, n.getStemExtents().topY - r - 4);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, 2 * Math.PI, false);
      ctx.stroke();
    } catch (_) { /* no Y-values */ }
  }
  ctx.restore();
}

// Buzz roll ("z" on the stem) and single-stroke roll (3 slashes), drawn after the notes so the stem extents are known.
function drawBuzzMarks(ctx, notes) {
  ctx.save();
  ctx.setFont('Times New Roman', 15, 'italic bold');
  ctx.setFillStyle(NOTE_COLOR);
  for (const n of notes) {
    if (!(n.__buzz || n.__roll) || (n.isRest && n.isRest()) || !n.getStemExtents) continue;
    const { topY, baseY } = n.getStemExtents();
    const sx = n.getStemX();
    if (n.__buzz) {
      ctx.fillText('z', sx - 4, (topY + baseY) / 2 + 5);
      continue;
    }
    // Roll: three short slanted bars on the stem; a stemless (whole) note gets them
    // above its highest notehead instead.
    const stemless = n.getDuration && n.getDuration() === 'w';
    const cx = stemless ? n.getNoteHeadBeginX() + 6 : sx;
    const mid = stemless ? Math.min(...n.getYs()) - 16 : (topY + baseY) / 2;
    for (let k = -1; k <= 1; k++) {
      const y = mid + k * 4.5;
      ctx.beginPath();
      ctx.moveTo(cx - 5, y + 2.5);
      ctx.lineTo(cx + 5, y - 2.5);
      ctx.setLineWidth(2.5);
      ctx.setStrokeStyle(NOTE_COLOR);
      ctx.stroke();
    }
  }
  ctx.restore();
}

// Attach lyric syllables to the notes, BEFORE formatting. We use a VexFlow
// Annotation purely to RESERVE horizontal space: it reserves half the text
// width on each side of the note, so dense syllables push the notes apart
// instead of colliding — the same width-driven spacing Songsterr's renderer
// uses (it measures syllable text and reserves the space). We do NOT let the
// annotation draw, because its vertical position tracks each note's stem/heads
// and the lyrics end up zig-zagging; instead we draw them on one flat baseline
// afterwards (see drawRowLyrics). Each syllable snaps to the nearest note in
// time, kept in order so the line reads left to right.
function attachLyrics(notes, measure, lyrics) {
  if (!lyrics || !lyrics.length) return;
  attachLyricLine(notes, measure, lyrics.filter(l => !l.line), '');
  if (HAS_LYRIC2) attachLyricLine(notes, measure, lyrics.filter(l => l.line === 1), '2');
}

// One lyric line. sfx '' = first line (note.__lyric/__cont), '2' = second line
// (note.__lyric2/__cont2). Both share one width-reserving annotation holding the
// longer of the two texts.
function attachLyricLine(notes, measure, lyrics, sfx) {
  if (!lyrics.length) return;
  const mStart = frac(measure.position);
  const mDur = frac(measure.duration);
  const syl = [];
  for (const ly of lyrics) {
    const rel = frac(ly.pos) - mStart;
    if (rel >= -1e-9 && rel < mDur) syl.push({ rel, text: ly.text, cont: ly.cont });
  }
  if (!syl.length) return;
  syl.sort((a, b) => a.rel - b.rel);

  const cand = notes.filter(n => n.__posf != null && !(n.isRest && n.isRest()));
  if (!cand.length) return;

  let ni = 0;
  for (const s of syl) {
    // Walk forward to the candidate note closest to this syllable's time,
    // never moving backward (monotonic → one syllable per note, in order).
    while (ni + 1 < cand.length &&
           Math.abs(cand[ni + 1].__posf - s.rel) < Math.abs(cand[ni].__posf - s.rel)) {
      ni++;
    }
    const note = cand[ni];
    const key = '__lyric' + sfx, ckey = '__cont' + sfx;
    // Overflow (more syllables than notes): merge onto this note.
    note[key] = note[key] ? note[key] + ' ' + s.text : s.text;
    note[ckey] = s.cont;
    const widest = [note.__lyric || '', note.__lyric2 || ''].sort((a, b) => b.length - a.length)[0];
    if (note.__ann) {
      note.__ann.text = widest;
    } else {
      // Reserve width with the bare syllable; the hyphen is drawn later,
      // centred in the gap to the next syllable (see drawRowLyrics).
      const ann = new VF.Annotation(widest);
      ann.setFont(...LYRIC_FONT);
      note.addModifier(ann, 0);
      note.__ann = ann;
    }
    ni = Math.min(ni + 1, cand.length - 1);
  }
}

// Draw the whole row's lyrics on one flat baseline, each syllable centred under
// its note. Done at row level (not per measure) so a continuing syllable can
// place its hyphen centred in the gap to the NEXT syllable — even across a bar
// line — the way Songsterr does it. `items` is [{x, text, cont}] with absolute x.
function drawRowLyrics(ctx, y, items) {
  if (!items.length) return;
  items.sort((a, b) => a.x - b.x);
  ctx.save();
  ctx.setFont(...LYRIC_FONT);
  ctx.setFillStyle(LYRIC_COLOR);
  const halfDash = ctx.measureText('-').width / 2;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const w = ctx.measureText(it.text).width;
    ctx.fillText(it.text, it.x - w / 2, y);
    if (it.cont && i + 1 < items.length) {
      const next = items[i + 1];
      const rightEdge = it.x + w / 2;
      const leftEdge = next.x - ctx.measureText(next.text).width / 2;
      const hx = (rightEdge + leftEdge) / 2;
      ctx.fillText('-', hx - halfDash, y);
    }
  }
  ctx.restore();
}

// Draw let-ring ties across the whole row. A note tagged __tieStartKeys (set by the
// overlay `tie` op) is joined by an arc to the next note carrying the same staff key,
// even across a bar line. Stems are down, so the arc bows UP, just above the noteheads
// (same for in-bar and cross-bar ties — measure numbers sit in the top band, well clear,
// so a cross-bar tie needs no special lift). Run after every measure in the row is
// formatted+drawn so both endpoints have Ys.
function drawTies(ctx, built) {
  // Flat, time-ordered note list for the row, each tagged with its measure index so
  // a cross-bar tie can lift its arc to clear the second bar's measure number.
  const seq = [];
  for (const b of built) for (const n of b.notes) seq.push({ n, mi: b.m.index });
  ctx.save();
  ctx.setFillStyle(NOTE_COLOR);
  ctx.setStrokeStyle(NOTE_COLOR);
  for (let i = 0; i < seq.length; i++) {
    const fn = seq[i].n;
    if (!fn.__tieStartKeys) continue;
    for (const key of fn.__tieStartKeys) {
      const fi = fn.getKeys().indexOf(key);
      if (fi < 0) continue;
      let partner = null, li = -1;
      for (let j = i + 1; j < seq.length; j++) {
        const c = seq[j].n;
        if (c.isRest && c.isRest()) continue;
        const k = c.getKeys().indexOf(key);
        if (k >= 0) { partner = seq[j]; li = k; break; }
      }
      if (!partner) { console.warn('[tie] no forward partner for', key, 'm' + seq[i].mi); continue; }
      const tie = new VF.StaveTie({
        first_note: fn, last_note: partner.n, first_indices: [fi], last_indices: [li],
      });
      tie.setDirection(-1);   // bow up, opposite the down stems
      try { tie.setContext(ctx).draw(); } catch (e) { console.warn('[tie] draw failed', key, e); }
    }
  }
  ctx.restore();
}

// Chord names (D5, B♭5 …) above the tab, centred on the beat they label. Songsterr
// shows the chord where it CHANGES; we draw each one the score carries.
const CHORD_RISE = 22;   // px above the top tab line
function drawTabChords(ctx, y, items) {
  if (!items.length) return;
  ctx.save();
  ctx.setFont('Georgia', IS_PRINT ? 13 : 12, 'bold');
  ctx.setFillStyle(NOTE_COLOR);
  for (const it of items) {
    const w = ctx.measureText(it.text).width;
    ctx.fillText(it.text, it.x - w / 2, y);
  }
  ctx.restore();
}

// Palm mute: "P.M." then a dashed line spanning each run of palm-muted beats
// (Songsterr's notation for the muted chug). pmFlow is {x, on} per note in row
// order; a run is a maximal block of on=true. Drawn just above the tab.
const PM_RISE = 6;       // px above the top tab line (sits below the chord row)
function drawPalmMute(ctx, y, pmFlow) {
  if (!pmFlow.length) return;
  ctx.save();
  ctx.setFont('Georgia', 11, 'italic');
  ctx.setFillStyle(SECTION_COLOR);
  ctx.setStrokeStyle(SECTION_COLOR);
  ctx.setLineWidth(1);
  // Build the muted runs, then COALESCE runs separated by a short unmuted gap
  // (held/tied beats between chugs) into one span, so a muted phrase reads as a
  // single "P.M. ⋯⋯⋯" line — the way Songsterr shows it — not a stutter of labels.
  const runs = [];
  let s = 0;
  while (s < pmFlow.length) {
    if (!pmFlow[s].on) { s++; continue; }
    let e = s;
    while (e + 1 < pmFlow.length && pmFlow[e + 1].on) e++;
    runs.push([s, e]);
    s = e + 1;
  }
  const GAP = 2;   // bridge up to two unmuted beats between muted ones
  const merged = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && r[0] - last[1] - 1 <= GAP) last[1] = r[1];
    else merged.push(r.slice());
  }

  for (const [a, b] of merged) {
    const x0 = pmFlow[a].x, x1 = pmFlow[b].x;
    ctx.fillText('P.M.', x0 - 8, y);
    // Hand-drawn dashes (VexFlow's SVG context has no setLineDash) from past the
    // label to the run's last muted beat.
    const lineStart = x0 + 22, dy = y - 3;
    for (let dx = lineStart; dx < x1; dx += 6) {
      ctx.beginPath(); ctx.moveTo(dx, dy); ctx.lineTo(Math.min(dx + 3, x1), dy); ctx.stroke();
    }
  }
  ctx.restore();
}

// Draw tab ties across the whole row. A TabNote position flagged gn.tie is a
// CONTINUATION — held from the previous note on the same string, not re-picked —
// so we arc back to that prior same-string note (even across a bar line), the way
// Songsterr connects a held fret. Run after every measure in the row is drawn so
// both endpoints have x positions.
function drawTabTies(ctx, built) {
  const seq = [];
  for (const b of built) for (const n of b.notes) seq.push(n);
  ctx.save();
  ctx.setStrokeStyle(NOTE_COLOR);
  ctx.setFillStyle(NOTE_COLOR);
  for (let i = 0; i < seq.length; i++) {
    const cont = seq[i];
    if (!cont.__tieStrings || !cont.__tieStrings.length) continue;
    for (const str of cont.__tieStrings) {
      // The held note is the nearest earlier note that played this string.
      let prev = null;
      for (let j = i - 1; j >= 0; j--) {
        if (seq[j].__isRest) continue;
        if (seq[j].__strIndex && str in seq[j].__strIndex) { prev = seq[j]; break; }
        if (seq[j].__strIndex) break;   // a note that doesn't use this string interrupts the hold
      }
      if (!prev) continue;
      try {
        new VF.TabTie({
          first_note: prev, last_note: cont,
          first_indices: [prev.__strIndex[str]], last_indices: [cont.__strIndex[str]],
        }).setContext(ctx).draw();
      } catch (e) { console.warn('[tabtie] draw failed str', str, e); }
    }
  }
  ctx.restore();
}

// Forward connectors for tab: a slide joins a note to the next note on the same
// string with a diagonal VF.TabSlide; a hammer-on/pull-off (hp) joins them with a
// slur arc (a TabTie reads as the slur). Both target the immediately-following
// note when it shares the string — the legato run's adjacent member.
function _nextTabNote(seq, i) {
  for (let j = i + 1; j < seq.length; j++) {
    if (!seq[j].__isRest && seq[j].__strIndex) return seq[j];
  }
  return null;
}
function drawTabConnectors(ctx, built) {
  const seq = [];
  for (const b of built) for (const n of b.notes) seq.push(n);
  ctx.save();
  ctx.setStrokeStyle(NOTE_COLOR);
  ctx.setFillStyle(NOTE_COLOR);
  for (let i = 0; i < seq.length; i++) {
    const cur = seq[i];
    const nxt = (cur.__slideStrings && cur.__slideStrings.length) ||
                (cur.__hpStrings && cur.__hpStrings.length) ? _nextTabNote(seq, i) : null;
    if (!nxt) continue;
    for (const str of (cur.__slideStrings || [])) {
      if (!(str in nxt.__strIndex)) continue;
      const up = (nxt.__fretByStr[str] || 0) >= (cur.__fretByStr[str] || 0);
      try {
        new VF.TabSlide({
          first_note: cur, last_note: nxt,
          first_indices: [cur.__strIndex[str]], last_indices: [nxt.__strIndex[str]],
        }, up ? VF.TabSlide.SLIDE_UP : VF.TabSlide.SLIDE_DOWN).setContext(ctx).draw();
      } catch (e) { console.warn('[tabslide] str', str, e); }
    }
    for (const str of (cur.__hpStrings || [])) {
      if (!(str in nxt.__strIndex)) continue;
      try {
        new VF.TabTie({
          first_note: cur, last_note: nxt,
          first_indices: [cur.__strIndex[str]], last_indices: [nxt.__strIndex[str]],
        }).setContext(ctx).draw();
      } catch (e) { console.warn('[tabhp] str', str, e); }
    }
  }
  ctx.restore();
}

// Build one measure's renderables once (tickables, voice, tuplets, min width).
// Pulled out of renderRow so the score can be measured for line-breaking before
// any row is laid out. Tuplet objects are created here (not at draw time) so
// VF.Tuplet's tick reduction is already in effect for the width precalc.
// Feet-down engraving (score.feet_down): hands (cymbals, snare, toms) stems UP,
// feet (kick, hi-hat pedal) stems DOWN, as two real voices — the drum-book standard.
const FEET_PIECES = new Set(['bassdrum', 'acousticbassdrum', 'pedalhihat']);
const HANDS_VOICE = { keep: dn => !FEET_PIECES.has(dn.lily), stem: 1 };
const FEET_VOICE  = { keep: dn => FEET_PIECES.has(dn.lily), stem: -1, capQuarter: true, hideRests: true };
// `hit` bars (band hits): the hands note is a short stemmed hit too, matching the kick.
const HIT_HANDS_VOICE = Object.assign({}, HANDS_VOICE, { capQuarter: true, hideRests: true });

function buildMeasure(m, lyrics) {
  let { tickables: notes, tuplets: tupletSpecs } =
    IS_TAB ? buildTabMeasureTickables(m) : (FEET_DOWN ? buildMeasureTickables(m, m.hit ? HIT_HANDS_VOICE : HANDS_VOICE) : buildMeasureTickables(m));
  let notes2 = [], voice2 = null;
  if (FEET_DOWN && !IS_TAB) {
    const f = buildMeasureTickables(m, FEET_VOICE);
    if (f.tickables.some(n => !(n.isRest && n.isRest()))) {
      notes2 = f.tickables;
      // Feet tuplets keep the feet's triplet timing but are NOT drawn: the hands' bracket
      // already shows the "3" (else a second "3" prints — jazz triplet run, 2026-12-30).
      tupletSpecs = tupletSpecs.concat(f.tuplets.map(t => Object.assign({}, t, { silent: true })));
      // A bar with feet only still needs a (silent) hands voice to carry the bar.
      if (!notes.length) notes = buildMeasureTickables(Object.assign({}, m, { blank: true })).tickables;
    }
  }
  let voice = null, minW = 40;
  const tuplets = [];
  if (notes.length) {
    // Attach lyrics first so their width feeds into the min-width estimate —
    // lyric-heavy bars then get proportionally wider, like Songsterr.
    attachLyrics(notes, m, lyrics);
    for (const t of tupletSpecs) {
      try {
        const tp = new VF.Tuplet(t.notes, {
          num_notes: t.num_notes, notes_occupied: t.notes_occupied,
          bracketed: t.bracketed, ratioed: false, location: VF.Tuplet.LOCATION_TOP,
        });
        if (t.silent) tp.__silent = true;
        tuplets.push(tp);
      } catch (e) { console.warn('tuplet failed m', m.index, e); }
    }
    voice = new VF.Voice({ num_beats: m.time_sig[0], beat_value: m.time_sig[1] });
    voice.setStrict(false).addTickables(notes);
    if (notes2.length) {
      voice2 = new VF.Voice({ num_beats: m.time_sig[0], beat_value: m.time_sig[1] });
      voice2.setStrict(false).addTickables(notes2);
    }
    try {
      minW = new VF.Formatter().preCalculateMinTotalWidth(voice2 ? [voice, voice2] : [voice]);
    } catch (e) { console.warn('minwidth failed m', m.index, e); }

    // Floor the bar's min width by its note count so a dense run gets room rather
    // than cramming (the packer then takes FEWER bars per row). Sparse bars don't
    // bind the floor and keep the spacious look.
    //   • Drums: ~26px per tickable (a notehead + a 16th run's breathing room).
    //   • Tab: fret NUMBERS are wider than noteheads — a 2/4 bar of 32nd-note frets
    //     (e.g. the Square Hammer intro run "12 10 8 6 4 2 1 0") cram badly at 26.
    //     Reserve ~30px per single-digit fret and ~42px per two-digit one.
    if (IS_TAB) {
      // Per-note reservation: a fret number (wider when 2-digit), plus extra room
      // when the note carries a slide so the diagonal between it and the next fret
      // isn't crushed — the Square Hammer intro is a 32nd-note slide run and was
      // squeezing the slide marks between 12·10·8·6.
      let floor = 0;
      for (const n of notes) {
        if (n.__isRest) { floor += 14; continue; }
        let wnote = n.__wide ? 44 : 32;
        if (n.__slideStrings && n.__slideStrings.length) wnote += 14;
        floor += wnote;
      }
      minW = Math.max(minW, floor);
    } else {
      // score.print_note_floor: tighter per-note floor on paper → the row's internal
      // width shrinks, so the SVG scales up: a bigger staff with the same bars per line.
      const nf = (IS_PRINT && window.SCORE && window.SCORE.print_note_floor) || 26;
      minW = Math.max(minW, notes.length * nf);
    }
    if (STRICT) {
      // Width so the closest pair of onsets (and the last onset vs the bar line)
      // are STRICT_GAP px apart at a time-linear layout.
      let total = 0, acc = 0;
      try { total = voice.getTicksUsed().value(); } catch (_) {}
      if (total) {
        const on = [];
        for (const t of notes) {
          if (!(t.isRest && t.isRest())) on.push(acc / total);
          let tk = 0; try { tk = t.getTicks().value(); } catch (_) {}
          acc += tk;
        }
        let g = 1;
        for (let i = 1; i < on.length; i++) if (on[i] - on[i - 1] > 1e-6) g = Math.min(g, on[i] - on[i - 1]);
        // …and the last note's head (beat-1 lead + half a head) must clear the bar line.
        const tail = on.length ? 1 - on[on.length - 1] : 1;
        minW = Math.max(minW, STRICT_GAP / g, (STRICT_LEAD + 14) / tail);
      }
    }
  }
  // score.print_squeeze (0..1): on paper, ask for less width per bar than VexFlow's
  // generous minimum, so the same bars per line render with a bigger staff.
  if (IS_PRINT && !IS_TAB && window.SCORE && window.SCORE.print_squeeze) {
    const nf = window.SCORE.print_note_floor || 26;
    minW = Math.max(notes.length * nf, 40, minW * window.SCORE.print_squeeze);
  }
  return { m, notes, voice, notes2, voice2, minW, tuplets };
}

// Give each measure its width: the LARGER of its musical-duration share of
// `target` (a 4/4 bar gets twice a 2/4 bar) and its `floor` (min legible width).
// Crucially this does NOT steal from neighbours — a dense bar that needs more
// than its share makes the row EXTEND to the right (up to `cap`, the page width)
// while its equal-duration neighbours keep their fair share. The old water-filling
// version pinned the dense bar and split the *remainder* among the rest, which
// starved a sparse bar sitting next to a ghost-heavy 16th run (Come As You Are
// Refrain: bar 30 collapsed next to bars 29/31). Only if the floors together
// overflow `cap` do we scale everything down to fit.
function allocateWidths(weights, floors, target, cap) {
  const n = weights.length;
  let wsum = 0;
  for (const w of weights) wsum += w;
  const w = new Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) {
    const share = wsum > 0 ? (weights[i] / wsum) * target : target / n;
    w[i] = Math.max(share, floors[i]);
    total += w[i];
  }
  if (cap && total > cap) {
    const k = cap / total;
    for (let i = 0; i < n; i++) w[i] *= k;
  }
  return w;
}

// Re-space one bar's tickables so horizontal position is proportional to musical
// ONSET (quarter ⇒ 2× the room of an eighth; triplet members evenly fill their
// span), then project to honour a minimum centre-to-centre gap so heads, dots
// and reserved lyric widths never collide. Onsets come from cumulative ticks
// (covers notes, rests and tuplets); footprints from each tickable's formatted
// width. We move each tickable's TickContext x, so stems, beams, heads and the
// cursor anchors (read after draw) all follow. Composed with duration-weighted
// bar widths, this makes the cursor's pixel velocity constant within a steady
// bar — the spatial half of "smooth".
// Feet-down bars: the hands are spaced LAST, which moves the shared tick contexts but
// leaves a feet-only onset (a kick on "e"/"a" with no hand note) wherever the feet pass
// (or VexFlow) put it, often under the wrong hand note (WoM bar 47 busy fill,
// 2026-12-29). Place every feet-only context by its onset, linearly between the
// surrounding hands contexts (the bar end past the last one).
function alignSecondVoice(voice, voice2, usable) {
  const onsets = (v) => {
    const out = []; let acc = 0;
    for (const t of v.getTickables()) {
      out.push({ o: acc, tc: t.getTickContext && t.getTickContext() });
      try { acc += t.getTicks().value(); } catch (_) {}
    }
    return { out, total: acc };
  };
  const H = onsets(voice), F = onsets(voice2);
  const hands = H.out.filter(h => h.tc).map(h => ({ o: h.o, x: h.tc.getX(), tc: h.tc }));
  if (!hands.length) return;
  const shared = new Set(hands.map(h => h.tc));
  const endO = Math.max(H.total, F.total);
  for (const f of F.out) {
    if (!f.tc || shared.has(f.tc) || !f.tc.setX) continue;
    let prev = null, next = null;
    for (const h of hands) { if (h.o <= f.o) prev = h; else { next = h; break; } }
    if (!prev) continue;
    const nx = next ? next.x : usable - 4, no = next ? next.o : endO;
    if (no <= prev.o) continue;
    f.tc.setX(prev.x + (f.o - prev.o) / (no - prev.o) * (nx - prev.x));
  }
}

function applyProportionalSpacing(voice, usable, strictMap) {
  const ticks = voice.getTickables();
  // Returns how far (px) the placed notes ended up from their proportional onset
  // positions — Infinity when VexFlow's own layout is kept. The row renderer gives a
  // bar that deviates noticeably per-note cursor anchors, so the cursor still reaches
  // each note exactly when it sounds (e.g. a crammed triplet fill).
  const n = ticks.length;
  if (n < 2 || usable <= 0) return 0;
  let total = 0;
  try { total = voice.getTicksUsed().value(); } catch (_) {}
  if (!total) return 0;

  // half[i] = half the tickable's FULL formatted width (notehead + dots + the lyric/
  // accidental space it reserved) — drives the inter-note min gap, so dense syllables
  // still push heads apart. rightExt[i] = how far the drawn notehead's right edge sits
  // past the tick-context x: a stem-down drum head sits to the RIGHT of the context, so
  // its edge is ~the full width plus a few px of glyph overhang past getWidth(). We
  // reserve that on the boundary caps so no head crosses the barline.
  const ideal = new Array(n), half = new Array(n), rightExt = new Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    ideal[i] = (acc / total) * usable;
    let wd = 12; try { wd = ticks[i].getWidth() || wd; } catch (_) {}
    half[i] = wd / 2;
    rightExt[i] = wd + HEAD_OVERHANG;
    let tk = 0; try { tk = ticks[i].getTicks().value(); } catch (_) {}
    acc += tk;
  }
  if (strictMap) {
    // Time-linear on the row's cursor line: head centre = barline + LEAD + f·W
    // (tick-context x is relative to the stave's note-start x; half[i] ≈ head centre).
    for (let i = 0; i < n; i++) {
      const t = ticks[i];
      const tc = t.getTickContext && t.getTickContext();
      if (!tc || !tc.setX) continue;
      const want = strictMap.offset + (ideal[i] / usable) * strictMap.W;   // head centre, rel. to note-start x
      tc.setX(want - half[i]);
      // Correct by the drawn head's real centre (stem-down drum heads sit right of
      // the tick context), so the note lands exactly on the cursor line.
      try {
        if (t.getNoteHeadBeginX && !(t.isRest && t.isRest())) {
          const c = (t.getNoteHeadBeginX() + t.getNoteHeadEndX()) / 2 - strictMap.noteStartX;
          tc.setX(tc.getX() + (want - c));
        }
      } catch (_) {}
    }
    return 0;
  }
  let PAD = SPACING_PAD;
  const gap = i => half[i] + half[i + 1] + PAD;   // min centre-to-centre

  // Feasibility: can the bar hold every note at its minimum centre-to-centre
  // spacing? Dense 16th runs widened by ghost-note parentheses sometimes can't.
  // If we forced the onset projection anyway, the backward pass below could place
  // a LATER note left of an earlier one — non-monotonic x — which both crams the
  // heads to one side and makes the playback cursor jump backwards. When it won't
  // fit, keep VexFlow's own formatted positions (justified to fill, always
  // monotonic) instead. (Come As You Are bars 27-29/31-32.)
  let need = half[0] + half[n - 1];
  for (let i = 0; i < n - 1; i++) need += gap(i);
  // A MILD shortfall (≤ ~15%) is just generous footprints — a steady 8th groove at
  // 4 bars/row needs ~235px of a ~214px bar. Shrink the min gaps uniformly and keep
  // proportional spacing; VexFlow's justified fallback would jam the last note
  // against the barline (no trailing space after "+ of 4"). Real crams still bail.
  if (need > usable) {
    const k = usable / need;
    if (k < 0.85) return Infinity;
    for (let i = 0; i < n; i++) half[i] *= k;
    PAD *= k;
  }

  // Project the ideal onset positions onto "monotone, ≥ min-gap apart, inside
  // [half[0], usable-half[n-1]]" in ONE forward sweep with a precomputed right cap.
  // M[i] = the latest x[i] may sit while still leaving room for every LATER note at
  // min gap plus the right edge; it steps left by one gap each note. Because the bar
  // passed the feasibility test (need ≤ usable), M[i] is always ≥ the running left
  // bound, so the clamp can't invert. Each x[i] is max(left-bound, ideal) capped at
  // M[i] — so it honours the proportional onset where there's room and compresses to
  // min spacing only inside a dense cluster, and the LAST note's right edge is
  // provably ≤ usable. (The old forward/clamp/back/latch sequence ran the latch AFTER
  // the right clamp, which could shove the tail back across the barline — the 32nd-run
  // overflow in The Man Who Sold The World m2/m3. This construction can't.)
  // Right cap per note: its context may sit at most usable - rightExt[i] so the drawn
  // notehead's right edge lands exactly on (never past) the note-area edge. M steps left
  // by one full gap per note AND is independently capped by each note's own head edge —
  // so no note's head crosses the barline, not just the last. (The 6-11px spill in The
  // Man Who Sold The World m2/m3 was this head-vs-context offset; the spacer ran fine,
  // nothing bailed — capping centres by half left a notehead-half hanging over.)
  const M = new Array(n);
  M[n - 1] = usable - rightExt[n - 1];
  for (let i = n - 2; i >= 0; i--) M[i] = Math.min(M[i + 1] - gap(i), usable - rightExt[i]);
  if (M[0] < half[0]) return Infinity;                        // can't stay monotone — keep VexFlow's layout
  const x = new Array(n);
  let lo = half[0];                                  // left edge / running min from prior note
  for (let i = 0; i < n; i++) {
    x[i] = Math.min(M[i], Math.max(lo, ideal[i]));   // honour onset where it fits; never past the cap
    lo = x[i] + (i + 1 < n ? gap(i) : 0);            // next note must clear this one by ≥ min gap
  }

  let dev = 0;
  for (let i = 0; i < n; i++) {
    const tc = ticks[i].getTickContext && ticks[i].getTickContext();
    if (tc && tc.setX) tc.setX(x[i]);
    dev = Math.max(dev, Math.abs(x[i] - ideal[i]));
  }
  return dev;
}

// Lay out and draw one row of pre-built measures into `container`, sized to
// `pageWidth`. Bar widths are proportional to musical duration (floored at each
// bar's min legible width) and notes are placed proportionally to onset time.
// `fillFrac` (0..1) is how much of the page this row should occupy: a full
// MAX_BARS row of the song's typical meter fills the width; a short section row
// (forced break, or a partial tail) lays out at its natural width, left-aligned,
// like a paragraph's last line — so a lone bar never smears across the screen and
// repeated phrases stack in aligned columns.
function renderRow(built, rowIdx, container, pageWidth, fillFrac, rowHeight, rowTop) {
  rowHeight = rowHeight || ROW_HEIGHT;
  rowTop = rowTop || ROW_TOP;
  const renderer = new VF.Renderer(container, VF.Renderer.Backends.SVG);
  renderer.resize(pageWidth, rowHeight);
  const ctx = renderer.getContext();
  // Every row is rendered at the same internal width `pageWidth` (= the uniform W
  // from renderScore) and a viewBox to match, then `.row svg { width:100% }` scales
  // the whole system DOWN to the container (screen) or page (print). The cursor and
  // its note anchors are both in these viewBox user-units, so they scale together —
  // the bar still lands on the note under any CSS scale.
  const svgEl = container.querySelector('svg');
  if (svgEl) {
    svgEl.setAttribute('viewBox', '0 0 ' + pageWidth + ' ' + rowHeight);
    // VexFlow's resize() writes an inline `style="width:<W>px;height:<H>px"`, which
    // would beat the `.row svg { width:100% }` stylesheet rule and let the row render
    // at full internal width (overflowing the screen). Clear it so the CSS scale wins;
    // the width/height ATTRIBUTES stay to give the browser the aspect ratio.
    svgEl.style.width = '';
    svgEl.style.height = '';
  }

  const clefWidth = isFirstRow(rowIdx) && !NO_CLEF ? CLEF_W : 0;
  const fullAvail = pageWidth - SIDE_MARGIN * 2 - clefWidth;   // hard cap: a row never exceeds the page
  const target = fullAvail * (fillFrac || 1);                 // fillFrac-reduced ideal width
  // Bar widths proportional to musical duration (not content density), floored at
  // each bar's min legible width. A 2/4 bar is then half a 4/4 bar, and the whole
  // row is one linear time→x map (constant cursor velocity within a steady bar).
  // A bar may ask for extra room inside its row (`width_weight`, e.g. 1.5): a crammed
  // triplet fill then gets space for its notes to sit where they sound; the row's
  // other bars give up the difference. Row packing (musical time) is unaffected.
  const weights = built.map(b => (b.m.duration[0] / b.m.duration[1]) * (b.m.width_weight || 1));
  const floors = built.map(b => b.minW);
  const widths = allocateWidths(weights, floors, target, fullAvail);

  const rowLyrics = [];   // {x, text, cont} collected across the row, drawn last
  const rowLyrics2 = [];  // same, second lyric line (2nd verse)
  const rowChords = [];   // {x, text} tab chord names, drawn above the staff
  const pmFlow = [];      // {x, on} per tab note in row order → P.M. dashed spans
  let rowTopLineY = null; // y of the first stave's top line (chord/P.M. placement)
  let baselineY = rowTop;

  // Playback-cursor anchors for this row: {seconds, x} at each notehead, plus a
  // single edge anchor at each END of the row. Interior bar lines deliberately
  // get NO edge anchor — two anchors at the same time (measure i's end and
  // measure i+1's start share a score position) but different x would teleport
  // the bar across the bar-line gap. Instead the bar glides straight from the
  // last note of one bar through the bar line to the first note of the next.
  // One cursor anchor per BARLINE: each bar's downbeat second → its note-start x.
  // (Was one per notehead, which made the cursor accelerate across the trailing-rest
  // + bar-line gap after a bar's last note. Bar widths are ~proportional to duration,
  // so barline anchors give a near-constant-slope ramp = steady cursor speed.)
  const corners = [];
  let rowYTop = null, rowYBottom = null;
  let rowStartPos = null, rowStartX = 0, rowEndPos = 0, rowEndX = 0;

  // Bottom staff line: line 4 for the 5-line drum stave; the lowest tab line
  // (TUNING.length-1) for a tab stave. Used by the shared lyric-baseline / row-
  // box / cursor-height code below so 4- and 6-string tabs size correctly.
  const BOTTOM_LINE = IS_TAB ? (NUM_LINES - 1) : 4;

  let x = SIDE_MARGIN;
  let hairpin = null;   // open crescendo: { endIdx, x0 } (m.cresc_bars)
  for (let i = 0; i < built.length; i++) {
    const { m, notes, voice, tuplets } = built[i];
    const notes2 = built[i].notes2 || [], voice2 = built[i].voice2 || null;
    const allNotes = notes2.length ? notes.concat(notes2) : notes;
    let myWidth = widths[i] + (i === 0 ? clefWidth : 0);
    // Ghost bar: empty space the width of a bar — no staff, number or notes. Used to
    // indent an alternative ending so its bars sit directly under the bars they replace.
    if (m.ghost) { x += myWidth; continue; }
    // Multi-bar rest: bar `multirest: N` draws ONE wide bar spanning itself and the next
    // N-1 bars (`multirest_skip`), with the H-bar and the count over it.
    if (m.multirest_skip) {
      if (SCHED) rowEndPos = m.position[0] / m.position[1] + m.duration[0] / m.duration[1];
      continue;
    }
    if (m.multirest > 1) {
      for (let k = 1; k < m.multirest && i + k < built.length; k++) myWidth += widths[i + k];
    }
    const stave = IS_TAB
      ? new VF.TabStave(x, rowTop, myWidth, { num_lines: NUM_LINES })
      : new VF.Stave(x, rowTop, myWidth,
          IS_PRINT ? { spacing_between_lines_px: PRINT_LINE_SPACING } : undefined);
    // Thin grey staff lines / barlines / clef.
    stave.setStyle({ strokeStyle: STAVE_COLOR, fillStyle: STAVE_COLOR, lineWidth: STAVE_LINE_WIDTH });
    // Repeat barlines (opt-in per measure): a tag or vamp written once.
    if (m.repeat_start) stave.setBegBarType(VF.Barline.type.REPEAT_BEGIN);
    if (m.repeat_end) stave.setEndBarType(VF.Barline.type.REPEAT_END);
    if (i === 0 && isFirstRow(rowIdx)) {
      if (IS_TAB) { if (stave.addTabGlyph) stave.addTabGlyph(); }   // the "TAB" marker
      else if (!NO_CLEF) stave.addClef('percussion');   // clef only; the time signature is drawn ABOVE the staff (below)
    }
    stave.setContext(ctx).draw();
    if (rowTopLineY === null) rowTopLineY = stave.getYForLine(0);
    baselineY = stave.getYForLine(BOTTOM_LINE) + beamDrop() + (IS_PRINT ? PRINT_LYRIC_GAP : LYRIC_GAP);

    // Measure number — hand-drawn in the top annotation band (NOT VexFlow's built-in,
    // which sits at notehead height and collides with a high downbeat/"+ of 4" crash or
    // a cross-bar tie). Centred on the barline, at the section-label height so it clears
    // every notehead, accent and tie. General: applies to every bar of every song.
    let mNumRight = stave.getX();   // right edge of the number, so a same-band section label/time sig clears it
    if (!NO_BAR_NUMBERS && (!BAR_NUMBERS_ROW_START || i === 0)) {
      ctx.save();
      ctx.setFont(...NUM_FONT);
      ctx.setFillStyle(SECTION_COLOR);
      const label = '' + (m.number != null ? m.number : m.index);   // `number`: printed bar number override
      const w = ctx.measureText(label).width;
      // Line-start-only numbers sit flush with the line's start, not centred on the
      // barline, so they never hang off the paper's left edge.
      const nx = BAR_NUMBERS_ROW_START ? stave.getX() : stave.getX() - w / 2;
      ctx.fillText(label, nx, stave.getYForLine(0) - LABEL_Y_RISE);
      mNumRight = nx + w;
      ctx.restore();
    }
    // Where same-band text (section label, time sig) may begin: past the measure number.
    const topBandX = Math.max(stave.getNoteStartX(), mNumRight + 8);

    // Capture the row's outer edges for the two end anchors (left edge of the
    // first stave, right edge of the last). rowEndPos/X are overwritten each
    // measure so they end up holding the last measure's values.
    if (SCHED) {
      const mStart = m.position[0] / m.position[1];
      const mEnd = mStart + m.duration[0] / m.duration[1];
      const x0 = STRICT ? stave.getX() + STRICT_LEAD : stave.getNoteStartX();
      corners.push({ seconds: SCHED.at(mStart), x: x0 });
      if (rowStartPos === null) {
        rowStartPos = mStart;
        rowStartX = x0;
        rowYTop = stave.getYForLine(0) - ACCENT_Y_RISE - 4;
        rowYBottom = stave.getYForLine(BOTTOM_LINE) + beamDrop() + (IS_PRINT ? PRINT_LYRIC_GAP : LYRIC_GAP) + 4;
      }
      rowEndPos = mEnd;
      rowEndX = STRICT ? stave.getX() + stave.getWidth() + STRICT_LEAD : stave.getNoteEndX();
    }

    // Section label (Intro / Verse 1 / Chorus …) drawn by hand for colour control:
    // grey italic, in the top band, starting past the measure number so they never clash.
    // `label` is the same text in the same band but WITHOUT a section's side effects —
    // no forced line break, no entry in the road map. It names a single bar ("Fill",
    // "Solo") inside a section that is already running.
    // score.bold_sections (Satin Doll "My fills", 2026-12-12): section names bold,
    // dark and nudged a little right of the bar number, easier to find at a glance.
    const boldSec = !!(window.SCORE && window.SCORE.bold_sections);
    let topTextX = topBandX + (boldSec ? 6 : 0);
    for (const t of [m.marker, m.label]) {
      if (!t) continue;
      ctx.save();
      ctx.setFont(...(boldSec ? ['Georgia', Math.max(15, SECTION_FONT[1]), 'bold'] : SECTION_FONT));
      ctx.setFillStyle(boldSec ? '#000' : SECTION_COLOR);
      ctx.fillText(t, topTextX, stave.getYForLine(0) - LABEL_Y_RISE);
      topTextX += ctx.measureText(t).width + 12;
      ctx.restore();
    }

    // Chord name over the bar (practice loops with a band: Rock fills, 2027-01-01).
    if (CHORD_BAND && m.chord) {
      ctx.save();
      ctx.setFont('Arial', 20, 'bold');
      ctx.setFillStyle(NOTE_COLOR);
      ctx.fillText(m.chord, stave.getNoteStartX(), stave.getYForLine(0) - LABEL_Y_RISE + CHORD_BAND);
      ctx.restore();
    }

    // Time signature — ALWAYS drawn above the staff, never in it (consistent placement,
    // and an in-staff time sig would reserve note-area width, distorting the duration-
    // proportional spacing and bumping the cursor). The bar WIDTH already encodes the
    // meter (a 2/4 bar is half a 4/4 bar); this names it. Drawn on the song's first bar
    // and again at every meter change, at the section-label height so it clears the notes,
    // the accent band and the measure number; if the bar also carries a section label we
    // place it just after that label so the two never overlap.
    const prevM = measureByIndex(m.index - 1);
    if (!NO_TIME_SIG && (!prevM || prevM.time_sig[0] !== m.time_sig[0] || prevM.time_sig[1] !== m.time_sig[1])) {
      ctx.save();
      const mx = topTextX;   // past the measure number and any section/bar label
      const my = stave.getYForLine(0) - LABEL_Y_RISE;
      ctx.setFont('Georgia', 12, 'normal', 'italic');
      ctx.setFillStyle(SECTION_COLOR);
      ctx.fillText(m.time_sig.join('/'), mx, my);
      ctx.restore();
    }

    // Record this measure's box (barline-to-barline x, staff top/bottom) so the
    // loop's blue repeat signs can be overlaid later without a re-render.
    MEASURE_BOXES.push({
      index: m.index,
      x0: x, x1: x + myWidth,
      svg: svgEl,
      yTop: stave.getYForLine(0),
      yBottom: stave.getYForLine(BOTTOM_LINE),
    });

    // Simile bar: paint the % repeat glyph across the middle of the staff, plus
    // the book's little bar-position counter above it. The bar's only "note" is
    // an invisible whole rest, so nothing else draws here.
    if (m.simile) {
      const cx = x + myWidth / 2;
      const cy = (stave.getYForLine(1) + stave.getYForLine(3)) / 2;
      ctx.save();
      ctx.setFillStyle(NOTE_COLOR);
      ctx.setStrokeStyle(NOTE_COLOR);
      ctx.setLineWidth(3.2);
      ctx.beginPath();
      ctx.moveTo(cx - 8, cy + 10);
      ctx.lineTo(cx + 8, cy - 10);
      ctx.stroke();
      for (const d of [[-7, -6], [7, 6]]) {
        ctx.beginPath();
        ctx.arc(cx + d[0], cy + d[1], 2.1, 0, Math.PI * 2);
        ctx.fill();
      }
      if (m.simile_count) {
        ctx.setFont('Georgia', 11, 'normal', 'italic');
        ctx.setFillStyle(SECTION_COLOR);
        const lbl = '(' + m.simile_count + ')';
        ctx.fillText(lbl, cx - ctx.measureText(lbl).width / 2, stave.getYForLine(0) - 12);
      }
      ctx.restore();
    }

    // Bar caption ("End After Solos", "Fine", …): a road-map instruction set
    // right-aligned under the bar's closing barline. Drawn here rather than via the
    // lyric channel so it reserves no width and leaves the note spacing alone.
    // `caption_low` drops it a line further, clear of a down-stem note (kick with a
    // flag) at the very end of the bar.
    if (m.multirest > 1) {
      const midY = stave.getYForLine(2);
      const x0 = x + myWidth * 0.3, x1 = x + myWidth * 0.7;
      ctx.save();
      ctx.setFillStyle(NOTE_COLOR);
      ctx.setStrokeStyle(NOTE_COLOR);
      ctx.fillRect(x0, midY - 5, x1 - x0, 10);
      ctx.setLineWidth(2);
      ctx.beginPath(); ctx.moveTo(x0, stave.getYForLine(1)); ctx.lineTo(x0, stave.getYForLine(3)); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x1, stave.getYForLine(1)); ctx.lineTo(x1, stave.getYForLine(3)); ctx.stroke();
      ctx.setFont('Georgia', 18, 'bold');
      const lbl = '' + m.multirest;
      ctx.fillText(lbl, (x0 + x1) / 2 - ctx.measureText(lbl).width / 2, stave.getYForLine(0) - 8);
      ctx.restore();
    }

    // Crescendo hairpin under the staff: opens at bar `cresc_bars` and runs N bars.
    if (!IS_TAB && m.cresc_bars) hairpin = { endIdx: m.index + m.cresc_bars - 1, x0: stave.getNoteStartX() };
    if (hairpin && m.index === hairpin.endIdx) {
      const hy = stave.getYForLine(4) + beamDrop() + 18, hh = 7;   // narrow wedge, clear of the feet stems
      const hx1 = stave.getNoteEndX();
      ctx.save();
      ctx.setStrokeStyle(NOTE_COLOR);
      ctx.setLineWidth(2.2);
      ctx.beginPath(); ctx.moveTo(hairpin.x0, hy); ctx.lineTo(hx1, hy - hh); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(hairpin.x0, hy); ctx.lineTo(hx1, hy + hh); ctx.stroke();
      ctx.restore();
      hairpin = null;
    }

    if (m.caption) {
      ctx.save();
      ctx.setFont('Georgia', 15, 'bold', 'italic');
      ctx.setFillStyle(NOTE_COLOR);
      ctx.fillText(m.caption, x + myWidth - ctx.measureText(m.caption).width - 4,
        stave.getYForLine(BOTTOM_LINE) + 38 + (m.caption_low ? CAPTION_LOW_DROP : 0));
      ctx.restore();
    }
    x += myWidth;

    if (!voice) continue;
    const noteArea = stave.getNoteEndX() - stave.getNoteStartX();
    for (const n of allNotes) { if (n.setStave) n.setStave(stave); }   // so getYs() works below
    try {
      const vs = voice2 ? [voice, voice2] : [voice];
      new VF.Formatter().joinVoices(vs).format(vs, noteArea - 6);
      // Bar `time_true`: notes and rests sit exactly where they sound inside the bar, so
      // "2 e" is close to the 16th rest on 2 (band hits, riff; Pawel, 2027-01-01).
      const smap = m.time_true
        ? { offset: stave.getX() + TIME_TRUE_LEAD - stave.getNoteStartX(),
            W: stave.getWidth() - TIME_TRUE_LEAD, noteStartX: stave.getNoteStartX() }
        : STRICT
        ? { offset: stave.getX() + STRICT_LEAD - stave.getNoteStartX(), W: stave.getWidth(),
            noteStartX: stave.getNoteStartX() }
        : null;
      m.__spacingDev = applyProportionalSpacing(voice, noteArea - 6, smap);
      // Two voices share tick contexts. Only when the hands spacing worked, also place
      // the feet-only onsets, then re-space the hands (they win where both sound).
      if (voice2 && isFinite(m.__spacingDev)) {
        applyProportionalSpacing(voice2, noteArea - 6, smap);
        m.__spacingDev = applyProportionalSpacing(voice, noteArea - 6, smap);
        if (isFinite(m.__spacingDev)) alignSecondVoice(voice, voice2, noteArea - 6);
      }
    } catch (e) { console.warn('format failed m', m.index, e); }

    // `time_true` bar, rests: glyph centred on the moment the rest begins, like a notehead.
    if (m.time_true && !IS_TAB) {
      let acc = 0, total = 0;
      for (const n of notes) total += n.getTicks().value();
      for (const n of notes) {
        if (n.isRest && n.isRest()) {
          const want = stave.getX() + TIME_TRUE_LEAD + acc / total * (stave.getWidth() - TIME_TRUE_LEAD);
          n.setXShift(want - (n.getNoteHeadBeginX() + n.getNoteHeadEndX()) / 2);
        }
        acc += n.getTicks().value();
      }
    }

    // Width is now reserved; blank the annotations so they don't draw at their
    // zig-zagging note-relative positions. We draw the lyrics flat ourselves.
    for (const n of notes) { if (n.__ann) n.__ann.text = ''; }

    if (IS_TAB) {
      // Rhythm strip below the tab (Songsterr-style): each note carries a downward
      // stem + flag, and beamable notes (8th and shorter) join into beams. CRUCIAL:
      // beams group BY BEAT — they break at every notated beat boundary, never run
      // across the bar. So a 4/4 bar reads one beam group per quarter beat (≤2 eighths
      // or ≤4 sixteenths each), a lone note on a beat gets a single stem, "1 +" gives
      // a beamed pair — standard engraving, the way the eye parses the pulse. Beams
      // also break at rests and at non-beamable (quarter+) notes.
      const beamable = new Set(['8', '16', '32', '64']);
      const beatLen = beatLenOf(m);   // whole-note length of one beat
      const BEAT_EPS = 1e-6;
      const beams = [];
      let run = [], runBeat = -1;
      const flushRun = () => {
        if (run.length >= 2) { try { beams.push(new VF.Beam(run)); } catch (e) { console.warn('tab beam m', m.index, e); } }
        run = [];
      };
      for (const n of notes) {
        const dur = n.getDuration && n.getDuration();
        if (n.__isRest || n.__tuplet || !beamable.has(dur)) { flushRun(); runBeat = -1; continue; }
        const beat = Math.floor((n.__posf || 0) / beatLen + BEAT_EPS);
        if (run.length && beat !== runBeat) flushRun();   // break the beam at the beat line
        run.push(n);
        runBeat = beat;
      }
      flushRun();
      // Tuplet members beam among themselves (one bracketed group per tuplet).
      for (const tp of tuplets) {
        const tn = tp.notes.filter(n => !n.__isRest && beamable.has(n.getDuration && n.getDuration()));
        if (tn.length >= 2) { try { beams.push(new VF.Beam(tn)); } catch (e) { console.warn('tab tbeam m', m.index, e); } }
      }
      // Collect chord names + palm-mute spans (drawn at row level after the loop so
      // a P.M. line can run across bar lines). x is each note's formatted centre.
      for (const n of notes) {
        if (n.__isRest || !n.getAbsoluteX) continue;
        const nx = n.getAbsoluteX();
        if (n.__chord) rowChords.push({ x: nx, text: n.__chord });
        pmFlow.push({ x: nx, on: !!n.__pm });
      }
      ctx.setFillStyle(NOTE_COLOR);
      ctx.setStrokeStyle(NOTE_COLOR);
      ctx.setLineWidth(NOTE_LINE_WIDTH);
      for (const n of notes) { if (n.setStemStyle) n.setStemStyle({ strokeStyle: STEM_COLOR, lineWidth: STEM_WIDTH }); }
      for (const b of beams) {
        if (b.render_options) b.render_options.beam_width = BEAM_WIDTH;
        b.setStyle({ fillStyle: BEAM_COLOR, strokeStyle: BEAM_COLOR });
      }
      voice.draw(ctx, stave);
      for (const b of beams) { try { b.setContext(ctx).draw(); } catch (e) { console.warn('tab beam draw m', m.index, e); } }
      if (tuplets && tuplets.length) {
        ctx.save();
        ctx.setFillStyle(SECTION_COLOR);
        ctx.setStrokeStyle(SECTION_COLOR);
        for (const tp of tuplets) {
          try { tp.setContext(ctx).draw(); } catch (e) { console.warn('tab tuplet draw m', m.index, e); }
        }
        ctx.restore();
      }
    } else {
    // Flat beams on a fixed line below the staff so every beam is horizontal and
    // at the same height across the row. Full tickable list (rests included) so
    // beams break at rests. Must run before voice.draw — beaming suppresses the
    // individual flags at draw time.
    const beamOpts = {
      stem_direction: -1, beam_rests: false, flat_beams: true,
      flat_beam_offset: stave.getYForLine(4) + beamDrop(),
    };
    // Split-stem mode needs a second beam line above the staff for the cymbal voice.
    const beamOptsUp = {
      stem_direction: 1, beam_rests: false, flat_beams: true,
      flat_beam_offset: stave.getYForLine(0) - (FEET_DOWN ? FEET_BEAM_RISE : BEAM_RISE),
    };
    // Beam a run of same-direction notes with the matching options. In split-stem
    // mode a bar alternates between voices (ride ... then a snare fill), so beam
    // each CONTIGUOUS same-direction run on its own — filtering the whole bar by
    // direction instead would beam a beat-2 ride to a beat-4 ride straight across
    // the fill sitting between them.
    const beamRuns = (seq) => {
      const list = seq.filter(n => !(n.isRest && n.isRest()));
      if (!SPLIT_STEMS) return VF.Beam.generateBeams(list, beamOpts);
      // Each run is also split at the beat lines by the notes' REAL bar position:
      // generateBeams counts beats from the first note it is handed, so a run that
      // starts off the beat (a crash on "+ of 1") would otherwise group 4 and "+ of 4"
      // into different beats and leave them as two flags.
      const beatLen = beatLenOf(m);
      const beatOf = n => Math.floor((n.__posf || 0) / beatLen + 1e-6);
      let out = [];
      let i = 0;
      while (i < list.length) {
        const up = !!list[i].__stemUp;
        const beat = beatOf(list[i]);
        let j = i;
        while (j < list.length && !!list[j].__stemUp === up && beatOf(list[j]) === beat) j++;
        const grp = list.slice(i, j);
        if (grp.length >= 2) {
          let ticks = 0;
          for (const n of grp) ticks += n.getTicks().value();
          const opts = Object.assign({}, up ? beamOptsUp : beamOpts,
            { groups: [new VF.Fraction(Math.round(ticks), VF.RESOLUTION)] });
          out = out.concat(VF.Beam.generateBeams(grp, opts));
        }
        i = j;
      }
      return out;
    };
    let beams = [];
    try {
      if (FEET_DOWN) {
        // Two voices: each beams on its own line (hands above, feet below), by beat.
        // Rests stay in the list so the beat count is right; they break the beams.
        beams = VF.Beam.generateBeams(notes.filter(n => !n.__tuplet), beamOptsUp);
        if (notes2.length) beams = beams.concat(VF.Beam.generateBeams(notes2.filter(n => !n.__tuplet), beamOpts));
        for (const tp of tuplets) {
          const tn = tp.notes.filter(n => !(n.isRest && n.isRest()));
          if (tn.length >= 2) beams = beams.concat(VF.Beam.generateBeams(tn, tn[0].__stemUp ? beamOptsUp : beamOpts));
        }
      } else {
      // Beam the plain notes together; beam each tuplet group on its OWN notes so
      // a triplet's members beam as a clean unit and never merge with their
      // neighbours (the stray-flag mess in the first tuplet attempt).
      beams = beamRuns(notes.filter(n => !n.__tuplet));
      for (const tp of tuplets) beams = beams.concat(beamRuns(tp.notes));
      }
    } catch (e) { console.warn('beam failed m', m.index, e); }

    // Reset the context to dark after the grey stave so note heads stay dark,
    // then grey the stems, ledger lines (matched to the staff) and beams.
    ctx.setFillStyle(NOTE_COLOR);
    ctx.setStrokeStyle(NOTE_COLOR);
    ctx.setLineWidth(NOTE_LINE_WIDTH);
    for (const n of allNotes) {
      if (n.setStemStyle) n.setStemStyle({ strokeStyle: STEM_COLOR, lineWidth: STEM_WIDTH });
      if (n.setLedgerLineStyle) {
        n.setLedgerLineStyle({ strokeStyle: STAVE_COLOR, lineWidth: STAVE_LINE_WIDTH });
      }
    }
    for (const b of beams) {
      b.render_options.beam_width = BEAM_WIDTH;
      b.setStyle({ fillStyle: BEAM_COLOR, strokeStyle: BEAM_COLOR });
    }

    // Flat-bottom stems. A non-beamed note (quarter, half, lone hit) gets a
    // default short stem that stops well above the flat beam line, dangling
    // disconnected next to the long beamed stems. Extend each one down to that
    // same line so every stem bottoms out uniformly — the Songsterr look, and
    // the fix for the "stem that doesn't connect" report.
    const yFlat = stave.getYForLine(4) + beamDrop();
    const yFlatUp = stave.getYForLine(0) - (FEET_DOWN ? FEET_BEAM_RISE : BEAM_RISE);
    for (const n of allNotes) {
      if ((n.isRest && n.isRest()) || (n.hasBeam && n.hasBeam()) || !n.setStemLength) continue;
      try {
        if (n.__stemUp) {
          // Mirror image for the cymbal voice: run every unbeamed stem UP to the
          // same line the split-stem beams sit on.
          const botY = Math.max.apply(null, n.getYs());
          if (botY - yFlatUp > 0) n.setStemLength(botY - yFlatUp);
        } else {
          const topY = Math.min.apply(null, n.getYs());
          if (yFlat - topY > 0) n.setStemLength(yFlat - topY);
        }
      } catch (_) { /* no Y-values — keep the default stem */ }
    }

    voice.draw(ctx, stave);
    if (voice2) voice2.draw(ctx, stave);
    for (const b of beams) b.setContext(ctx).draw();
    // The beam repaints the grey stems over the note heads (and beams need the
    // notes' Y-values, so they can't draw first). Redraw the heads on top so the
    // dark circles aren't clipped by the stem line.
    ctx.setFillStyle(NOTE_COLOR);
    ctx.setStrokeStyle(NOTE_COLOR);
    for (const n of allNotes) {
      if ((n.isRest && n.isRest()) || !n.drawNoteHeads) continue;
      n.drawNoteHeads();
    }
    // `fill_slot`: the rest of the bar is left open for a fill of the player's choice —
    // an empty box with the text in it, from the first (hidden) rest to the barline.
    if (m.fill_slot) {
      const r = notes.find(n => n.isRest && n.isRest());
      if (r) {
        const bx = r.getAbsoluteX() - 1, bw = stave.getX() + stave.getWidth() - 8 - bx;
        const by = stave.getYForLine(0) - 10, bh = stave.getYForLine(4) + 10 - by;
        ctx.save();
        ctx.setFillStyle('#fff');
        ctx.fillRect(bx, by, bw, bh);
        ctx.setStrokeStyle(NOTE_COLOR);
        ctx.setLineWidth(2.5);
        ctx.beginPath();
        ctx.moveTo(bx, by); ctx.lineTo(bx + bw, by); ctx.lineTo(bx + bw, by + bh);
        ctx.lineTo(bx, by + bh); ctx.lineTo(bx, by);
        ctx.stroke();
        ctx.setFont('Arial', 26, 'bold');
        ctx.setFillStyle(NOTE_COLOR);
        ctx.fillText(m.fill_slot, bx + (bw - ctx.measureText(m.fill_slot).width) / 2, by + bh / 2 + 9);
        ctx.restore();
      }
    }
    // Event `count` ("2 e"): the count written under that hit, below the feet stems.
    for (const ev of (m.events || [])) {
      if (!ev.count) continue;
      const at = frac(ev.position) - frac(m.position);
      const n = allNotes.find(k => k.__posf != null && !(k.isRest && k.isRest()) && Math.abs(k.__posf - at) < 1e-6);
      if (!n) continue;
      ctx.save();
      ctx.setFont('Arial', 19, 'bold');
      ctx.setFillStyle(NOTE_COLOR);
      ctx.fillText(ev.count, (n.getNoteHeadBeginX() + n.getNoteHeadEndX()) / 2 - ctx.measureText(ev.count).width / 2,
        stave.getYForLine(BOTTOM_LINE) + beamDrop() + 32);
      ctx.restore();
    }
    // Event `name` ("High tom"): a short name on the label line, starting right above that hit.
    for (const ev of (m.events || [])) {
      if (!ev.name) continue;
      const at = frac(ev.position) - frac(m.position);
      const n = allNotes.find(k => k.__posf != null && !(k.isRest && k.isRest()) && Math.abs(k.__posf - at) < 1e-6);
      if (!n) continue;
      ctx.save();
      ctx.setFont(...SECTION_FONT);
      ctx.setFillStyle(SECTION_COLOR);
      ctx.fillText(ev.name, n.getNoteHeadBeginX(), stave.getYForLine(0) - LABEL_Y_RISE);
      ctx.restore();
    }
    drawAccentBand(ctx, stave, notes);
    drawBuzzMarks(ctx, allNotes);
    drawOpenMarks(ctx, allNotes);

    // Tuplet brackets / "3" — drawn last because they read the notes' rendered
    // Y positions (set by voice.draw). Grey to match the section labels.
    if (tuplets && tuplets.length) {
      ctx.save();
      ctx.setFillStyle(SECTION_COLOR);
      ctx.setStrokeStyle(SECTION_COLOR);
      for (const tp of tuplets) {
        if (tp.__silent) continue;
        try { tp.setContext(ctx).draw(); } catch (e) { console.warn('tuplet draw m', m.index, e); }
      }
      ctx.restore();
    }
    }   // end drum-draw branch

    // Cursor anchors are per-barline (captured above) — constant velocity inside a
    // proportionally spaced bar. A bar whose notes had to be squeezed off their onset
    // positions (spacing deviation > 20 px; mildly squeezed 8th grooves sit ~15 px off and keep the smooth per-bar glide) also gets one anchor per note onset, so
    // the cursor is on each note exactly when it sounds (Satin Doll bar 24 triplets).
    if (SCHED && m.__spacingDev > 20) {
      const mStart = m.position[0] / m.position[1];
      let lastPos = mStart;
      for (const n of notes) {
        if ((n.isRest && n.isRest()) || n.__abspos == null || !(n.__abspos > lastPos + 1e-9)) continue;
        if (!n.getNoteHeadBeginX) continue;
        lastPos = n.__abspos;
        corners.push({ seconds: SCHED.at(n.__abspos),
                       x: (n.getNoteHeadBeginX() + n.getNoteHeadEndX()) / 2 });
      }
    }

    // Collect this bar's lyrics (drawn together afterwards so hyphens can span
    // bar lines).
    for (const n of notes) {
      if (!n.__lyric && !n.__lyric2) continue;
      // Centre x under the note. StaveNotes expose note-head begin/end; TabNotes
      // don't, so fall back to the formatted absolute x there.
      const lx = (n.getNoteHeadBeginX && n.getNoteHeadEndX)
        ? (n.getNoteHeadBeginX() + n.getNoteHeadEndX()) / 2
        : (n.getAbsoluteX ? n.getAbsoluteX() : 0);
      if (n.__lyric) rowLyrics.push({ x: lx, text: n.__lyric, cont: n.__cont });
      if (n.__lyric2) rowLyrics2.push({ x: lx, text: n.__lyric2, cont: n.__cont2 });
    }
  }

  if (IS_TAB) { drawTabTies(ctx, built); drawTabConnectors(ctx, built); } else drawTies(ctx, built);

  if (IS_TAB && rowTopLineY != null) {
    drawPalmMute(ctx, rowTopLineY - PM_RISE, pmFlow);
    drawTabChords(ctx, rowTopLineY - CHORD_RISE, rowChords);
  }

  drawRowLyrics(ctx, baselineY, rowLyrics);
  drawRowLyrics(ctx, baselineY + LYRIC_LINE2_GAP, rowLyrics2);

  if (!SCHED || rowStartPos === null) return null;

  // Close the row with a right-edge anchor at the last bar line, so the cursor
  // reaches the row's end exactly there (the one place a screen jump is wanted —
  // the line wrap) and row k's endSec == row k+1's startSec for a seamless hand-off.
  // Then drop any anchors that collapse to the same instant (float-dupe safety).
  const EPS = 1e-4;
  corners.push({ seconds: SCHED.at(rowEndPos), x: rowEndX });
  const anchors = [];
  for (const a of corners) {
    if (anchors.length && a.seconds - anchors[anchors.length - 1].seconds < EPS) continue;
    anchors.push(a);
  }
  return {
    div: container,
    svg: container.querySelector('svg'),
    anchors,
    startSec: anchors[0].seconds,
    endSec: anchors[anchors.length - 1].seconds,
    yTop: rowYTop,
    yBottom: rowYBottom,
  };
}

function renderScore(score, container, opts) {
  opts = opts || {};
  const print = !!opts.print;
  applyPalette(print);   // swap to the high-contrast/heavier palette for the printout
  // Pick the engraving mode from the score's instrument. Tab gets a TabStave of
  // TUNING.length lines; drums keep the 5-line percussion stave. Everything else
  // (rows, spacing, cursor, lyrics) is shared.
  INSTRUMENT = score.instrument || 'drums';
  IS_TAB = INSTRUMENT !== 'drums';
  // Jazz two-voice engraving, opt-in per score. Never on for tab.
  SPLIT_STEMS = !IS_TAB && !!score.split_stems;
  FEET_DOWN = !IS_TAB && !SPLIT_STEMS && !!score.feet_down;
  // One floor tom → the standard floor-tom space (2nd space). Only a song that also
  // uses the low floor tom keeps the high one on the 2nd line, to tell them apart.
  // (On the 2nd line, a step from the kick, a floor tom + kick chord got its heads
  // pushed sideways and the kick read as coming after the tom — WoM, 2026-12-29.)
  {
    const usesLowFloor = (score.measures || []).some(mm => (mm.events || []).some(ev =>
      (ev.notes || []).some(n => n.lily === 'lowfloortom')));
    DRUM_MAP.highfloortom.key = usesLowFloor ? 'g/4' : 'a/4';
  }
  BAR_NUMBERS_ROW_START = !!score.bar_numbers_row_start;
  STRICT = !IS_TAB && !!score.strict_timing;
  NO_CLEF = !IS_TAB && !!score.no_clef;
  NO_TIME_SIG = !!score.no_time_sig;
  // score.print_no_bar_numbers: numbers on screen, none on paper (Satin Doll, 2026-12-12)
  NO_BAR_NUMBERS = !!score.no_bar_numbers || (IS_PRINT && !!score.print_no_bar_numbers);
  // Up-stem beams share the space above the staff, so the accent band and the
  // number/label line both move up out of their way (see SPLIT_ACCENT_RISE).
  // Feet-down beams sit FEET_BEAM_RISE - BEAM_RISE higher, so both bands lift by that too
  // (else a label touches an open hi-hat circle over the beam — WoM "Link", 2026-12-29).
  const feetLift = FEET_DOWN ? FEET_BEAM_RISE - BEAM_RISE : 0;
  ACCENT_Y_RISE = ((SPLIT_STEMS || FEET_DOWN) ? SPLIT_ACCENT_RISE : ACCENT_RISE) + feetLift;
  LABEL_Y_RISE = ((SPLIT_STEMS || FEET_DOWN) ? SPLIT_LABEL_RISE : SECTION_RISE) + feetLift - (print ? PRINT_LABEL_DROP : 0);
  // Bar chord names (`chord`, e.g. "F#m") get their own line between labels and staff.
  CHORD_BAND = !IS_TAB && (score.measures || []).some(m => m.chord) ? 28 : 0;
  // `print_label_lift` (px): labels clear of open hi-hat circles on a big-print sheet.
  LABEL_Y_RISE += CHORD_BAND + (print && score.print_label_lift || 0);
  HAS_LYRIC2 = (score.lyrics || []).some(l => l.line === 1);
  TUNING = score.tuning || null;
  NUM_LINES = (IS_TAB && TUNING && TUNING.length) ? TUNING.length : (IS_TAB ? 6 : 5);
  // `print_skip` bars stay on screen (the play-along cursor needs them) but are left
  // off the printout — e.g. a solo section the player knows by heart.
  const measures = print ? score.measures.filter(m => !m.print_skip) : score.measures;
  // Lyrics gated by the user's setting (PlayerUI); empty array = none drawn.
  const lyrics = (window.PlayerUI && !PlayerUI.lyricsOn()) ? [] : (score.lyrics || []);
  ROWS = [];
  MEASURE_BOXES = [];
  container.innerHTML = '';
  // `print_scale` (0..1): shrink the whole printout uniformly (rows are SVGs at
  // width:100%, so narrowing the container scales them) to fit a chart on fewer pages.
  container.style.width = (print && score.print_scale) ? `${score.print_scale * 100}%` : '';
  container.style.margin = (print && score.print_scale) ? '0 auto' : '';
  // `print_title`: a small song title above bar 1 (print only) — for charts that drop
  // the running page footer (`no_page_footer`).
  if (print && score.print_title) {
    const t = document.createElement('div');
    t.textContent = score.title;
    t.style.cssText = 'font: bold 12px Georgia, serif; color: #000; margin: 0 0 2px; text-align: right;';
    container.appendChild(t);
  }
  // `print_heading` (lines): what to do with the sheet, above the first row (practice sheets).
  if (print && score.print_heading) {
    const h = document.createElement('div');
    h.style.cssText = 'font: 15px Arial, sans-serif; line-height: 1.4; color: #000; margin: 0 0 10px;';
    score.print_heading.forEach((ln, i) => {
      const d = document.createElement('div');
      d.textContent = ln;
      if (i === 0) d.style.fontWeight = 'bold';
      h.appendChild(d);
    });
    container.appendChild(h);
  }
  // `form_at_end`: the road map prints after the music — read it before the song,
  // and page 1 starts straight on bar 1.
  if (!IS_TAB && !score.form_at_end) renderForm(score, container);

  // Row capacity is FIXED as a musical TIME, not a bar count: 16 quarter-note beats
  // on iPad/print, 8 on a phone. That is four (resp. two) 4/4 bars — the historical
  // "4 bars per row" — but it now generalises to mixed meters. Three 6/4 bars are 18
  // beats and CANNOT share a row, so two of them (12 beats) fill a line and the third
  // wraps; the bar count per row therefore varies with meter while the musical time
  // per row stays bounded. The container width only selects which regime we're in.
  const cw = Math.max(MIN_PAGE_WIDTH, Math.floor(container.clientWidth) || PAGE_WIDTH);
  const barsPerRow = print ? BARS_PER_ROW : (cw < NARROW_BP ? NARROW_BARS : BARS_PER_ROW);
  // `score.row_beats` (wide/print only) widens the budget, e.g. 18 so a 3-bar 6/4
  // chorus stays on one line (Wave of Mutilation, 2026-12-29).
  const ROW_BEATS = (barsPerRow === BARS_PER_ROW && score.row_beats) ? score.row_beats : barsPerRow * 4;
  const rowWholes = ROW_BEATS / 4;    // whole-notes of music in a full row
  // Tab rows are taller: a 6-string TabStave + the downward rhythm stems/beams +
  // the lyric line below them need more vertical room than the 5-line drum staff,
  // or the lyric baseline falls past the row's SVG viewBox and gets clipped (the
  // "Living in the night" lyrics were drawn off-canvas). Add headroom for tab.
  const TAB_ROW_EXTRA = 56;
  // A split-stem score's top stack (up-beams → accents → numbers/labels) is taller
  // than the default headroom, so push the staff down by exactly what we lifted the
  // label line and give the row box the same amount back — otherwise the labels of
  // the first row clip against the top of the SVG and later rows collide.
  const TOP_STACK_EXTRA = Math.max(0, LABEL_Y_RISE - SECTION_RISE);
  // Strict-timing charts (no lyrics) also trim the screen headroom above the staff.
  const rowTop = (print ? PRINT_ROW_TOP : ROW_TOP - (STRICT && !(lyrics && lyrics.length) ? 14 : 0))
    + TOP_STACK_EXTRA
    // a bigger print section font needs that much more headroom over the staff
    + (print && score.print_section_font ? Math.max(0, score.print_section_font - 17) : 0);
  // Print crops each row to what it actually INKS instead of a fixed box: the SVG's
  // unused bottom band is the white space you see between systems on the page, and a
  // score with no lyrics was still reserving the lyric line. Measured off the same
  // geometry the drawing uses — VexFlow's headroom inside the stave (4 line-spaces
  // above line 0) + the staff itself + the flat beam band below it (+ the lyric line
  // only where there are lyrics) + a hair of clearance. Tab rows keep the old fixed
  // box (their stems/lyrics stack differently); screen is untouched.
  const printRowHeight = (rowBuilt) => {
    const sp = PRINT_LINE_SPACING;
    const hasLyrics = !!(lyrics && lyrics.length);
    const inked = rowTop + 4 * sp + 4 * sp + PRINT_BEAM_DROP
      + (hasLyrics ? PRINT_LYRIC_GAP + 6 : 4)
      + (hasLyrics && rowBuilt.some(r => r.notes.some(n => n.__lyric2)) ? LYRIC_LINE2_GAP : 0)
      + PRINT_ROW_AIR;
    // Bar captions sit 38px under the bottom staff line (see renderRow) — keep them
    // inside the row box, or print crops them in half. Only rows that carry one pay
    // for it, so caption-free rows stay tight (more systems per page).
    const hasCaptions = rowBuilt.some(b => b.m.caption);
    const capDrop = rowBuilt.some(b => b.m.caption && b.m.caption_low) ? CAPTION_LOW_DROP : 0;
    const hairpinRoom = rowBuilt.some(b => b.m.cresc_bars) ? 26 : 0;   // crescendo wedge under the beams
    const countRoom = rowBuilt.some(b => (b.m.events || []).some(e => e.count)) ? 30 : 0;   // counts under the hits
    return Math.round((hasCaptions ? Math.max(inked, rowTop + 8 * sp + 38 + capDrop + 6) : inked) + hairpinRoom + countRoom);
  };
  const fixedRowHeight = (print ? PRINT_ROW_HEIGHT : ROW_HEIGHT) + (IS_TAB ? TAB_ROW_EXTRA : 0) + TOP_STACK_EXTRA
    + (HAS_LYRIC2 && lyrics.length ? LYRIC_LINE2_GAP : 0);
  // Screen rows for a strict-timing chart (no lyrics) are cropped the same way as print:
  // staff + flat-beam band + any bar caption, instead of the fixed lyric-ready box.
  const screenRowHeight = (rowBuilt) => {
    const sp = 10;
    const inked = rowTop + 8 * sp + BEAM_DROP + 8;
    const capDrop = rowBuilt.some(b => b.m.caption && b.m.caption_low) ? CAPTION_LOW_DROP : 0;
    return Math.round(rowBuilt.some(b => b.m.caption) ? Math.max(inked, rowTop + 8 * sp + 38 + capDrop + 8) : inked);
  };
  const rowHeightFor = (rowBuilt) => (print && !IS_TAB) ? printRowHeight(rowBuilt)
    : (STRICT && !(lyrics && lyrics.length)) ? screenRowHeight(rowBuilt) : fixedRowHeight;

  // Build every measure once, then greedily pack bars into a row until the next bar
  // would push the row past ROW_BEATS quarter-note beats, with a forced break before
  // every section marker so each section starts flush-left on its own line (the spine
  // you read the song's form down; an 8-bar 4/4 section still lands as two stacked
  // rows of 4 so repeated phrases line up vertically). The beat budget resets on every
  // break. A single bar longer than the budget (>16 beats) still goes on its own row —
  // a bar is never split. No comfort gate: crowding is handled by the uniform scale
  // below, never by taking fewer bars than the budget allows.
  const weightOf = m => m.duration[0] / m.duration[1];     // measure length in whole-notes
  const beatsOf  = m => weightOf(m) * 4;                    // …in quarter-note beats
  const BEAT_EPS = 1e-6;                                    // exact for 4/4, 6/4, 2/4; guards float dust
  // NOTE on COMPOUND meters (6/8, 9/8, 12/8 — none in the corpus yet, but coming):
  // beatsOf counts QUARTER-note beats, so a 6/8 bar scores 3, not the 2 dotted-quarter
  // beats a musician feels. Width stays correct either way (it's proportional to musical
  // length, i.e. whole-notes — that part is meter-agnostic). What shifts is only the
  // ROW BUDGET semantics: a 16-quarter-beat row fits ~5⅓ bars of 6/8. If that ever reads
  // as too many compound bars per line, switch the budget to "felt beats" — for n/8
  // compound meters that's numerator/3 dotted-quarters — rather than retuning ROW_BEATS.
  const builtAll = measures.map(m => buildMeasure(m, lyrics));
  const rows = [];
  let cur = [];
  let curBeats = 0;
  for (const b of builtAll) {
    const newSection = (!!b.m.marker && !b.m.join_row) || !!b.m.row_break || !!b.m.group_break;   // every marked measure opens a fresh line
    if (cur.length && (newSection || curBeats + beatsOf(b.m) > ROW_BEATS + BEAT_EPS)) {
      rows.push(cur); cur = []; curBeats = 0;
    }
    cur.push(b);
    curBeats += beatsOf(b.m);
  }
  if (cur.length) rows.push(cur);

  // One uniform internal scale for the WHOLE score: P = internal px per whole-note,
  // chosen as the densest bar's required pixels-per-whole-note (its min legible width
  // divided by its musical length). At this scale every bar clears its floor AND every
  // whole-note of music occupies exactly P px in every row — so bar width is strictly
  // proportional to duration (a 2/4 bar is half a 4/4 bar, a 6/4 bar is one-and-a-half)
  // and equal-meter bars line up across rows. W holds a full budget of music
  // (barsPerRow whole-notes = ROW_BEATS beats) at that scale, plus margins and the
  // first-row clef. Rendering every row at W and letting `.row svg { width:100% }`
  // scale it to the container/page gives the whole score one staff size, sized so a
  // full row never crowds; denser songs simply scale smaller. (For a pure-4/4 song
  // weight==1 everywhere, so P is just the densest bar floor and W matches the old
  // barsPerRow*maxBarFloor — this is a strict generalisation, not a change for them.)
  let P = 1;
  for (const b of builtAll) { const wt = weightOf(b.m); if (wt > 0) P = Math.max(P, b.minW / wt); }
  const W = Math.round(rowWholes * P + SIDE_MARGIN * 2 + CLEF_W);

  // A "full" row carries barsPerRow whole-notes of music (= ROW_BEATS beats); that fills W.
  // Rows carrying less musical time (a short section, a partial tail, the 2/4 outro of a
  // 6/4 run) fill proportionally less and sit left-aligned, so columns align across rows.
  const fullRowWeight = rowWholes;

  // Rows that belong to the same SECTION go into one wrapper so print can keep them
  // together (`.section-group { break-inside: avoid }`): an 8-bar A section is two
  // stacked rows, and having its second half land on the next page is exactly the
  // page turn you cannot make mid-tune. A row opens a new group when its first
  // measure carries a marker; anything before the first marker forms a lead group.
  // On screen the wrappers are inert (plain blocks), so nothing else changes.
  let group = null;
  const newGroup = () => {
    const first = !group;
    group = document.createElement('div');
    group.className = 'section-group';
    // `print_section_gap` (px): extra air before each section on paper (Satin Doll, 2026-12-12).
    if (print && score.print_section_gap && !first) group.style.marginTop = score.print_section_gap + 'px';
    container.appendChild(group);
    return group;
  };

  rows.forEach((rowBuilt, idx) => {
    // `group_break`: start a new page-break unit without a label (an 8-bar phrase
    // inside a long section, so a 16-bar section may turn the page at its middle).
    if (!group || rowBuilt[0].m.marker || rowBuilt[0].m.group_break) newGroup();
    // bar `print_gap_before` (px): extra air above this row on paper, e.g. where a new
    // family of fills starts (Fill Er Up! practice, 2026-12-30).
    if (print && rowBuilt[0].m.print_gap_before && group.childElementCount === 0 && group.previousSibling)
      group.style.marginTop = rowBuilt[0].m.print_gap_before + 'px';
    // `page_break`: this row starts a new printed page (e.g. the whole B + tag on page 2).
    if (rowBuilt[0].m.page_break && group.childElementCount === 0) group.style.breakBefore = 'page';
    const rowDiv = document.createElement('div');
    rowDiv.className = 'row';
    group.appendChild(rowDiv);
    const rowWeight = rowBuilt.reduce((s, b) => s + weightOf(b.m), 0);
    // Width is proportional to the row's musical TIME, so the bar widths honestly reflect
    // the meter: a row that carries a 2/4 bar holds less time than four 4/4 bars and is
    // drawn proportionally narrower (a 2/4 bar is half a 4/4 bar). The time-signature
    // label above the staff names the change; the width shows it. One whole-note occupies
    // the same width in every row, so equal-meter bars line up; short section-tail rows
    // fill proportionally and sit left-aligned.
    // Bar `full_row`: true or a fraction — how much of the line a short row uses all the same.
    const fillFrac = rowBuilt[0].m.full_row ? +rowBuilt[0].m.full_row : fullRowWeight > 0 ? Math.min(1, rowWeight / fullRowWeight) : 1;
    try {
      const rec = renderRow(rowBuilt, idx, rowDiv, W, fillFrac, rowHeightFor(rowBuilt), rowTop);
      if (rec) ROWS.push(rec);
    } catch (e) {
      rowDiv.textContent = '[row render error: ' + e.message + ']';
      console.error('row', idx, e);
    }
  });

  // Drum key: on screen it trails the score. On print it moves onto the roadmap page
  // IF the user opted into the song-map page (off by default); otherwise it trails the
  // score as on screen. So the roadmap is opt-in and never forced.
  const wantRoadmap = print && window.PlayerUI && PlayerUI.roadmapOn();
  if (IS_TAB) renderTuningKey(score, container);
  else if (wantRoadmap) renderRoadmap(score, container);
  else renderDrumKey(score, container);
  if (!IS_TAB) renderPerformanceNotes(score, container);
  if (!IS_TAB) renderPracticeGrids(score, container);
  // `print_no_form`: the road map shows on screen but not on paper (Satin Doll, 2026-12-12).
  if (!IS_TAB && score.form_at_end && !(print && score.print_no_form)) renderForm(score, container);
}

// Tab legend: the open-string tuning, low→high, named (the tab equivalent of the
// drum key). TUNING is MIDI numbers high→low; we reverse to read bottom-line-up
// the way a player counts strings, and name each with its pitch class.
const _PC = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
function midiName(m) { return _PC[((m % 12) + 12) % 12]; }
function renderTuningKey(score, container) {
  const t = score.tuning;
  if (!t || !t.length) return;
  const wrap = document.createElement('div');
  wrap.className = 'drumkey';   // reuse the existing legend styling
  const title = document.createElement('div');
  title.className = 'drumkey-title';
  const lowHigh = [...t].reverse().map(midiName).join(' ');
  title.textContent = `Tuning (low→high): ${lowHigh}  ·  ${t.length}-string`;
  wrap.appendChild(title);
  container.appendChild(wrap);
}

// Print-only first page: a condensed "song map" you read before playing — the form
// (section + bar range + length), the key facts, a proportional shape bar, and the
// drum key — so the structure is internalised up front and the score pages that follow
// are pure notation. Built from data every score already carries (per-measure marker +
// time_sig, tempo_changes). Prepended to the container and given a page break after, so
// the music starts on page 2.
function renderRoadmap(score, container) {
  const measures = score.measures || [];
  if (!measures.length) return;

  // Group consecutive measures into sections by their markers. A measure carries a
  // marker only where a section opens; everything after extends the current section.
  // Bars before the first marker (rare) become a leading untitled section.
  const sections = [];
  for (const m of measures) {
    if (m.marker || !sections.length) {
      sections.push({ name: m.marker || '—', start: m.index, end: m.index });
    } else {
      sections[sections.length - 1].end = m.index;
    }
  }

  const wrap = document.createElement('div');
  wrap.className = 'roadmap';

  const bpm = score.tempo_changes[0]?.bpm;
  const bpms = [...new Set((score.tempo_changes || []).map(t => t.bpm).filter(Boolean))];
  const meters = [...new Set(measures.map(m => m.time_sig.join('/')))];
  const facts = [`${measures.length} bars`];
  if (bpms.length > 1) facts.push(`${bpms[0]}–${bpms[bpms.length - 1]} bpm`);
  else if (bpm) facts.push(`${bpm} bpm`);
  if (meters.length) facts.push(meters.join(', '));
  if (score.drummer) facts.push(score.drummer);

  let html =
    `<div class="rm-title">${esc(score.artist)} — ${esc(score.title)}</div>` +
    `<div class="rm-facts">${esc(facts.join('  ·  '))}</div>`;

  // Proportional shape bar: one segment per section, width ∝ its bar count, so the
  // song's form is graspable at a glance. Segments carry only a NUMBER (always fits a
  // narrow block — section names would clip); the number keys into the map below.
  // Grayscale alternation prints cleanly.
  const total = measures.length;
  html += `<div class="rm-shape">` + sections.map((s, i) => {
    const len = s.end - s.start + 1;
    const pct = (len / total * 100).toFixed(3);
    return `<div class="rm-seg ${i % 2 ? 'b' : 'a'}" style="width:${pct}%" title="${esc(s.name)}">` +
           `<span>${i + 1}</span></div>`;
  }).join('') + `</div>`;

  // The map itself: number · section · bar range · length, in reading order. The number
  // matches the shape-bar segment above.
  html += `<div class="rm-map-title">Song map</div><table class="rm-map"><tbody>` +
    sections.map((s, i) => {
      const len = s.end - s.start + 1;
      const range = s.start === s.end ? `bar ${s.start}` : `bars ${s.start}–${s.end}`;
      return `<tr><td class="rm-num">${i + 1}</td>` +
             `<td class="rm-name">${esc(s.name)}</td>` +
             `<td class="rm-range">${range}</td>` +
             `<td class="rm-len">${len} ${len === 1 ? 'bar' : 'bars'}</td></tr>`;
    }).join('') + `</tbody></table>`;

  wrap.innerHTML = html;
  container.insertBefore(wrap, container.firstChild);   // page 1
  renderDrumKey(score, wrap);                           // drum key sits on the roadmap page
}

// Minimal HTML-escape for the text we inject into the roadmap (titles, section names).
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// A drum key at the bottom of the score: one mini percussion staff per piece
// the song actually uses, drawn from DRUM_MAP so the glyph AND staff position
// match the score exactly (position is what tells kick/snare/toms apart — they
// share the same oval head). Pieces with an identical notehead+position are
// merged into one labelled entry. Rebuilt with the score on each (re)render.
function renderDrumKey(score, container) {
  if (score.no_drum_key) return;   // opt-out: the player already knows the symbols
  const used = new Set();
  const flammed = new Set();   // lily pieces that carry a flam ornament anywhere
  for (const m of (score.measures || []))
    for (const e of (m.events || []))
      for (const n of (e.notes || [])) {
        if (n.lily && DRUM_MAP[n.lily]) used.add(n.lily);
        if (n.flam && n.lily && DRUM_MAP[n.lily]) flammed.add(n.lily);
      }
  if (!used.size) return;

  const byKey = new Map();   // mapKey → set of friendly labels
  for (const lily of used) {
    const k = DRUM_MAP[lily].key;
    if (!byKey.has(k)) byKey.set(k, new Set());
    byKey.get(k).add(PIECE_LABEL[lily] || lily);
  }
  const entries = [...byKey.entries()]
    .map(([k, labels]) => ({ key: k, label: [...labels].join(' / ') }))
    .sort((a, b) => keyVal(b.key) - keyVal(a.key));   // high on the staff first

  // Flam is an articulation, not a piece, so it has no DRUM_MAP entry — append a
  // dedicated cell when the song uses one. Draw it on the snare line if the snare
  // is flammed (the common case), else the first flammed piece, so the grace-note
  // ornament reads exactly as it does in the score. Trails the pieces.
  if (flammed.size) {
    const rep = flammed.has('acousticsnare') ? 'acousticsnare' : [...flammed][0];
    entries.push({ key: DRUM_MAP[rep].key, label: 'Flam (grace note before the hit)', flam: true });
  }

  const wrap = document.createElement('div');
  wrap.className = 'drumkey';
  const title = document.createElement('div');
  title.className = 'drumkey-title';
  title.textContent = 'Drum key — what the symbols mean';
  wrap.appendChild(title);
  const grid = document.createElement('div');
  grid.className = 'drumkey-grid';
  wrap.appendChild(grid);

  // Each cell is a tiny 5-line percussion staff with the one piece on it, sized
  // with generous headroom above/below so pieces that sit off the staff — high
  // cymbals (above) and kick/floor-tom/foot-hat (below) — aren't clipped by the
  // SVG viewBox. VexFlow reserves space above the staff by default, so we zero
  // that and place the lines explicitly at STAVE_TOP within the CH-tall cell.
  const CW = 64, CH = 96, STAVE_TOP = 30;
  for (const ent of entries) {
    const cell = document.createElement('div');
    cell.className = 'dk-cell';
    const art = document.createElement('div');
    art.className = 'dk-art';
    cell.appendChild(art);
    const lab = document.createElement('div');
    lab.className = 'dk-label';
    lab.textContent = ent.label;
    cell.appendChild(lab);
    grid.appendChild(cell);
    try {
      const r = new VF.Renderer(art, VF.Renderer.Backends.SVG);
      r.resize(CW, CH);
      const ctx = r.getContext();
      const stave = new VF.Stave(2, STAVE_TOP, CW - 8, {
        space_above_staff_ln: 0, space_below_staff_ln: 0,
      });
      stave.setStyle({ strokeStyle: STAVE_COLOR, fillStyle: STAVE_COLOR, lineWidth: STAVE_LINE_WIDTH });
      stave.setContext(ctx).draw();
      const isOpen = ent.key === DRUM_MAP.openhihat.key && !ent.flam;
      const note = new VF.StaveNote({ keys: [isOpen ? ent.key.replace('/x3', '/x2') : ent.key], duration: 'q', stem_direction: -1 });
      note.__open = isOpen;
      if (ent.flam) {
        // Mirror the score's flam: one small grace notehead, stem up, before the hit.
        const g = new VF.GraceNote({ keys: [ent.key], duration: '8', slash: false, stem_direction: 1 });
        if (g.render_options) g.render_options.glyph_font_scale = GLYPH_SCALE * 0.66;
        note.addModifier(new VF.GraceNoteGroup([g], false), 0);
      }
      VF.Formatter.FormatAndDraw(ctx, stave, [note]);
      if (isOpen) drawOpenMarks(ctx, [note]);
    } catch (e) {
      art.textContent = '?';
      console.error('drumkey', ent, e);
    }
  }
  container.appendChild(wrap);
}

// Optional free-text performance notes below the drum key — fill options, a
// grip/technique tip, "swing 8ths", brushes, etc. Rendered only when the score
// carries a `performance_notes` (string, or array of lines with the first line
// used as a lead); absent on every other song, so nothing changes for them.
// Plain text (textContent), so score data can't inject markup.
// Road map ("form") box at the TOP of the chart: the big structure a player must not
// forget — head / solos / head out / tag ending — so a chart written once can stand
// for a whole performance without repeating bars. score.form = [{label, text}, …].
function renderForm(score, container) {
  const rows = score.form;
  if (!rows || !rows.length) return;
  const wrap = document.createElement('div');
  wrap.className = 'formbox';
  const title = document.createElement('div');
  title.className = 'formbox-title';
  title.textContent = 'Road map';
  // Optional link to a fuller printable road map page (score.form_link = {href, text}).
  if (score.form_link) {
    const a = document.createElement('a');
    a.className = 'formbox-link';
    a.href = score.form_link.href;
    a.textContent = score.form_link.text;
    title.appendChild(document.createTextNode(' · '));
    title.appendChild(a);
  }
  wrap.appendChild(title);
  rows.forEach((r, i) => {
    const line = document.createElement('div');
    line.className = 'formbox-row';
    const lab = document.createElement('span');
    lab.className = 'formbox-label';
    lab.textContent = (i + 1) + '. ' + r.label;
    const txt = document.createElement('span');
    txt.className = 'formbox-text';
    txt.textContent = r.text;
    line.appendChild(lab);
    line.appendChild(txt);
    wrap.appendChild(line);
  });
  container.appendChild(wrap);
}

// Practice grids under the score (Back in Black riff, 2026-12-29): the 16th-note grid
// he clicks into GarageBand. score.practice_grids = [{title, cols: [...16 labels],
// rows: [[piece, "x..x"…16 chars]], lines: [text…]}]; "x" = hit, "o" = open circle (one row
// per BAR, two kinds of hits). score.grids_page: on their own printed page, larger. Plain text only.
function renderPracticeGrids(score, container) {
  const grids = score.practice_grids;
  if (!grids || !grids.length) return;
  const wrap = document.createElement('div');
  wrap.className = 'pgrids' + (score.grids_page ? ' own-page' : '');
  grids.forEach(g => {
    const box = document.createElement('div');
    box.className = 'pgrid' + (g.big ? ' big' : '');
    const t = document.createElement('div');
    t.className = 'pgrid-title';
    t.textContent = g.title || '';
    box.appendChild(t);
    const table = document.createElement('table');
    if ((g.cols || []).length > 16) table.className = 'wide';
    // g.breaks = column indexes that start a new bar / ending (default: every 16).
    const isBreak = i => i > 0 && (g.breaks ? g.breaks.includes(i) : i % 16 === 0);
    if (g.groups) {             // header row naming column groups: [[label, span], …]
      const gr = document.createElement('tr');
      gr.appendChild(document.createElement('th'));
      let col = 0;
      g.groups.forEach(([label, span]) => {
        const th = document.createElement('th');
        th.colSpan = span;
        th.textContent = label;
        th.className = 'group' + (isBreak(col) ? ' bar' : ' beat');
        gr.appendChild(th);
        col += span;
      });
      table.appendChild(gr);
    }
    const head = document.createElement('tr');
    head.appendChild(document.createElement('th'));
    (g.cols || []).forEach((c, i) => {
      const th = document.createElement('th');
      th.textContent = c;
      if (i % 4 === 0) th.className = isBreak(i) ? 'beat bar' : 'beat';
      head.appendChild(th);
    });
    table.appendChild(head);
    (g.rows || []).forEach(([piece, hits]) => {
      const tr = document.createElement('tr');
      const td0 = document.createElement('td');
      td0.className = 'piece';
      td0.textContent = piece;
      tr.appendChild(td0);
      for (let i = 0; i < (g.cols || []).length; i++) {
        const td = document.createElement('td');
        if (i % 4 === 0) td.className = isBreak(i) ? 'beat bar' : 'beat';
        if (hits[i] === 'x') td.textContent = '\u25CF';
        else if (hits[i] === 'o') td.textContent = '\u25CB';
        tr.appendChild(td);
      }
      table.appendChild(tr);
    });
    box.appendChild(table);
    (g.lines || []).forEach(ln => {
      const d = document.createElement('div');
      d.className = 'pgrid-line';
      d.textContent = ln;
      box.appendChild(d);
    });
    wrap.appendChild(box);
  });
  container.appendChild(wrap);
}

function renderPerformanceNotes(score, container) {
  const raw = score.performance_notes;
  if (!raw) return;
  const lines = Array.isArray(raw) ? raw.filter(Boolean) : [String(raw)];
  if (!lines.length) return;

  const wrap = document.createElement('div');
  wrap.className = 'perfnotes';
  // Practice notes for the screen only: the one-page gig print stays one page.
  if (score.perfnotes_screen_only) wrap.classList.add('screen-only');
  const title = document.createElement('div');
  title.className = 'perfnotes-title';
  title.textContent = 'Performance notes';
  wrap.appendChild(title);
  lines.forEach((ln, i) => {
    const div = document.createElement('div');
    div.className = i === 0 ? 'perfnotes-lead' : 'perfnotes-line';
    div.textContent = ln;
    wrap.appendChild(div);
  });
  container.appendChild(wrap);
}

// ── Travelling-bar playback (Phase 1) ─────────────────────────────────────────
// One opaque green vertical rect, parented to the active row's <svg> (SVG user
// units == screen px here — the svg isn't CSS-scaled). On a row change we
// re-parent it (also brings it on top) and reset its y/height; every frame we
// just set x. All timing is in score-seconds (YT.getCurrentTime() - OFFSET).

// The cursor's fill is a horizontal gradient: opaque green at the centre, fading to
// fully transparent at the left and right edges — so it has no hard contour and reads
// as a soft vertical glow centred exactly on the play position. Each row is its own
// <svg>, and a paint server (url(#id)) only resolves within the same <svg>, so we add
// the gradient def to whichever row svg the bar currently lives in (idempotent).
const CURSOR_GRAD_ID = 'cursor-grad';
function ensureCursorGradient(svg) {
  if (!svg || svg.querySelector('#' + CURSOR_GRAD_ID)) return;
  const defs = document.createElementNS(SVG_NS, 'defs');
  const lg = document.createElementNS(SVG_NS, 'linearGradient');
  lg.setAttribute('id', CURSOR_GRAD_ID);
  lg.setAttribute('x1', '0'); lg.setAttribute('y1', '0');
  lg.setAttribute('x2', '1'); lg.setAttribute('y2', '0');   // horizontal, across the rect width
  for (const [off, op] of [['0', 0], ['0.5', BAR_PEAK_OPACITY], ['1', 0]]) {
    const s = document.createElementNS(SVG_NS, 'stop');
    s.setAttribute('offset', off);
    s.setAttribute('stop-color', BAR_COLOR);
    s.setAttribute('stop-opacity', String(op));
    lg.appendChild(s);
  }
  defs.appendChild(lg);
  svg.insertBefore(defs, svg.firstChild);
}

function makeBar() {
  BAR_RECT = document.createElementNS(SVG_NS, 'rect');
  BAR_RECT.id = 'cursor-bar';   // so print CSS can hide it
  BAR_RECT.setAttribute('fill', 'url(#' + CURSOR_GRAD_ID + ')');
  BAR_RECT.setAttribute('stroke', 'none');   // no contour
  BAR_RECT.setAttribute('width', BAR_WIDTH);
  BAR_RECT.setAttribute('pointer-events', 'none');
  // Driven by CSS transform (compositor layer) rather than the x attribute, so
  // per-frame moves never trigger an SVG repaint/relayout — smoother on iPad.
  // The svg isn't CSS-scaled, so 1px == 1 user unit; transform-box/origin are
  // pinned so the translate is unambiguous.
  BAR_RECT.setAttribute('x', 0);
  BAR_RECT.style.willChange = 'transform';
  BAR_RECT.style.transformBox = 'view-box';
  BAR_RECT.style.transformOrigin = '0 0';
  const r0 = ROWS[0];
  ensureCursorGradient(r0.svg);
  r0.svg.appendChild(BAR_RECT);
  BAR_RECT.setAttribute('y', r0.yTop);
  BAR_RECT.setAttribute('height', r0.yBottom - r0.yTop);
  BAR_RECT.style.transform = 'translate3d(' + (r0.anchors[0].x - BAR_WIDTH / 2) + 'px,0,0)';
  ACTIVE_ROW = 0;
}

// Cursor line mode (shared setting): 'on' always shown, 'peek' hidden until you tap
// the score, 'off' never shown. The teleprompter still SCROLLS to keep the current
// row centred regardless — only the green bar's visibility changes.
let _cursorPeekTimer = null;
function applyLineMode() {
  if (!BAR_RECT) return;
  const mode = window.PlayerUI ? PlayerUI.lineMode('on') : 'on';
  clearTimeout(_cursorPeekTimer);
  BAR_RECT.style.opacity = (mode === 'on') ? '1' : '0';
}
function peekCursor() {
  if (!BAR_RECT || !window.PlayerUI || PlayerUI.lineMode('on') !== 'peek') return;
  BAR_RECT.style.opacity = '1';
  clearTimeout(_cursorPeekTimer);
  _cursorPeekTimer = setTimeout(() => { if (BAR_RECT) BAR_RECT.style.opacity = '0'; }, 1800);
}

// Re-render the score on screen (e.g. lyrics toggled) and restore the cursor + loop.
function rerenderScore() {
  if (!SCORE_REF) return;
  renderScore(SCORE_REF, document.getElementById('score'));
  if (SCHED && ROWS.length) { makeBar(); applyLineMode(); }
  drawLoopMarkers();
}

function printNow(orientation) {
  enterPrint(orientation);
  setTimeout(() => window.print(), 60);
}

// Monotone cubic (Fritsch–Carlson) tangents for the (seconds → x) anchor data.
// Piecewise-linear interpolation makes the cursor's pixel VELOCITY step at every
// note and jump at every bar line (the recording's per-measure tempo changes) — what
// reads as a slight "acceleration at the end of a measure". A monotone cubic Hermite
// gives a CONTINUOUS velocity (C1) instead, yet on collinear data (a steady passage)
// the tangents equal the common slope so it stays exactly linear — no wiggle where the
// tempo is constant — and the Fritsch–Carlson limiter guarantees the result never
// reverses (the cursor can't step backwards). Anchors are strictly increasing in both
// seconds and x, so every secant slope is positive.
function monotoneTangents(s, x) {
  const n = s.length, m = new Array(n);
  if (n < 2) { m[0] = 0; return m; }
  const d = new Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    const ds = s[i + 1] - s[i];
    d[i] = ds > 0 ? (x[i + 1] - x[i]) / ds : 0;
  }
  m[0] = d[0]; m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = (d[i - 1] * d[i] <= 0) ? 0 : (d[i - 1] + d[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / d[i], b = m[i + 1] / d[i], sq = a * a + b * b;
    if (sq > 9) { const tau = 3 / Math.sqrt(sq); m[i] = tau * a * d[i]; m[i + 1] = tau * b * d[i]; }
  }
  return m;
}

// Interpolate the bar's x within a row from score-seconds, between the two bracketing
// anchors, with the monotone cubic above. `row._hint` caches the last segment so the
// common forward case is O(1); the tangents are computed once per row and cached.
// Whole-note length of one felt beat, for beaming: compound meters (6/8, 9/8, 12/8)
// group eighths in threes (a dotted quarter), simple meters by the bottom number.
function beatLenOf(m) {
  const [num, den] = m.time_sig || [4, 4];
  if (!den) return 0.25;
  if (den >= 8 && num > 3 && num % 3 === 0) return 3 / den;
  return 1 / den;
}

function xAtTime(row, t) {
  const a = row.anchors, n = a.length;
  if (t <= a[0].seconds) return a[0].x;
  if (t >= a[n - 1].seconds) return a[n - 1].x;
  if (!row._mt) {
    row._ss = a.map(p => p.seconds);
    row._sx = a.map(p => p.x);
    row._mt = monotoneTangents(row._ss, row._sx);
  }
  let i = row._hint || 0;
  if (i >= n - 1 || a[i].seconds > t) i = 0;
  while (i < n - 1 && a[i + 1].seconds <= t) i++;
  row._hint = i;
  const s0 = a[i].seconds, s1 = a[i + 1].seconds, h = s1 - s0;
  if (h <= 0) return a[i].x;
  const u = (t - s0) / h, u2 = u * u, u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
  return h00 * a[i].x + h10 * h * row._mt[i] + h01 * a[i + 1].x + h11 * h * row._mt[i + 1];
}

function updateBar(t) {
  if (!ROWS.length || !BAR_RECT) return;
  let r = ACTIVE_ROW < 0 ? 0 : ACTIVE_ROW;
  while (r > 0 && t < ROWS[r].startSec) r--;
  while (r < ROWS.length - 1 && t >= ROWS[r].endSec) r++;
  const row = ROWS[r];
  if (r !== ACTIVE_ROW) {
    ensureCursorGradient(row.svg);
    row.svg.appendChild(BAR_RECT);
    BAR_RECT.setAttribute('y', row.yTop);
    BAR_RECT.setAttribute('height', row.yBottom - row.yTop);
    ACTIVE_ROW = r;
    centerRow(row.div);          // teleprompter: keep the active row centred
  }
  BAR_RECT.style.transform = 'translate3d(' + (xAtTime(row, t) - BAR_WIDTH / 2) + 'px,0,0)';
}

// Teleprompter scroll: keep the active row vertically centred in the reading
// zone — the screen above the sticky bottom dock — so the green bar never drops
// behind the controls.
function centerRow(div) {
  const dock = document.getElementById('dock');
  const dockH = dock ? dock.getBoundingClientRect().height : 0;
  const zone = Math.max(120, window.innerHeight - dockH);
  const rect = div.getBoundingClientRect();
  const rowCenterAbs = window.scrollY + rect.top + rect.height / 2;
  const target = rowCenterAbs - zone / 2;
  window.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
}

// The bar runs on performance.now() (the iPad-safe clock — Tone.Transport stalls
// when a silent AudioContext suspends; see the ios-audiocontext note), corrected
// toward the YouTube sensor by the PI loop above.

// Hard-set the estimator to a known media time (first sync, resume, seek, rate
// change): rate resets to nominal and the monotonic latch is released, so a
// backward seek can legitimately move the bar back.
function clkHardSet(scoreSec) {
  CLK_M = scoreSec;
  CLK_R = PLAYBACK_RATE;
  CLK_OUT = scoreSec;
}

// Read getCurrentTime() and re-anchor hard. Used on Sync / resume / speed change.
function clkResync() {
  let y; try { y = YT_PLAYER.getCurrentTime(); } catch (_) { return; }
  if (typeof y !== 'number' || !isFinite(y)) return;
  CLK_RAW = y;
  CLK_TAU = performance.now() / 1000;
  clkHardSet(y - OFFSET);
}

// Predict: advance the phase by rate × wall-time elapsed since the last call.
function clkPredict(tau) {
  CLK_M += CLK_R * (tau - CLK_TAU);
  CLK_TAU = tau;
}

// Correct: fuse a fresh sensor reading. The value is constant for ~250 ms, so we
// ignore unchanged samples (feeding duplicates in is what makes a naive loop
// oscillate). A small residual nudges phase and trims rate; a large one is a
// seek, so we hard-set.
function clkCorrect() {
  // While a loop seek is settling, getCurrentTime still reports the OLD (loop-end)
  // position for a moment; fusing it would yank the clock back to the end and
  // re-fire the seek. Hold the hard-set value until the seek lands.
  if (performance.now() / 1000 < LOOP_SEEK_UNTIL) return;
  let y; try { y = YT_PLAYER.getCurrentTime(); } catch (_) { return; }
  if (typeof y !== 'number' || !isFinite(y) || y === CLK_RAW) return;
  CLK_RAW = y;
  const e = (y - OFFSET) - CLK_M;
  if (Math.abs(e) > CLK_SEEK_EPS) {
    // While looping we only ever seek BACKWARD; a large FORWARD jump is a stale
    // pre-seek reading lingering just after a loop-back — ignore it so it can't
    // yank the clock to the loop end and re-fire the seek.
    if (LOOP_ON && e > 0) return;
    clkHardSet(y - OFFSET); return;
  }
  CLK_M += CLK_KP * e;
  CLK_R += CLK_KI * e;
  const lo = PLAYBACK_RATE * 0.8, hi = PLAYBACK_RATE * 1.2;
  if (CLK_R < lo) CLK_R = lo; else if (CLK_R > hi) CLK_R = hi;
}

function startBarLoop() {
  let lastStatus = 0;
  const frame = () => {
    // SYNCED gates out the preroll-ad window: until the user taps Sync, the bar
    // stays parked at beat 1 even while the video (or its ad) is playing. A loop
    // seek briefly drops YT out of PLAYING (buffering) — keep advancing through that
    // window so the bar doesn't freeze at the seam.
    const tau = performance.now() / 1000;
    const loopSeeking = LOOP_ON && tau < LOOP_SEEK_UNTIL;
    if (YT_READY && SYNCED && (IS_PLAYING || loopSeeking)) {
      clkPredict(tau);                 // advance the smooth phase
      clkCorrect();                    // fuse a fresh YT sample if there is one
      if (YT_PLAYER && YT_PLAYER.chartCap) {   // repeats: never predict past the bar being heard
        const cap = YT_PLAYER.chartCap() - OFFSET;
        if (CLK_M > cap) CLK_M = cap;
      }
      // Subtract the user's Bluetooth audio-delay so the cursor matches what's HEARD.
      // (Loop seek/end checks below use CLK_M, not t, so practice loops are unaffected.)
      let t = CLK_M + LATENCY_LEAD - (window.PlayerUI ? PlayerUI.delaySec() : 0);
      if (YT_PLAYER && YT_PLAYER.chartCap) t = Math.min(t, YT_PLAYER.chartCap() - OFFSET - 1e-3);
      // Monotonic latch: while playing the bar never steps back, independent of
      // gain tuning. A seek/resync releases it (CLK_OUT was reset in clkHardSet).
      if (t < CLK_OUT) t = CLK_OUT; else CLK_OUT = t;

      // Loop: seek back the instant the audio reaches the PLAY end (block end + the
      // fade-out bars) — judged by the smooth, per-frame clock (CLK_M). Until the
      // seek fires, pin the bar just short of the play-end bar line. Volume rides the
      // fade envelope across the whole play range.
      let shown = t;
      if (LOOP_ON) {
        if (tau >= LOOP_SEEK_UNTIL && CLK_M >= LOOP_PLAY_END_SEC) {
          seekToLoopStart();
          shown = LOOP_SEEK_SEC;                            // snap the bar back this same frame
        } else if (shown > LOOP_PLAY_END_SEC - LOOP_EDGE_EPS) {
          shown = LOOP_PLAY_END_SEC - LOOP_EDGE_EPS;        // hold at the play-end edge
        }
        applyLoopFade(shown);
      }
      updateBar(shown);
      if (tau - lastStatus > 0.2) { updateStatus(shown); lastStatus = tau; }
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

// ── Transport FSM (YouTube-only; the deployed player's FSM minus sampled drums)
//   IDLE    ▶ Play  → start the video (a preroll ad may run)         → PRESYNC
//   PRESYNC ▶ Sync  → align the cursor to the song's current time    → PLAYING
//   PLAYING ⏸ Pause → pause the video                                → PAUSED
//   PAUSED  ▶ Play  → resume (the next resample re-aligns the bar)    → PLAYING
function playerState() {
  if (!STARTED) return 'IDLE';
  if (!SYNCED) return 'PRESYNC';
  return IS_PLAYING ? 'PLAYING' : 'PAUSED';
}

function onTransport() {
  if (!YT_READY) return;
  switch (playerState()) {
    case 'IDLE':
      STARTED = true;
      try { YT_PLAYER.setPlaybackRate(PLAYBACK_RATE); } catch (_) {}
      YT_PLAYER.playVideo();
      if (AUDIO_MODE) doSync();                    // no preroll ad → sync at once (also jumps to a preset loop)
      else if (window.PlayerUI) PlayerUI.maybeShowSyncHint();
      break;
    case 'PRESYNC': doSync(); break;
    case 'PLAYING': YT_PLAYER.pauseVideo(); break;
    case 'PAUSED':  YT_PLAYER.playVideo(); break;
  }
  refreshTransport();
}

function refreshTransport() {
  const btn = document.getElementById('transport');
  if (!btn) return;
  const s = playerState();
  const labels = { IDLE: '▶ Play', PRESYNC: '▶ Sync', PLAYING: '⏸ Pause', PAUSED: '▶ Play' };
  const hints = {
    IDLE: MIX ? 'Press Play. The record and your drums start together.'
        : AUDIO_MODE ? 'Press Play. The count-in leads you into bar 1.'
                     : 'Press Play. After any ad, tap Sync the moment the song starts.',
    PRESYNC: 'Ad running? Wait or Skip — then tap Sync when the song starts.',
    PLAYING: '',
    PAUSED: 'Paused.',
  };
  btn.textContent = labels[s];
  btn.disabled = !YT_READY;
  btn.classList.toggle('attention', s === 'PRESYNC');   // nudge toward Sync
  const hint = document.getElementById('hint');
  if (hint) hint.textContent = hints[s];
}

// Sync (mirrors the deployed player's onStartMusic): align the cursor to the
// video's CURRENT position via the known youtube_offset, so it's right no matter
// how long an ad ran. Re-anchoring (here and on resume / speed change) means a
// mistimed Sync self-corrects within one 250 ms sample.
function doSync() {
  if (!YT_READY) return;
  SYNCED = true;
  clkResync();
  if (LOOP_ON) seekToLoopStart();   // jump straight to the practice region once we're past the ad
  refreshTransport();
  if (window.PlayerUI) PlayerUI.maybeShowDelayHint();   // one-time first-Sync nudge
}

// ── Loop / section repeat ─────────────────────────────────────────────────────
// Repeat a [start..end] measure range. Timing is in score-seconds (the YT video
// time minus OFFSET), so a seek-back stays WITHIN the song and never replays the
// preroll ad. The loop is independent of Play/Sync: you still press Play, wait
// out any ad, and tap Sync — only then (and on each pass) do we seek.
let LOOP_ON = false;
let LOOP_FADE_BARS = 1;                     // measures of fade-in before / fade-out after the block (0 = hard cut)
let LOOP_START = 0, LOOP_END = 0;          // measure numbers, 1-based as printed — the repeat BLOCK
let LOOP_START_SEC = 0, LOOP_END_SEC = 0;  // score-seconds of the repeat block's edges (drive the repeat signs)
// The PLAY range extends the block by the fade bars on each side: we seek back to
// PLAY_START (fading the audio up to the block) and only loop once we pass PLAY_END
// (having faded the audio down past the block). The repeat signs stay on the block.
let LOOP_PLAY_START_SEC = 0, LOOP_PLAY_END_SEC = 0;
let LOOP_SEEK_SEC = 0;                      // where a loop-back seeks to (= PLAY_START)
let LOOP_SEEK_UNTIL = 0;                    // perf-seconds: suppress end-checks + sensor fusion while a seek settles
let LOOP_VOL = -1;                          // last YouTube volume we set (throttle: only call setVolume on an integer change)
const LOOP_EDGE_EPS = 0.02;                 // s kept below the end bar line so the bar never tips into the next measure

function measureByIndex(k) {
  return (SCORE_REF && SCORE_REF.measures.find(m => m.index === k)) || null;
}
function measureStartSec(m) { return SCHED.at(m.position[0] / m.position[1]); }
function measureEndSec(m) { return SCHED.at(m.position[0] / m.position[1] + m.duration[0] / m.duration[1]); }
function loopComputeSecs() {
  const a = measureByIndex(LOOP_START), b = measureByIndex(LOOP_END);
  if (!a || !b || !SCHED) return false;
  LOOP_START_SEC = measureStartSec(a);
  LOOP_END_SEC = measureEndSec(b);
  // Fade range: start the play F bars before the block (fade in) and run F bars past
  // it (fade out), clamped to the song. F=0 collapses PLAY to the block (hard loop).
  // EDGE CASE — block starts on the song's first measure: there are no bars before it
  // to fade in over, so preIdx clamps to firstIdx == LOOP_START, PLAY_START == block
  // start, and the fade-in length is 0. applyLoopFade then holds full volume from the
  // top (you can't fade in from before the recording). Same clamp on the tail end.
  const measures = SCORE_REF.measures;
  const firstIdx = measures[0].index, lastIdx = measures[measures.length - 1].index;
  const preIdx = Math.max(firstIdx, LOOP_START - LOOP_FADE_BARS);
  const postIdx = Math.min(lastIdx, LOOP_END + LOOP_FADE_BARS);
  const pre = measureByIndex(preIdx), post = measureByIndex(postIdx);
  LOOP_PLAY_START_SEC = pre ? measureStartSec(pre) : LOOP_START_SEC;
  LOOP_PLAY_END_SEC = post ? measureEndSec(post) : LOOP_END_SEC;
  LOOP_SEEK_SEC = LOOP_PLAY_START_SEC;
  return LOOP_END_SEC > LOOP_START_SEC;
}
function seekToLoopStart() {
  if (!LOOP_ON || !YT_READY) return;
  try { YT_PLAYER.seekTo(LOOP_SEEK_SEC + OFFSET, true); } catch (_) {}
  clkHardSet(LOOP_SEEK_SEC);                         // releases the monotonic latch so the bar may jump back
  LOOP_SEEK_UNTIL = performance.now() / 1000 + 0.6; // let the seek land before checking/fusing again
}

// Set the YouTube volume (0..100), throttled to integer changes so we don't spam
// the iframe with a postMessage every animation frame.
function setLoopVolume(v) {
  v = Math.max(0, Math.min(100, Math.round(v)));
  if (v === LOOP_VOL) return;
  LOOP_VOL = v;
  try { if (YT_PLAYER && YT_PLAYER.setVolume) YT_PLAYER.setVolume(v); } catch (_) {}
}
// Volume envelope across the play range: ramp 0→100 over [PLAY_START..block start],
// hold 100 across the block, ramp 100→0 over [block end..PLAY_END]. Called per frame
// with the smooth clock; a zero-length fade edge (block at the song edge) is full.
function applyLoopFade(t) {
  if (!LOOP_ON || LOOP_FADE_BARS <= 0) { setLoopVolume(100); return; }
  let v = 100;
  const inLen = LOOP_START_SEC - LOOP_PLAY_START_SEC;
  const outLen = LOOP_PLAY_END_SEC - LOOP_END_SEC;
  if (inLen > 1e-3 && t < LOOP_START_SEC) {
    v = 100 * Math.max(0, (t - LOOP_PLAY_START_SEC) / inLen);
  } else if (outLen > 1e-3 && t > LOOP_END_SEC) {
    v = 100 * Math.max(0, (LOOP_PLAY_END_SEC - t) / outLen);
  }
  setLoopVolume(v);
}
function restoreVolume() { setLoopVolume(100); }

// Draw (or clear) the loop markers at the block's edges: a BLACK musical repeat sign
// (thick|thin bar + two dots) at each edge — begin at the START measure's left barline,
// end at the END measure's right barline — plus a larger BLUE arrow just below the staff
// pointing into the loop. Drawn as an SVG overlay from MEASURE_BOXES so no re-render is
// needed when the loop changes.
const LOOP_BLUE = '#2f6fed';        // the arrows (app cue)
const LOOP_SIGN = NOTE_COLOR;       // the repeat sign — black, like the noteheads
function clearLoopMarkers() {
  for (const g of document.querySelectorAll('.loop-marker')) g.remove();
}
function repeatSign(box, x, kind) {
  // kind: 'begin' (bar on the left, dots to the right) | 'end' (dots left, bar right).
  // A normal staff-height musical repeat sign (NOT taller — a taller bar collides with
  // the measure number above), PLUS a blue triangle just BELOW the staff at the barline
  // pointing INTO the loop. The triangle sits in clear space (no notehead/stem lands on
  // a barline) and gives an at-a-glance start/end flag without a highlight wash.
  const g = document.createElementNS(SVG_NS, 'g');
  g.setAttribute('class', 'loop-marker');
  g.setAttribute('pointer-events', 'none');
  const yT = box.yTop, yB = box.yBottom, h = yB - yT;
  const dotY1 = yT + h * (1.5 / 4), dotY2 = yT + h * (2.5 / 4);
  const dir = kind === 'begin' ? 1 : -1;
  const thickW = 3.2, thinW = 1.2, gap = 2.6, dotGap = 5, dotR = 2.1;
  const thickX = kind === 'begin' ? x : x - thickW;          // thick bar hugs the barline
  const thinX = kind === 'begin' ? x + thickW + gap : x - thickW - gap - thinW;
  const dotX = kind === 'begin' ? thinX + thinW + dotGap : thinX - dotGap;
  const rect = document.createElementNS(SVG_NS, 'rect');
  rect.setAttribute('x', thickX); rect.setAttribute('y', yT);
  rect.setAttribute('width', thickW); rect.setAttribute('height', h);
  rect.setAttribute('fill', LOOP_SIGN);
  g.appendChild(rect);
  const line = document.createElementNS(SVG_NS, 'rect');
  line.setAttribute('x', thinX); line.setAttribute('y', yT);
  line.setAttribute('width', thinW); line.setAttribute('height', h);
  line.setAttribute('fill', LOOP_SIGN);
  g.appendChild(line);
  for (const dy of [dotY1, dotY2]) {
    const c = document.createElementNS(SVG_NS, 'circle');
    c.setAttribute('cx', dotX + dir * dotR); c.setAttribute('cy', dy);
    c.setAttribute('r', dotR); c.setAttribute('fill', LOOP_SIGN);
    g.appendChild(c);
  }
  // Larger inward-pointing blue arrow below the staff at the barline (▶ at the start,
  // ◀ at the end) — the prominent at-a-glance loop cue.
  const fy = yB + 5, fh = 16, fw = 15;
  const tipX = x + dir * fw;
  const tri = document.createElementNS(SVG_NS, 'polygon');
  tri.setAttribute('points', `${x},${fy} ${x},${fy + fh} ${tipX},${fy + fh / 2}`);
  tri.setAttribute('fill', LOOP_BLUE);
  g.appendChild(tri);
  box.svg.appendChild(g);
}
function drawLoopMarkers() {
  clearLoopMarkers();
  if (!LOOP_ON || !MEASURE_BOXES.length) return;
  const startBox = MEASURE_BOXES.find(b => b.index === LOOP_START);
  const endBox = MEASURE_BOXES.find(b => b.index === LOOP_END);
  if (startBox) repeatSign(startBox, startBox.x0, 'begin');
  if (endBox) repeatSign(endBox, endBox.x1, 'end');
}
function refreshLoopBtn() {
  const btn = document.getElementById('loopbtn');
  if (!btn) return;
  btn.textContent = LOOP_ON ? `Loop ${LOOP_START}–${LOOP_END}` : 'Loop';
  btn.classList.toggle('on', LOOP_ON);
}
function applyLoop() {
  const hint = document.getElementById('loopHint');
  const setHint = m => { if (hint) hint.textContent = m; };
  if (!SCHED) { setHint('This song has no synced timing to loop.'); return; }
  const n = SCORE_REF ? SCORE_REF.measures.length : 0;
  const sEl = document.getElementById('loopStart'), eEl = document.getElementById('loopEnd');
  const fEl = document.getElementById('loopFade');
  let s = parseInt(sEl && sEl.value, 10), e = parseInt(eEl && eEl.value, 10);
  if (!Number.isFinite(s) || !Number.isFinite(e)) { setHint('Enter a start and end bar.'); return; }
  s = Math.max(1, Math.min(n, s)); e = Math.max(1, Math.min(n, e));
  if (s > e) { const t = s; s = e; e = t; }   // the first loop bar is ALWAYS ≤ the last (reversed input is swapped)
  let f = parseInt(fEl && fEl.value, 10);
  if (!Number.isFinite(f) || f < 0) f = 0;
  f = Math.min(4, f);
  LOOP_START = s; LOOP_END = e; LOOP_FADE_BARS = f;
  if (sEl) sEl.value = s; if (eEl) eEl.value = e; if (fEl) fEl.value = f;
  if (!loopComputeSecs()) { setHint('Could not set that range.'); return; }
  LOOP_ON = true;
  setHint(`Looping bars ${s}–${e}${f > 0 ? ` · fade ${f} bar${f > 1 ? 's' : ''}` : ''}.`);
  refreshLoopBtn();
  drawLoopMarkers();
  if (SYNCED && IS_PLAYING) seekToLoopStart();   // already playing → jump to the region now
}
function clearLoop() {
  LOOP_ON = false;
  const hint = document.getElementById('loopHint');
  if (hint) hint.textContent = '';
  refreshLoopBtn();
  drawLoopMarkers();
  restoreVolume();   // loop off → back to full volume
}

function setRate(delta) {
  RATE_IDX = Math.max(0, Math.min(RATES.length - 1, RATE_IDX + delta));
  PLAYBACK_RATE = RATES[RATE_IDX];
  try { if (YT_PLAYER) YT_PLAYER.setPlaybackRate(PLAYBACK_RATE); } catch (_) {}
  if (SYNCED) clkResync();   // re-anchor at the new rate so the bar doesn't lurch
  const el = document.getElementById('rate');
  if (el) el.textContent = BASE_BPM ? Math.round(PLAYBACK_RATE * BASE_BPM) + ' bpm'
                                    : Math.round(PLAYBACK_RATE * 100) + '%';
}

// Audio mode: an <audio> element plays at any rate (pitch preserved), so speed
// steps are 5 BPM from 60 up to the recording's tempo + 10 — a tempo ladder for
// practice (90 → 95 → … → 115). ?bpm=90 opens at that step.
function setupBpmSteps(bpm) {
  BASE_BPM = bpm;
  const steps = [];
  for (let b = 60; b <= bpm + 10 + 1e-9; b += 5) steps.push(b);
  if (!steps.includes(bpm)) steps.push(bpm);
  steps.sort((a, b) => a - b);
  RATES = steps.map(b => b / bpm);
  RATE_IDX = steps.indexOf(bpm);
  const want = parseFloat(new URLSearchParams(location.search).get('bpm'));
  if (want > 0) {
    let best = 0;
    steps.forEach((b, i) => { if (Math.abs(b - want) < Math.abs(steps[best] - want)) best = i; });
    RATE_IDX = best;
  }
  setRate(0);
}

function fmtTime(s) {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60), sec = Math.floor(s % 60);
  return m + ':' + (sec < 10 ? '0' : '') + sec;
}

function updateStatus(t) {
  const el = document.getElementById('status');
  if (!el || !MEASURE_TIMELINE.length) return;
  let i = 0;
  while (i < MEASURE_TIMELINE.length - 1 && MEASURE_TIMELINE[i + 1].sec <= t) i++;
  let section = '';
  for (let k = i; k >= 0; k--) { if (MEASURE_TIMELINE[k].marker) { section = MEASURE_TIMELINE[k].marker; break; } }
  let ytNow = t + OFFSET, ytDur = 0;
  try { ytNow = YT_PLAYER.fileTime ? YT_PLAYER.fileTime() : YT_PLAYER.getCurrentTime(); ytDur = YT_PLAYER.getDuration(); } catch (_) {}
  const parts = [`Bar ${MEASURE_TIMELINE[i].idx}/${MEASURE_TIMELINE.length}`];
  const chorus = YT_PLAYER && YT_PLAYER.sectionLabel ? YT_PLAYER.sectionLabel() : '';
  if (chorus) parts.unshift(chorus);
  if (section) parts.push(section);
  parts.push(`${fmtTime(ytNow)} / ${fmtTime(ytDur)}`);
  el.textContent = parts.join('  ·  ');
}

function onPlayerStateChange(isPlaying) {
  // A loop-back seek makes YT flicker through BUFFERING/PAUSED before it
  // resumes PLAYING. That transient is NOT a real pause: don't let it flip
  // the transport button back to "Play" or re-anchor the clock to a stale
  // pre-seek time (the seek already hard-set the clock to the loop start).
  const loopSeeking = LOOP_ON && performance.now() / 1000 < LOOP_SEEK_UNTIL;
  IS_PLAYING = isPlaying;
  if (IS_PLAYING) STARTED = true;            // play via the app button OR YouTube's own play → advance the button to Sync
  if (IS_PLAYING && SYNCED && !loopSeeking) clkResync();
  if (loopSeeking && !IS_PLAYING) return;    // keep showing "⏸ Pause" across the seam
  refreshTransport();
}

// Self-hosted recording: an <audio> element wearing the small slice of the YT
// IFrame API the transport/clock/loop code calls, so everything downstream is
// shared. The dock's video box is hidden (nothing to show).
function initAudio(audio) {
  const src = audio.src;
  AUDIO_MODE = true;
  const box = document.getElementById('yt');
  if (box) box.style.display = 'none';
  const a = new Audio();
  a.preload = 'auto';
  a.preservesPitch = true;                   // slow-down practice keeps the key
  a.src = src;
  // Repeats: `order[p]` is the chart bar heard in performed bar p (1-based chart
  // index), `points[p]` its start in the file. getCurrentTime() reports CHART time,
  // so at a repeat the clock sees a big backward residual and hard-sets — the cursor
  // jumps back to bar 1 by itself. seekTo(chart time) lands in the chorus that's
  // playing now (so a practice loop stays in the current chorus).
  const order = audio.order, P = order ? order.length : 0, pts = audio.points;
  const off = Number(audio.offset) || 0;
  const barLen = P ? pts[1] - pts[0] : 0;
  const perfIndex = (ta) => {
    let p = 0;
    while (p < P - 1 && pts[p + 1] <= ta) p++;
    return p;
  };
  const toChart = (ta) => {
    if (!P || ta < pts[0]) return ta;
    const p = perfIndex(ta);
    const f = Math.min(1.5, (ta - pts[p]) / (pts[p + 1] - pts[p]));
    return off + (order[p] - 1 + f) * barLen;
  };
  // Pass number of each performed bar: a new pass starts wherever the chart bar
  // number goes DOWN (bar 32 → bar 1 is a new chorus).
  const pass = [];
  for (let p = 0, k = 0; p < P; p++) { if (p && order[p] < order[p - 1]) k++; pass.push(k); }
  const toFile = (tc) => {
    if (!P || tc < off) return tc;
    const c = Math.floor((tc - off) / barLen) + 1, f = (tc - off) / barLen - (c - 1);
    const now = a.currentTime < pts[0] ? 0 : pass[perfIndex(a.currentTime)];
    let best = -1;
    for (let p = 0; p < P; p++) {
      if (order[p] !== c) continue;
      // Prefer this bar in the pass that's playing now; else the nearest pass.
      const score = Math.abs(pass[p] - now) * 1e6 + Math.abs(pts[p] - a.currentTime);
      const bestScore = best < 0 ? Infinity : Math.abs(pass[best] - now) * 1e6 + Math.abs(pts[best] - a.currentTime);
      if (score < bestScore) best = p;
    }
    return best < 0 ? tc : pts[best] + f * (pts[best + 1] - pts[best]);
  };
  const sections = audio.sections || [];      // [{bar: performed bar (1-based), label}]
  YT_PLAYER = {
    getCurrentTime: () => toChart(a.currentTime),
    getDuration: () => a.duration || 0,
    fileTime: () => a.currentTime,
    // End (chart time) of the bar being heard: the smooth clock must not predict
    // past it, or at a repeat it would run into the NEXT chart bar (bar 33) for a few
    // frames before the sample pulls it back to bar 1 — a visible flash/scroll jump.
    chartCap: () => {
      if (!P || a.currentTime < pts[0]) return Infinity;
      const p = perfIndex(a.currentTime);
      if (p === P - 1 || order[p + 1] === order[p] + 1) return Infinity;   // only at a jump
      return off + order[p] * barLen;
    },
    sectionLabel: () => {
      if (!P || a.currentTime < pts[0]) return '';
      const p = perfIndex(a.currentTime) + 1;
      let lab = '';
      for (const s of sections) if (s.bar <= p) lab = s.label;
      return lab;
    },
    seekTo: (t) => { a.currentTime = Math.max(0, toFile(t)); },
    playVideo: () => { a.play().catch(e => console.warn('audio play failed', e)); },
    pauseVideo: () => a.pause(),
    setPlaybackRate: (r) => { a.playbackRate = r; },
    setVolume: (v) => { a.volume = Math.max(0, Math.min(1, v / 100)); },
  };
  a.addEventListener('playing', () => onPlayerStateChange(true));
  a.addEventListener('pause', () => { if (!a.__hold) onPlayerStateChange(false); });
  a.addEventListener('ended', () => onPlayerStateChange(false));
  a.addEventListener('seeked', () => { if (IS_PLAYING && SYNCED) clkResync(); });
  if (audio.video) { initVideoFollow(a, audio.video); return; }
  YT_READY = true;                           // the button's click is the user gesture play() needs
  refreshTransport();
}

// Mix mode (score.audio.video = YouTube id): the original record plays in the dock's
// video box and the drum file follows it. The file is laid out on the VIDEO's
// timeline (file second t = video second t), so following is just keeping the two
// clocks equal. The cursor still reads the audio element (repeats, loops, sections
// all keep working); the video is the master the audio is slaved to.
let MIX = null;
function initVideoFollow(a, videoId) {
  const shim = YT_PLAYER;
  let yt = null, ytState = -1, base = 1;
  const lv = { rec: 1, drums: 1, fade: 1 };
  const applyVol = () => {
    a.volume = Math.max(0, Math.min(1, lv.drums * lv.fade));
    try { if (yt) yt.setVolume(Math.round(100 * lv.rec * lv.fade)); } catch (_) {}
  };
  const PLAYING = 1, ENDED = 0;
  const hold = () => { if (!a.paused) { a.__hold = true; a.pause(); } };
  const release = () => { a.__hold = false; };
  // YouTube's getCurrentTime is quantised (it lags, then jumps), so the drift
  // a - yt is over-estimated between updates; the smallest recent sample is the truth.
  let win = [];
  const follow = () => {
    if (!yt || !yt.getCurrentTime) return;
    const vt = yt.getCurrentTime();
    if (ytState === PLAYING) {
      if (a.paused && a.__hold) { a.currentTime = vt; release(); a.play().catch(() => {}); win = []; return; }
      if (a.paused) return;
      const now = performance.now();
      win.push([now, a.currentTime - vt]);
      win = win.filter(w => now - w[0] < 1200);
      if (win.length < 4) return;
      const drift = Math.min(...win.map(w => w[1]));
      if (Math.abs(drift) > 0.25) { a.currentTime = vt; win = []; a.playbackRate = base; return; }
      const nudge = Math.abs(drift) < 0.015 ? 0 : Math.max(-0.03, Math.min(0.03, drift * 0.4));
      a.playbackRate = base * (1 - nudge);
    } else if (!a.paused) {
      if (ytState === ENDED) a.pause();            // the record ended: stop the drums too
      else hold();                                  // buffering / ad / paused in the video itself: wait for it
    }
  };
  YT_PLAYER = Object.assign({}, shim, {
    playVideo: () => {
      a.play().catch(e => console.warn('audio play failed', e));   // inside the tap: unlocks iOS audio
      if (yt) yt.playVideo();
      if (ytState !== PLAYING) hold();
    },
    pauseVideo: () => { release(); a.pause(); if (yt) yt.pauseVideo(); },
    seekTo: (t) => { shim.seekTo(t); if (yt) yt.seekTo(a.currentTime, true); win = []; },
    setPlaybackRate: (r) => { base = r; a.playbackRate = r; try { yt.setPlaybackRate(r); } catch (_) {} },
    setVolume: (v) => { lv.fade = Math.max(0, Math.min(1, v / 100)); applyVol(); },
  });
  MIX = {
    set: (k, v) => { lv[k] = v; applyVol(); },
    get: (k) => lv[k],
  };
  window.onYouTubeIframeAPIReady = function () {
    yt = new YT.Player('yt', {
      videoId, width: 160, height: 90,
      playerVars: { playsinline: 1 },
      events: {
        onReady: () => { applyVol(); YT_READY = true; refreshTransport(); setInterval(follow, 100); },
        onStateChange: (e) => {
          ytState = e.data;
          // Play/pause pressed in the video box itself: carry the drums along.
          if (ytState === PLAYING && a.paused && !a.__hold) { a.currentTime = yt.getCurrentTime(); a.play().catch(() => {}); }
          follow();
        },
      },
    });
  };
  const tag = document.createElement('script');
  tag.src = 'https://www.youtube.com/iframe_api';
  document.head.appendChild(tag);
  const box = document.getElementById('yt');
  if (box) box.style.display = '';
  mountMixSliders();
}

// Two volume sliders (record / drums) beside the video box, mix mode only.
function mountMixSliders() {
  const box = document.getElementById('yt');
  if (!box || document.getElementById('mix')) return;
  const el = document.createElement('div');
  el.id = 'mix';
  el.innerHTML = ['rec', 'drums'].map(k =>
    `<label><span>${k === 'rec' ? 'Record' : 'Drums'}</span>` +
    `<input type="range" min="0" max="100" value="100" data-k="${k}" aria-label="${k === 'rec' ? 'Record' : 'Drums'} volume"></label>`).join('');
  el.addEventListener('input', e => {
    const k = e.target.dataset && e.target.dataset.k;
    if (k && MIX) MIX.set(k, e.target.value / 100);
  });
  box.parentNode.insertBefore(el, box);
}

function initYt(videoId) {
  window.onYouTubeIframeAPIReady = function () {
    YT_PLAYER = new YT.Player('yt', {
      videoId: videoId, width: 160, height: 90,
      playerVars: { playsinline: 1 },
      events: {
        onReady: () => { YT_READY = true; refreshTransport(); },
        onStateChange: (e) => onPlayerStateChange(e.data === YT.PlayerState.PLAYING),
      },
    });
  };
  const tag = document.createElement('script');
  tag.src = 'https://www.youtube.com/iframe_api';
  document.head.appendChild(tag);
}

function wireControls() {
  const t = document.getElementById('transport');
  if (t) t.addEventListener('click', onTransport);
  const slower = document.getElementById('slower');
  const faster = document.getElementById('faster');
  if (slower) slower.addEventListener('click', () => setRate(-1));
  if (faster) faster.addEventListener('click', () => setRate(+1));

  // Tap the score to peek at the cursor (when the line mode is "Peek").
  const scoreEl = document.getElementById('score');
  if (scoreEl) scoreEl.addEventListener('pointerdown', peekCursor);

  // Gear → shared settings panel.
  if (window.PlayerUI) PlayerUI.mount({
    slot: document.getElementById('gear-slot'),
    viewSwitch: { mode: 'teleprompter' },
    defaults: { lineMode: 'on' },                  // the teleprompter cursor is on by default
    show: { print: true, lyrics: true },
    on: {
      lineMode: () => applyLineMode(),
      delay: () => {},                             // read live in the bar loop
      lyrics: () => rerenderScore(),              // re-render with/without the lyric line
      print: (orient) => printNow(orient),
    },
  });

  // Loop popover: toggle on its button, close on any outside click.
  const loopBtn = document.getElementById('loopbtn');
  const loopMenu = document.getElementById('loopmenu');
  if (loopBtn && loopMenu) {
    loopBtn.addEventListener('click', e => { e.stopPropagation(); loopMenu.hidden = !loopMenu.hidden; });
    document.addEventListener('click', e => {
      if (!loopMenu.hidden && !loopMenu.contains(e.target) && e.target !== loopBtn) loopMenu.hidden = true;
    });
  }
  const la = document.getElementById('loopApply');
  if (la) la.addEventListener('click', applyLoop);
  const lc = document.getElementById('loopClear');
  if (lc) lc.addEventListener('click', clearLoop);

  // Fade-bars change: re-apply so the play range, hint, and (if playing) seek update.
  const fade = document.getElementById('loopFade');
  if (fade) fade.addEventListener('change', () => { if (LOOP_ON) applyLoop(); });
}

function buildMeasureTimeline(score) {
  MEASURE_TIMELINE = [];
  if (!SCHED) return;
  for (const m of score.measures) {
    MEASURE_TIMELINE.push({ sec: SCHED.at(m.position[0] / m.position[1]), idx: m.index, marker: m.marker || '' });
  }
}

let _resizeTimer = null;
function onResize() {
  if (_printing) return;   // print re-renders manage their own sizing
  if (!SCORE_REF) return;
  clearTimeout(_resizeTimer);
  _resizeTimer = setTimeout(() => {
    renderScore(SCORE_REF, document.getElementById('score'));
    if (SCHED && ROWS.length) makeBar();   // re-attach the bar to the fresh rows
    drawLoopMarkers();                     // re-draw the repeat signs after the rebuild
  }, 200);
}

// ── Print to Letter ───────────────────────────────────────────────────────────
// Re-lay the score forcing 4 bars/row (a phone-width screen is in 2-bar mode, but
// the printout always wants the full structure), then `.row svg { width:100% }`
// scales each system down to the page width. PORTRAIT is the default (Pawel fits three
// portrait pages on the stand vs. two landscape); LANDSCAPE stays available for ~1.3×
// larger staves. The chosen orientation is written into an injected `@page` rule before
// printing, along with the running footer (Artist — Title · page N / total). enterPrint/exitPrint are idempotent and reached three
// ways for cross-browser cover: the Print buttons, beforeprint/afterprint (desktop),
// and a matchMedia('print') change (iPad Safari). Print also uses a tighter row crop
// (PRINT_ROW_HEIGHT) so rows pack closer vertically — fewer pages.
let _printing = false;
// PORTRAIT is the default: Pawel fits three portrait pages side by side on the music
// stand (≈ a whole song at a glance) vs. only two in landscape. The staff is smaller
// than landscape's, but the print palette (darker, heavier lines) keeps it legible.
let PRINT_ORIENTATION = 'portrait';    // 'portrait' (default) | 'landscape'

// Quote a string as a CSS <string> token for use in `content:`.
function cssQuote(s) {
  return '"' + String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

// Write the page orientation + margins + a running footer into an injected stylesheet
// so the browser's print picks them up (a static @page can't be toggled at runtime).
// The footer lives in the page's BOTTOM MARGIN (an @page margin box), so it costs zero
// score space, yet repeats on every page with "Artist — Title · page N / total" — so a
// shuffled stack of printed pages can be reordered. counter(page)/counter(pages) and
// @page margin boxes are honoured by Chrome's print engine (verified) — Pawel's browser.
function setPageStyle(orientation) {
  let el = document.getElementById('page-style');
  if (!el) { el = document.createElement('style'); el.id = 'page-style'; document.head.appendChild(el); }
  const s = SCORE_REF;
  const label = s ? `${s.artist} — ${s.title}   ·   ` : '';
  const foot = cssQuote(label) + ' "page " counter(page) " / " counter(pages)';
  // `no_page_footer`: a one-page chart needs no "page 1 / 1".
  // score.print_footer === 'right' (WoM, 2026-12-29): quieter, bigger footer in the outer
  // corner where you look when sorting sheets — "Title · Artist   N / M", 10.5 pt regular.
  const rightFoot = s && s.print_footer === 'right';
  const footBox = (s && s.no_page_footer) ? '' : rightFoot
    ? ' @bottom-right { content: ' + cssQuote(s.title + ' · ' + s.artist + '  ') +
      ' counter(page) " / " counter(pages); font: 10.5pt Georgia, serif; color: #000; vertical-align: top; }'
    : ' @bottom-center { content: ' + foot + '; font: bold 8pt Arial, sans-serif; color: #000;' +
      ' vertical-align: top; }';
  // Paper size: US Letter is the default; A4 for metric printers (gear → Print).
  const paper = (window.PlayerUI && PlayerUI.paper && PlayerUI.paper() === 'a4') ? 'A4' : 'letter';
  // Margins as tight as is physically printable so the 4 bars stretch edge-to-edge and
  // more rows pack per page — Pawel wants every bit of the sheet used. Most consumer
  // printers can't image the outer ~0.1in (hardware clip), so 0.1in L/R is about the
  // safe floor; top is just a hairline. The bottom needs MORE: a printer's unprintable
  // bottom band (~0.25–0.4in) was clipping the footer when it sat in a 0.3in margin, so
  // reserve 0.5in (the conventional safe bottom) and pin the footer to the TOP of that
  // band (vertical-align) so it sits ~0.5in up — clear of the hardware clip — while the
  // running footer (Artist — Title · page N / total) still lets a shuffled stack reorder.
  // score.print_margin_in: wider L/R/top margins (printers can't image the outer ~0.2in).
  const pm = (window.SCORE && window.SCORE.print_margin_in) || 0.1;
  el.textContent =
    '@page { size: ' + paper + ' ' + orientation + '; margin: ' + pm + 'in ' + pm + 'in 0.5in ' + pm + 'in;' +
    footBox + ' }';
}

function enterPrint(orientation) {
  if (orientation) PRINT_ORIENTATION = orientation;
  setPageStyle(PRINT_ORIENTATION);
  if (_printing || !SCORE_REF) return;
  _printing = true;
  if (BAR_RECT) BAR_RECT.style.display = 'none';
  renderScore(SCORE_REF, document.getElementById('score'), { print: true });
  drawLoopMarkers();
}

function exitPrint() {
  if (!_printing || !SCORE_REF) return;
  _printing = false;
  renderScore(SCORE_REF, document.getElementById('score'));   // back to screen width
  if (SCHED && ROWS.length) { makeBar(); if (BAR_RECT) BAR_RECT.style.display = ''; }
  drawLoopMarkers();
}

function setupPrint(score) {
  const hdr = document.getElementById('print-header');
  if (hdr) {
    const bpm = score.tempo_changes[0]?.bpm;
    const sub = [`${score.measures.length} bars`];
    if (bpm) sub.push(`${bpm} bpm`);
    const meters = [...new Set((score.measures || []).map(m => m.time_sig.join('/')))];
    if (meters.length) sub.push(meters.join(', '));
    if (score.drummer) sub.push(score.drummer);
    hdr.innerHTML =
      `<div class="pt"></div><div class="ps"></div>`;
    hdr.querySelector('.pt').textContent = `${score.artist} — ${score.title}`;
    hdr.querySelector('.ps').textContent = sub.join('  ·  ');
  }
  // Print is triggered from the gear panel (printNow); here we just set up the
  // header, the default page style, and the browser print-event hooks.
  setPageStyle(PRINT_ORIENTATION);                        // sensible default for a direct Ctrl+P
  window.addEventListener('beforeprint', () => enterPrint());
  window.addEventListener('afterprint', exitPrint);
  const mq = window.matchMedia && window.matchMedia('print');
  if (mq) {
    const onChange = e => { if (e.matches) enterPrint(); else exitPrint(); };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);   // older Safari
  }
}

function boot() {
  const score = window.SCORE;
  if (!score) {
    const h = document.getElementById('heading');
    if (h) h.textContent = 'No window.SCORE — load a score_*.js first.';
    return;
  }
  SCORE_REF = score;
  document.title = `${score.artist} — ${score.title}`;
  // ?map=1 / ?map=0 deep-links (and overrides) the print song-map page setting, so a
  // print-with-map can be shared/bookmarked; otherwise the gear-panel toggle decides.
  const mapParam = new URLSearchParams(location.search).get('map');
  if ((mapParam === '1' || mapParam === '0') && window.PlayerUI) PlayerUI.setRoadmap(mapParam === '1');
  // ?paper=letter|a4 deep-links (and overrides) the print paper size; otherwise the
  // gear-panel picker decides. Lets a print be shared/bookmarked and aids headless verify.
  const paperParam = (new URLSearchParams(location.search).get('paper') || '').toLowerCase();
  if ((paperParam === 'letter' || paperParam === 'a4') && window.PlayerUI) PlayerUI.setPaper(paperParam);
  const st = document.getElementById('status');
  // The status line shows the song before play and the live bar/section readout
  // once the cursor is running (updateStatus overwrites it).
  if (st) st.textContent = `${score.artist} — ${score.title}`;

  // Timing before render — renderRow reads SCHED to lay down the cursor anchors.
  SCHED = buildSecondsAt(score);
  OFFSET = SCHED ? SCHED.offset : 0;
  buildMeasureTimeline(score);

  renderScore(score, document.getElementById('score'));

  // ?probe=1 — report the worst within-row cursor-velocity spread (smoothness check).
  if (new URLSearchParams(location.search).get('probe') && ROWS.length) {
    const spreads = ROWS.map((row, ri) => {
      const t0 = row.startSec, t1 = row.endSec, N = 400, dt = (t1 - t0) / N;
      if (!(dt > 0)) return 0;
      let vmin = Infinity, vmax = -Infinity;
      for (let k = 0; k < N; k++) {
        const v = (xAtTime(row, t0 + (k + 1) * dt) - xAtTime(row, t0 + k * dt)) / dt;
        vmin = Math.min(vmin, v); vmax = Math.max(vmax, v);
      }
      const mean = (xAtTime(row, t1) - xAtTime(row, t0)) / (t1 - t0);
      return mean > 0 ? (vmax - vmin) / mean * 100 : 0;
    });
    const worst = Math.max(...spreads), worstRow = spreads.indexOf(worst);
    const body = spreads.slice(1);   // exclude the intro row (clef + meter change)
    const worstBody = Math.max(...body), worstBodyRow = spreads.indexOf(worstBody);
    const st0 = document.getElementById('status');
    if (st0) st0.textContent = `probe: worst spread ${worst.toFixed(1)}% (row ${worstRow}); excl. intro ${worstBody.toFixed(1)}% (row ${worstBodyRow}) of ${ROWS.length}`;
  }

  wireControls();
  setupPrint(score);
  window.addEventListener('resize', onResize);

  if (SCHED && ROWS.length && (score.audio || score.youtube_id)) {
    makeBar();
    applyLineMode();
    if (score.audio) {
      initAudio(score.audio);
      const tc = (score.tempo_changes || [])[0];
      const bpm0 = score.audio.bpm || (tc && tc.bpm);   // audio.bpm: a GarageBand export at its own tempo
      if (bpm0 && !score.audio.video) setupBpmSteps(bpm0);   // the video can't follow fine speed steps
    }
    else initYt(score.youtube_id);
    startBarLoop();
  }
  refreshTransport();

  // ?print=landscape|portrait — auto-open the print dialog (used by the conveyor's
  // "Print" action, which hands off to this sheet view).
  const pParam = (new URLSearchParams(location.search).get('print') || '').toLowerCase();
  if (pParam === 'landscape' || pParam === 'portrait') setTimeout(() => printNow(pParam), 200);

  // Optional ?loop=<start>-<end>[&fade=<n>] deep link (e.g. ?song=14_6&loop=27-30):
  // pre-set a practice loop so it can be shared/bookmarked. Takes effect on the next
  // Sync. The blue repeat signs render immediately.
  const params = new URLSearchParams(location.search);
  const lp = (params.get('loop') || '').match(/^(\d+)-(\d+)$/);
  if (lp && SCHED) {
    const sEl = document.getElementById('loopStart'), eEl = document.getElementById('loopEnd');
    const fEl = document.getElementById('loopFade');
    if (sEl) sEl.value = lp[1];
    if (eEl) eEl.value = lp[2];
    const fade = params.get('fade');
    if (fEl && fade != null && /^\d+$/.test(fade)) fEl.value = fade;
    applyLoop();
  }
}

// Apply the per-song edit overlay (overrides_<id>_<part>.json) onto window.SCORE
// before boot() reads/renders it, so edits show in the notation and the drum key.
function startWithOverrides() {
  const p = (window.PlayerUI && PlayerUI.loadAndApplyOverrides) ? PlayerUI.loadAndApplyOverrides() : Promise.resolve();
  p.then(boot, boot);   // never let an overlay error block rendering
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', startWithOverrides);
} else {
  startWithOverrides();
}
