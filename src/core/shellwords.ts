// A small, forgiving shell-command splitter. It is not a shell: it finds the simple commands
// in a command line (split on ; && || | & newlines and parentheses), their words with quotes
// removed, and where output is redirected to. Here-document bodies are dropped, so text
// inside them is never mistaken for a command. `sh -c '…'`, `eval '…'` and `$(…)` are
// split recursively. Used to recognise agents trying to switch agent-fuse off.

export interface SimpleCommand {
  /** Words, quotes removed, with leading VAR=value assignments and wrappers (sudo, env, nohup…) stripped. */
  argv: string[];
  /** Files output is redirected to (`> f`, `>> f`, `&> f`, `2> f`). */
  redirects: string[];
  /** The VAR=value assignments in front of the command. */
  env: Record<string, string>;
}

/** Remove here-document bodies (`<<EOF … EOF`, `<<-'X' … X`). */
export function stripHeredocs(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  const pending: { tag: string; dash: boolean }[] = [];
  for (const line of lines) {
    if (pending.length) {
      const cur = pending[0]!;
      const cmp = cur.dash ? line.replace(/^\t+/, '') : line;
      if (cmp === cur.tag) pending.shift();
      continue;
    }
    out.push(line);
    for (const m of line.matchAll(/<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g)) {
      pending.push({ tag: m[3]!, dash: m[1] === '-' });
    }
  }
  return out.join('\n');
}

const WRAPPERS = new Set(['sudo', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'env', 'timeout', 'caffeinate', 'stdbuf', 'doas']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);

/** Find the matching close paren for a `$(` that starts at `i` (pointing just after the paren). */
function matchParen(s: string, i: number): number {
  let depth = 1;
  let q: string | undefined;
  for (let j = i; j < s.length; j++) {
    const ch = s[j]!;
    if (q) {
      if (ch === '\\' && q === '"') j++;
      else if (ch === q) q = undefined;
      continue;
    }
    if (ch === '\\') j++;
    else if (ch === "'" || ch === '"') q = ch;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return j;
  }
  return s.length;
}

interface RawCommand {
  words: string[];
  redirects: string[];
}

/** Split into simple commands; nested command texts ($(…), `…`) are returned for recursion. */
function split(text: string, nested: string[]): RawCommand[] {
  const cmds: RawCommand[] = [];
  let cur: RawCommand = { words: [], redirects: [] };
  let word = '';
  let inWord = false;
  let redirectNext = false;
  let skipNext = false;

  const endWord = () => {
    if (!inWord) return;
    if (redirectNext) cur.redirects.push(word);
    else if (!skipNext) cur.words.push(word);
    redirectNext = false;
    skipNext = false;
    word = '';
    inWord = false;
  };
  const endCmd = () => {
    endWord();
    if (cur.words.length || cur.redirects.length) cmds.push(cur);
    cur = { words: [], redirects: [] };
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end === -1 ? text.length : end;
      word += text.slice(i + 1, stop);
      inWord = true;
      i = stop;
      continue;
    }
    if (ch === '"') {
      inWord = true;
      let j = i + 1;
      for (; j < text.length && text[j] !== '"'; j++) {
        if (text[j] === '\\' && j + 1 < text.length) {
          word += text[++j];
        } else if (text[j] === '$' && text[j + 1] === '(') {
          const close = matchParen(text, j + 2);
          nested.push(text.slice(j + 2, close));
          word += text.slice(j, close + 1);
          j = close;
        } else {
          word += text[j];
        }
      }
      i = j;
      continue;
    }
    if (ch === '\\') {
      if (next === '\n') {
        i++;
        continue;
      }
      if (next !== undefined) word += next;
      inWord = true;
      i++;
      continue;
    }
    if (ch === '$' && next === '(') {
      const close = matchParen(text, i + 2);
      nested.push(text.slice(i + 2, close));
      word += text.slice(i, close + 1);
      inWord = true;
      i = close;
      continue;
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      const stop = end === -1 ? text.length : end;
      nested.push(text.slice(i + 1, stop));
      word += text.slice(i, stop + 1);
      inWord = true;
      i = stop;
      continue;
    }
    if (ch === '#' && !inWord) {
      while (i < text.length && text[i] !== '\n') i++;
      endCmd();
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '(' || ch === ')' || ch === '{' && !inWord && (next === ' ' || next === '\n')) {
      endCmd();
      continue;
    }
    if (ch === '&' || ch === '|') {
      if (ch === '&' && next === '>') {
        // &> file
        endWord();
        redirectNext = true;
        i += text[i + 2] === '>' ? 2 : 1;
        continue;
      }
      endCmd();
      if (next === ch) i++;
      continue;
    }
    if (ch === '>' || ch === '<') {
      // A leading fd number belongs to the operator: 2> file
      if (inWord && /^\d+$/.test(word)) {
        word = '';
        inWord = false;
      } else {
        endWord();
      }
      let j = i + 1;
      if (text[j] === '>' || text[j] === '|') j++;
      if (text[j] === '&') {
        // >&2, 2>&1: a descriptor, not a file
        j++;
        while (j < text.length && /[\d-]/.test(text[j]!)) j++;
        i = j - 1;
        continue;
      }
      if (ch === '<') {
        if (text[i + 1] === '<') {
          // here-doc / here-string operator: skip its tag word
          j = i + 2;
          if (text[j] === '<' || text[j] === '-') j++;
        }
        skipNext = true;
      } else {
        redirectNext = true;
      }
      i = j - 1;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      endWord();
      continue;
    }
    word += ch;
    inWord = true;
  }
  endCmd();
  return cmds;
}

