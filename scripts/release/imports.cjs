'use strict';
// The packages a built file imports, for the pack check: what an installer must have beside the package. No
// dependency (lib.cjs says why), so a small scanner: comments, strings, templates and regular expressions are told
// apart, so that an import is only read where it is code. `/// <reference types="…" />` counts too.
const { isBuiltin } = require('node:module');

const BEFORE_REGEX = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
const WORD = /[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*|\d[\w.]*/y;
// A string or a regular expression ends on its line: a wrong guess then costs one line at most.
const STRING = /'((?:[^'\\\n]|\\[\s\S])*)'|"((?:[^"\\\n]|\\[\s\S])*)"/y;
const REGEX = /\/(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\//y;
const REFERENCE = /^\/\/\/\s*<reference\s+types\s*=\s*["']([^"']+)["']/;

/** The words, strings and punctuation of a source, and the types its reference directives name. */
function tokens(source) {
  const found = [];
  const references = [];
  const templates = []; // Braces open inside each `${` being read.
  let at = 0;
  const match = pattern => {
    pattern.lastIndex = at;
    return pattern.exec(source);
  };
  const push = (type, value) => found.push({ type, value });
  // Reads a template from `at`, up to its end or its next `${`.
  const template = whole => {
    const start = at;
    for (; at < source.length; at += 1) {
      if (source[at] === '\\') at += 1;
      else if (source[at] === '`') {
        push(whole ? 'string' : 'punct', whole ? source.slice(start, at) : '`');
        at += 1;
        return;
      } else if (source[at] === '$' && source[at + 1] === '{') {
        templates.push(0);
        push('punct', '{');
        at += 2;
        return;
      }
    }
  };
  while (at < source.length) {
    const char = source[at];
    const next = source[at + 1];
    let hit;
    if (/\s/.test(char)) at += 1;
    else if (char === '/' && next === '/') {
      const end = source.indexOf('\n', at);
      const line = source.slice(at, end === -1 ? source.length : end);
      const reference = REFERENCE.exec(line);
      if (reference) references.push(reference[1]);
      at += line.length;
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', at + 2);
      at = end === -1 ? source.length : end + 2;
    } else if ((hit = match(STRING))) {
      push('string', hit[1] ?? hit[2]);
      at += hit[0].length;
    } else if (char === '`') {
      at += 1;
      template(true);
    } else if (char === '}' && templates.at(-1) === 0) {
      templates.pop();
      at += 1;
      template(false);
    } else if (char === '/' && regexMayStart(found.at(-1)) && (hit = match(REGEX))) {
      push('regex', hit[0]);
      at += hit[0].length;
    } else if ((hit = match(WORD))) {
      push('word', hit[0]);
      at += hit[0].length;
    } else {
      if (templates.length && char === '{') templates[templates.length - 1] += 1;
      if (templates.length && char === '}') templates[templates.length - 1] -= 1;
      push('punct', char);
      at += 1;
    }
  }
  return { found, references };
}

function regexMayStart(last) {
  if (!last) return true;
  if (last.type === 'word') return BEFORE_REGEX.has(last.value);
  return last.type === 'punct' && last.value !== ')' && last.value !== ']';
}

/** The specifiers of `from`, `import`, `import()`, `require()` and `require.resolve()`. */
function specifiers(found) {
  const out = [];
  const is = (index, value) => found[index]?.type !== 'string' && found[index]?.value === value;
  const string = index => (found[index]?.type === 'string' ? found[index].value : undefined);
  found.forEach(({ type, value }, i) => {
    if (type !== 'word' || is(i - 1, '.')) return;
    let spec;
    if (value === 'from') spec = string(i + 1);
    else if (value === 'import') spec = string(i + 1) ?? (is(i + 1, '(') ? string(i + 2) : undefined);
    else if (value === 'require') {
      if (is(i + 1, '(')) spec = string(i + 2);
      else if (is(i + 1, '.') && is(i + 2, 'resolve') && is(i + 3, '(')) spec = string(i + 4);
    }
    if (spec !== undefined) out.push(spec);
  });
  return out;
}

const packageOf = spec => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');
const typesOf = name => `@types/${name.replace(/^@([^/]+)\//, '$1__')}`;

/**
 * The packages `source` imports that `declared` does not hold. In a declaration file, and for a reference directive, a
 * declared `@types/…` package counts for the package it types. Relative and `#` paths and Node built-ins need nothing.
 */
function undeclared(source, { declared, declaration }) {
  const { found, references } = tokens(source);
  const missing = new Set();
  const add = (spec, types) => {
    if (/^[./#]/.test(spec) || isBuiltin(spec)) return;
    const name = packageOf(spec);
    if (!declared.has(name) && !(types && declared.has(typesOf(name)))) missing.add(name);
  };
  for (const spec of specifiers(found)) add(spec, declaration);
  // `node` is the runtime's own.
  for (const spec of references) if (spec !== 'node') add(spec, true);
  return [...missing].sort();
}

module.exports = { undeclared };
