// Turns a demo recording (scripts/demo/record.mjs) into an animated SVG for the README:
// two terminals, the agent's on top and yours below. Pure CSS animation, no script, so it
// plays inside GitHub's <img>. Output is the recorded text; only the timing is staged.
//
//   node scripts/demo/render-svg.mjs docs/demo.json docs/demo.svg

import fs from 'node:fs';

const [input = 'docs/demo.json', output = 'docs/demo.svg'] = process.argv.slice(2);
const cast = JSON.parse(fs.readFileSync(input, 'utf8'));

const CW = 8.4; // character width at 14px
// As wide as the longest recorded line (80 to 130 columns); longer lines wrap like a terminal.
const allText = [cast.prompt + cast.agent.command, ...cast.agent.output.map(c => c.text), ...cast.you.flatMap(y => [cast.prompt + y.command, y.output])].join('\n');
const COLS = Math.min(130, Math.max(80, ...allText.replace(/\x1b\[[0-9;]*m/g, '').split('\n').map(l => l.length)));
const LH = 19; // line height
const PAD = 16;
const TITLE = 26; // pane title bar
const GAP = 12;
const TYPE = 0.045; // seconds per typed character
const HOLD = 4; // seconds the last frame stays before the loop restarts

const C = {
  bg: '#0d1117',
  pane: '#161b22',
  border: '#30363d',
  title: '#8b949e',
  text: '#e6edf3',
  dim: '#8b949e',
  prompt: '#7ee787',
  red: '#ff7b72',
  green: '#7ee787',
  yellow: '#e3b341',
};
const SGR = { 31: C.red, 32: C.green, 33: C.yellow, 90: C.dim };

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Split text with ANSI colour codes into lines of styled runs, wrapped at COLS. */
function styledLines(text) {
  const lines = [];
  let line = [];
  let len = 0;
  let style = { color: C.text, bold: false };
  const push = s => {
    if (!s) return;
    const last = line[line.length - 1];
    if (last && last.color === style.color && last.bold === style.bold) last.s += s;
    else line.push({ ...style, s });
  };
  for (const part of text.replace(/\r/g, '').split(/(\x1b\[[0-9;]*m|\n)/)) {
    if (part === '\n') {
      lines.push(line);
      line = [];
      len = 0;
    } else if (part.startsWith('\x1b[')) {
      for (const code of part.slice(2, -1).split(';').map(Number)) {
        if (code === 0) style = { color: C.text, bold: false };
        else if (code === 1) style = { ...style, bold: true };
        else if (code === 2) style = { ...style, color: C.dim };
        else if (SGR[code]) style = { ...style, color: SGR[code] };
      }
    } else {
      let rest = part;
      while (len + rest.length > COLS) {
        push(rest.slice(0, COLS - len));
        rest = rest.slice(COLS - len);
        lines.push(line);
        line = [];
        len = 0;
      }
      push(rest);
      len += rest.length;
    }
  }
  if (line.length || !lines.length) lines.push(line); // an empty input is one blank row
  return lines;
}

// ---- the timeline: every row gets the time (s) it appears ----
const agentRows = [];
const youRows = [];
let t = 0.8;
const typed = (rows, command) => {
  rows.push({ kind: 'cmd', command, at: t });
  t += command.length * TYPE + 0.4;
};

typed(agentRows, cast.agent.command);
const start = t;
let lastT = 0;
let pending = '';
for (const chunk of cast.agent.output) {
  // Stage the recorded gaps, but no gap longer than 1.6 s.
  t = start + Math.min(chunk.t / 1000, lastT + 1.6);
  lastT = t - start;
  pending += chunk.text;
  const parts = pending.split('\n');
  pending = parts.pop();
  for (const p of parts) for (const runs of styledLines(p)) agentRows.push({ kind: 'out', runs, at: t });
}
if (pending) for (const runs of styledLines(pending)) agentRows.push({ kind: 'out', runs, at: t });
// Drop trailing blank rows.
while (agentRows.length && agentRows[agentRows.length - 1].kind === 'out' && !agentRows[agentRows.length - 1].runs.length) agentRows.pop();

t += 1.4;
for (const step of cast.you) {
  typed(youRows, step.command);
  const rows = styledLines(step.output.replace(/\n+$/, ''));
  rows.forEach((runs, i) => youRows.push({ kind: 'out', runs, at: t + i * 0.035 }));
  t += rows.length * 0.035 + 1.8;
}
youRows.push({ kind: 'prompt', at: t - 1.2 });
agentRows.push({ kind: 'prompt', at: t - 0.9 }); // the paused command ended with the kill
const TOTAL = t + HOLD;

// ---- layout ----
const width = Math.round(PAD * 2 + COLS * CW + 24);
const paneW = width - PAD * 2;
const agentH = TITLE + 12 + agentRows.length * LH + 8;
const youH = TITLE + 12 + youRows.length * LH + 8;
const height = PAD + agentH + GAP + youH + PAD;

const pct = s => Math.min(100, (s / TOTAL) * 100).toFixed(3);
let css = '';
let n = 0;
/** A class that makes an element appear at `at` seconds and stay until the loop ends. */
function appear(at) {
  const name = `a${n++}`;
  css += `@keyframes ${name}{0%,${pct(at)}%{opacity:0}${(+pct(at) + 0.001).toFixed(3)}%,100%{opacity:1}}.${name}{animation:${name} ${TOTAL.toFixed(2)}s linear infinite}`;
  return name;
}
/** A cover that slides off `chars` characters one at a time, starting at `at`. */
function typing(at, chars) {
  const name = `t${n++}`;
  const end = at + chars * TYPE;
  css += `@keyframes ${name}{0%,${pct(at)}%{transform:translateX(0);animation-timing-function:steps(${chars},end)}${pct(end)}%,100%{transform:translateX(${(chars * CW).toFixed(1)}px)}}.${name}{animation:${name} ${TOTAL.toFixed(2)}s linear infinite}`;
  return name;
}

function pane(x, y, h, label, rows) {
  let s = `<rect x="${x}" y="${y}" width="${paneW}" height="${h}" rx="8" fill="${C.pane}" stroke="${C.border}"/>`;
  s += `<circle cx="${x + 16}" cy="${y + 13}" r="5" fill="#ff5f57"/><circle cx="${x + 32}" cy="${y + 13}" r="5" fill="#febc2e"/><circle cx="${x + 48}" cy="${y + 13}" r="5" fill="#28c840"/>`;
  s += `<text x="${x + paneW / 2}" y="${y + 17}" text-anchor="middle" fill="${C.title}" class="ttl">${esc(label)}</text>`;
  s += `<line x1="${x}" y1="${y + TITLE}" x2="${x + paneW}" y2="${y + TITLE}" stroke="${C.border}"/>`;
  const tx = x + 12;
  rows.forEach((row, i) => {
    const by = y + TITLE + 12 + i * LH + 14;
    if (row.kind === 'cmd') {
      const promptW = cast.prompt.length * CW;
      const cmdW = row.command.length * CW;
      s += `<g class="${appear(row.at)}">`;
      s += `<text x="${tx}" y="${by}" fill="${C.prompt}">${esc(cast.prompt)}</text>`;
      s += `<text x="${tx + promptW}" y="${by}" fill="${C.text}" textLength="${cmdW.toFixed(1)}" lengthAdjust="spacing">${esc(row.command)}</text>`;
      s += `<rect class="${typing(row.at + 0.25, row.command.length)}" x="${tx + promptW}" y="${by - 14}" width="${(cmdW + CW).toFixed(1)}" height="${LH}" fill="${C.pane}"/>`;
      s += '</g>';
    } else if (row.kind === 'prompt') {
      s += `<text class="${appear(row.at)}" x="${tx}" y="${by}" fill="${C.prompt}">${esc(cast.prompt)}</text>`;
    } else if (row.runs.length) {
      const spans = row.runs.map(r => `<tspan fill="${r.color}"${r.bold ? ' font-weight="bold"' : ''}>${esc(r.s)}</tspan>`).join('');
      s += `<text class="${appear(row.at)}" x="${tx}" y="${by}">${spans}</text>`;
    }
  });
  return s;
}

const body =
  pane(PAD, PAD, agentH, "the agent's terminal", agentRows) +
  pane(PAD, PAD + agentH + GAP, youH, 'your terminal', youRows);

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="agent-fuse pausing a script that started 30 processes, then status and kill from a second terminal">
<title>agent-fuse demo: a runaway script is paused, then stopped</title>
<style>text{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;font-size:14px;white-space:pre}.ttl{font-size:12px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}${css}</style>
<rect width="${width}" height="${height}" rx="12" fill="${C.bg}"/>
${body}
</svg>
`;
fs.writeFileSync(output, svg);
console.log(`wrote ${output} (${width}x${height}, ${TOTAL.toFixed(1)} s loop, ${(svg.length / 1024).toFixed(1)} KB)`);