function unwrap(words: string[]): { argv: string[]; env: Record<string, string> } {
  const env: Record<string, string> = {};
  let i = 0;
  for (;;) {
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) {
      const w = words[i++]!;
      const eq = w.indexOf('=');
      env[w.slice(0, eq)] = w.slice(eq + 1);
    }
    const w = words[i];
    if (w === undefined) break;
    const base = w.split('/').pop()!;
    if (!WRAPPERS.has(base)) break;
    i++;
    // Skip the wrapper's own options (and the argument of options that take one).
    while (i < words.length && words[i]!.startsWith('-')) {
      const opt = words[i++]!;
      if ((base === 'nice' && opt === '-n') || (base === 'sudo' && /^-[ugCDhpRrTt]$/.test(opt)) || (base === 'env' && /^-[uSC]$/.test(opt))) i++;
    }
    if (base === 'timeout' && i < words.length) i++; // the duration
  }
  return { argv: words.slice(i), env };
}

/** All simple commands in a command line, including ones nested in `sh -c`, `eval` and `$(…)`. */
export function parseCommands(text: string, depth = 0): SimpleCommand[] {
  if (depth > 4) return [];
  const nested: string[] = [];
  const out: SimpleCommand[] = [];
  for (const raw of split(stripHeredocs(text), nested)) {
    const { argv, env } = unwrap(raw.words);
    out.push({ argv, redirects: raw.redirects, env });
    const prog = argv[0]?.split('/').pop();
    if (prog && SHELLS.has(prog)) {
      const c = argv.findIndex((a, k) => k > 0 && /^-[a-z]*c[a-z]*$/.test(a));
      if (c > 0 && argv[c + 1] !== undefined) out.push(...parseCommands(argv[c + 1]!, depth + 1));
    } else if (prog === 'eval' && argv.length > 1) {
      out.push(...parseCommands(argv.slice(1).join(' '), depth + 1));
    } else if (prog === 'xargs') {
      // `… | xargs kill`: the command xargs runs, without knowing its arguments
      const k = argv.findIndex((a, idx) => idx > 0 && !a.startsWith('-'));
      if (k > 0) out.push({ argv: argv.slice(k), redirects: [], env: {} });
    }
  }
  for (const n of nested) out.push(...parseCommands(n, depth + 1));
  return out;
}
