const symbols = new Map(Object.entries({
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ',
  iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς',
  tau: 'τ', upsilon: 'υ', phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  times: '×', cdot: '⋅', div: '÷', pm: '±', mp: '∓', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
  approx: '≈', sim: '∼', simeq: '≃', equiv: '≡', propto: '∝', in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆',
  cup: '∪', cap: '∩', to: '→', rightarrow: '→', leftarrow: '←', implies: '⇒', leftrightarrow: '↔',
  partial: '∂', nabla: '∇', infty: '∞', int: '∫', iint: '∬', sum: '∑', prod: '∏', forall: '∀', exists: '∃',
  ldots: '…', cdots: '⋯', dots: '…', lvert: '|', rvert: '|', lVert: '‖', rVert: '‖', langle: '⟨', rangle: '⟩',
  sin: 'sin', cos: 'cos', tan: 'tan', log: 'log', ln: 'ln', exp: 'exp', lim: 'lim', max: 'max', min: 'min',
  ell: 'ℓ', setminus: '∖', smallsetminus: '∖', mid: '∣', vert: '|', Vert: '‖',
  quad: ' ', qquad: '  ', enspace: ' ', thinspace: ' ', colon: ':',
  '{': '{', '}': '}', '%': '%', '#': '#', '$': '$', '&': '&', '_': '_', '|': '‖', ',': ' ', ';': ' ', ' ': ' ',
}));
const normalCommands = new Set(['text', 'mathrm', 'operatorname']);
const uprightSymbols = new Set(['sin', 'cos', 'tan', 'log', 'ln', 'exp', 'lim', 'max', 'min']);
export function isWordMathInlineSymbol(command?: string) {
  const symbol = command && symbols.get(command);
  return Boolean(symbol && symbol.length === 1 && /[\p{Script=Greek}\p{Sm}]/u.test(symbol));
}
const accents = new Map(Object.entries({
  hat: '\u0302', widehat: '\u0302', tilde: '\u0303', widetilde: '\u0303', vec: '\u20d7', dot: '\u0307', ddot: '\u0308',
}));
const scripts = new Map(Object.entries({
  mathcal: 'script', mathscr: 'script', mathbb: 'double-struck', mathfrak: 'fraktur', mathsf: 'sans-serif', mathtt: 'monospace',
}));
const delimiters = new Map(Object.entries({
  '(': '(', ')': ')', '[': '[', ']': ']', '|': '|', '.': '', '\\{': '{', '\\}': '}', '\\|': '‖',
  '\\lvert': '|', '\\rvert': '|', '\\lVert': '‖', '\\rVert': '‖', '\\langle': '⟨', '\\rangle': '⟩',
}));

// Translate a bounded subset of explicit LaTeX math to editable Word equations.
// Unsupported notation is left verbatim by the caller.
export function wordMath(source: string, escape: (text: string) => string): string | undefined {
  if (!source.trim() || source.length > 2000) return;
  const tokens = source.match(/\\(?:[a-z]+|[^\r\n])|[^\\]/giu) ?? [];
  if (tokens.join('') !== source) return;
  let at = 0;
  const run = (text: string, upright = false) => `<m:r>${upright ? '<m:rPr><m:sty m:val="p"/></m:rPr>' : ''}<m:t xml:space="preserve">${escape(text)}</m:t></m:r>`;
  const element = (tag: string, content: string) => `<m:${tag}>${content}</m:${tag}>`;
  const whitespace = () => { while (tokens[at] && /^\s$/u.test(tokens[at])) at++; };
  const fail = () => { throw new SyntaxError('Unsupported Word equation'); };
  const delimiter = () => {
    whitespace();
    return delimiters.get(tokens[at++]) ?? fail();
  };
  function group(depth: number) {
    whitespace();
    if (tokens[at++] !== '{') return fail();
    const value = sequence(depth + 1);
    if (tokens[at++] !== '}') return fail();
    return value;
  }
  function atom(depth: number): string {
    if (depth > 24) return fail();
    whitespace();
    const token = tokens[at];
    if (!token || /^[}^_$&#%~]$/u.test(token)) return fail();
    if (token === '{') return group(depth);
    at++;
    if (!token.startsWith('\\')) return run(token);
    const command = token.slice(1);
    if (command === 'frac' || command === 'dfrac' || command === 'tfrac') {
      return element('f', element('num', atom(depth + 1)) + element('den', atom(depth + 1)));
    }
    if (command === 'sqrt') {
      whitespace();
      if (tokens[at] === '[') {
        at++;
        const degree = sequence(depth + 1, ']');
        if (tokens[at++] !== ']' || !degree) return fail();
        return element('rad', element('deg', degree) + element('e', group(depth)));
      }
      return '<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/>' + element('e', group(depth)) + '</m:rad>';
    }
    if (command === 'left') {
      const left = delimiter();
      const text = sequence(depth + 1, '\\right');
      if (tokens[at++] !== '\\right') return fail();
      const right = delimiter();
      return element('d', `<m:dPr><m:begChr m:val="${escape(left)}"/><m:endChr m:val="${escape(right)}"/></m:dPr>` + element('e', text));
    }
    if (command === 'bar' || command === 'overline')
      return element('bar', '<m:barPr><m:pos m:val="top"/></m:barPr>' + element('e', atom(depth + 1)));
    const accent = accents.get(command);
    if (accent) return element('acc', `<m:accPr><m:chr m:val="${accent}"/></m:accPr>` + element('e', atom(depth + 1)));
    const script = scripts.get(command);
    if (script) {
      return atom(depth + 1).replace(/<m:r>(?:<m:rPr>([\s\S]*?)<\/m:rPr>)?/gu, (_match, style: string | undefined) =>
        style?.includes('<m:scr ') ? `<m:r><m:rPr>${style}</m:rPr>` :
          `<m:r><m:rPr><m:scr m:val="${script}"/>${style ?? '<m:sty m:val="p"/>'}</m:rPr>`);
    }
    if (normalCommands.has(command)) {
      whitespace();
      if (tokens[at++] !== '{') return fail();
      let value = '';
      while (tokens[at] && !/[{}\\^_$&#%~]/u.test(tokens[at])) value += tokens[at++];
      if (tokens[at++] !== '}') return fail();
      return run(value, true);
    }
    const symbol = symbols.get(command);
    if (symbol === undefined) return fail();
    return run(symbol, uprightSymbols.has(command));
  }
  function sequence(depth: number, end = '}') {
    let content = '';
    whitespace();
    while (at < tokens.length && tokens[at] !== end) {
      const base = atom(depth);
      whitespace();
      let sub: string | undefined, sup: string | undefined;
      while (tokens[at] === '_' || tokens[at] === '^') {
        const script = tokens[at++];
        if (script === '_' && sub === undefined) sub = element('sub', atom(depth));
        else if (script === '^' && sup === undefined) sup = element('sup', atom(depth));
        else return fail();
        whitespace();
      }
      content += sub || sup ? element(sub && sup ? 'sSubSup' : sub ? 'sSub' : 'sSup', element('e', base) + (sub ?? '') + (sup ?? '')) : base;
    }
    return content;
  }
  try {
    const content = sequence(0);
    if (at === tokens.length && content) return element('oMath', content);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}
