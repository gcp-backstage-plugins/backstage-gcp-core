import { inertBlock, inertLine, inertText, jiraLinkOpeners, oneLine } from './inertText';
import { growth, LINEAR_GROWTH_MAX } from './timing.testUtils';
import { expectInert, GITLAB_DEFAULT_CLOSING, HOSTILE, ISSUE_REFERENCE, parsedTrailers, SKIP_DIRECTIVE, TRAILER_LINE } from './inertText.testUtils';

const ZW_ = '\u200B';

describe('inert user text (forge quick actions, mentions, references)', () => {
  it('a block is fenced, neutralised and capped', () => {
    const out = inertBlock(HOSTILE, 4000);
    expectInert(out, 4000);
    expect(out).toMatch(/^`{3,}text\n/);
    expect(out).toContain('Please review');
    expect(out).toContain('(truncated)');
    // the user's own fence cannot close ours
    const fence = out.split('\n')[0].replace('text', '');
    expect(out.split('\n').filter(l => l.startsWith(fence))).toHaveLength(2);
  });

  it('a line is one line, neutralised and capped', () => {
    const out = inertLine('/merge @org/admins\ncloses #1', 120);
    expect(out).not.toContain('\n');
    expect(inertLine('a\u2028/merge\u2029b', 50)).not.toContain('\n');
    expectInert(out, 120);
  });

  it('plain text stays readable', () => {
    expect(inertLine('Allow bigquery', 250)).toBe('Allow bigquery');
    expect(inertBlock('Adds bigquery to the allowlist', 100)).toBe('```text\nAdds bigquery to the allowlist\n```');
  });
});

describe('closing keywords, bidi controls and Jira markup', () => {
  it.each([
    'Closing https://gitlab.example.com/g/p/-/issues/1',
    'Fixes: https://github.example.com/o/r/issues/2',
    'Resolving #3',
    'Implemented: #4',
    'fixing o/r#5',
    'CLOSED #6',
    'Close\t#7',
    'Resolved:\n#8',
  ])('%s cannot close an issue', text => {
    expect(inertLine(text, 200)).not.toBe(text);
    expectInert(inertLine(text, 200), 200);
    expectInert(inertBlock(text, 400), 400);
  });

  it('ordinary words that only start like a keyword stay untouched', () => {
    expect(inertLine('fixture closet resolver implementation', 200)).toBe('fixture closet resolver implementation');
  });

  it('bidirectional controls are dropped', () => {
    expect(inertLine('a\u202Eb\u2066c\u2069d\u200Fe', 50)).toBe('abcde');
  });
});

describe('references without a sigil (the closing pattern is configurable, so the reference must not form)', () => {
  const forms = [
    'Closes https://gitlab.example.com/grp/iac/-/issues/12',
    'Fixes: https://gitlab.example.com/grp/iac/-/issues/12 and https://gitlab.example.com/grp/iac/-/work_items/7',
    'Closes GL-12',
    'Implementing GL-12',
    'Closes [issue:12]',
    'Closes [issue:grp/iac/12]',
    'Resolves PROJ-123',
    'Fixes GH-12',
    'Fixes https://github.example.com/o/r/issues/2',
    'Closing issues #1, #2 and #3',
  ];
  it.each(forms)('%s', text => {
    // The transcribed default pattern does match the raw form: the check below is meaningful.
    expect(text).toMatch(GITLAB_DEFAULT_CLOSING);
    for (const out of [inertLine(text, 300), inertText(text, 300), inertBlock(text, 400)]) {
      expect(out).not.toMatch(GITLAB_DEFAULT_CLOSING);
      expect(out).not.toMatch(ISSUE_REFERENCE);
    }
  });

  it('drops invisible marks and breaks enterprise-team mentions', () => {
    expect(inertLine('a\uFEFFb\u200Ec\u061Cd', 50)).toBe('abcd');
    expectInert(inertLine('cc @/ent:admins', 50), 50);
  });
});


describe('trusted values inside user text (finding: plugin fields were altered)', () => {
  const keep = ['demo-project-001', 'dev2@example.com'];

  it('a kept value is inserted as it is, the text around it stays inert', () => {
    const text = 'Budget exception request for demo-project-001: 500 by dev2@example.com';
    expect(inertLine(text, 250, keep)).toBe(text);
    expect(inertText(text, 250, keep)).toBe(text);
    expect(inertBlock(text, 400, keep)).toBe(`\`\`\`text\n${text}\n\`\`\``);
  });

  it('without the keep list the same value is broken (reference defence kept for user text)', () => {
    expect(inertLine('demo-project-001', 50)).not.toBe('demo-project-001');
  });

  it('only a whole token is kept: a longer token that starts with a trusted value is user text', () => {
    expect(inertLine('see demo-project-0012', 100, keep)).toBe(inertLine('see demo-project-0012', 100));
    expect(inertLine('see xdemo-project-001', 100, keep)).toBe(inertLine('see xdemo-project-001', 100));
  });

  it('a kept value is matched literally: its dots match no other character', () => {
    const out = inertLine('cc j#12@example.com', 100, ['j.12@example.com']);
    expect(out).not.toBe('cc j#12@example.com');
    expectInert(out, 100);
    expect(inertLine('cc j.12@example.com', 100, ['j.12@example.com'])).toBe('cc j.12@example.com');
  });

  it('ISO dates and timestamps are left as they are', () => {
    for (const d of ['2026-12-06', '2026-12-06T10:15:00Z', '2026-12-06T10:15:00.123+01:00']) {
      expect(inertLine(`Expires on ${d}.`, 100)).toBe(`Expires on ${d}.`);
    }
  });

  it.each([
    'Closes GL-2026-12-06',
    'Closes [issue:2026-12-06]',
    'Closes #2026-12-06',
    'Fixes PROJ-demo-project-001',
    'Closes demo-project-001#12',
    'cc @dev2@example.com',
    'Closes /demo-project-001',
    'x{demo-project-001}',
  ])('a kept value never completes a reference, mention or macro: %s', text => {
    for (const out of [inertLine(text, 200, keep), inertText(text, 200, keep), inertBlock(text, 300, keep)]) {
      expectInert(out, 300);
      expect(out).not.toMatch(/#\d|GL-\d|\[issue:\d|\{d/);
    }
  });

  it('hostile text stays inert with a keep list', () => {
    const out = inertBlock(`${HOSTILE}\ndemo-project-001`, 4000, keep);
    expectInert(out, 4000);
    expect(out).toContain('Please review');
    expectInert(inertText(HOSTILE, 4000, keep), 4000);
  });
});

describe('pipeline skips, draft markers, trailers and other references', () => {
  it.each([
    '[skip ci] tidy',
    '[ci skip] tidy',
    '[SKIP CI] tidy',
    '[ci-skip] tidy',
    '[skip_ci] tidy',
    '[no ci] tidy',
    '[skip actions] tidy',
    '[actions skip] tidy',
    'tidy\n\n\nskip-checks: true',
    'tidy\n\n\nskip-checks:true',
    // Unicode forms a case-folding matcher reads as the directive (GitLab: Ruby `/i`).
    '[\u017Fkip ci] tidy',
    '[s\u212Aip ci] tidy',
    '[ci \u017Fkip] tidy',
    '[\u017F\u212Aip ci] tidy',
    '[\uFF53kip ci] tidy',
    '[skip\u3000ci] tidy',
    '[\u017Fkip actions] tidy',
    'tidy\n\n\n\u017Fkip-checks: true',
    'tidy\n\n\ns\u212Aip-checks: true',
  ])('%j cannot skip a pipeline', text => {
    expect(text.normalize('NFKC')).toMatch(SKIP_DIRECTIVE);
    for (const out of [inertLine(text, 200), inertText(text, 200), inertBlock(text, 300)]) {
      expect(out).not.toMatch(SKIP_DIRECTIVE);
      expect(out.normalize('NFKC')).not.toMatch(SKIP_DIRECTIVE);
    }
  });

  it.each([
    '[Draft] x',
    'Draft: x',
    '(Draft) x',
    'draft: x',
    '  [draft] x',
    'fixup! x',
    'Fixup! x',
    'squash! x',
    '\uFF24raft: x',
    '\uFB01xup! x',
    '\u017Fquash! x',
  ])('%j cannot mark a draft', text => {
    for (const out of [inertLine(text, 200), inertText(text, 200)]) {
      for (const form of [out, out.normalize('NFKC')]) expect(form).not.toMatch(/^\s*(?:\[draft\]|\(draft\)|draft:|fixup!|squash!)/iu);
      expectInert(out, 200);
    }
  });

  it.each([
    ['Clo\u017Fes #1', 'long s'],
    ['\uFB01xes GL-1', 'ligature'],
    ['\uFF23loses PROJ-1', 'fullwidth letter'],
    ['\uFF20alice', 'fullwidth commercial at'],
    ['\uFF03\uFF11', 'fullwidth number sign and digit'],
    ['\uFF0Fmerge', 'fullwidth solidus at a line start'],
  ])('%j (%s) is inert for a matcher that folds case or reads compatibility forms', text => {
    for (const out of [inertLine(text, 200), inertText(text, 200), inertBlock(text, 300)]) {
      expect(out).not.toContain(text);
      expectInert(out, 300);
    }
  });

  // git reads trailers in the last paragraph of a commit message (trailer.c, find_trailer_block_start;
  // Documentation/git-interpret-trailers.adoc), and a forge composes merge and squash commit messages from a change
  // request's title, description and commit messages: GitHub's default merge commit message ends with the pull request
  // title (github/docs, configuring-commit-merging-for-pull-requests.md). So every text that can end up in a commit
  // message gets the rule on every line, its first line included; tickets do not.
  const ZW = '\u200B';
  const forged = 'Co-authored-by: Mallory <victim@example.com>';

  it('a change request title: never a git trailer, even as the last paragraph of a merge commit', () => {
    const title = inertLine(forged, 255, [], { trailers: true });
    expect(title).not.toMatch(TRAILER_LINE);
    expect(title.replace(ZW, '')).toBe(forged);
    expect(parsedTrailers(`Merge pull request #12 from o/b\n\n${title}\n`)).toBe('');
  });

  it('the replay itself sees the trailer when the rule is off (ticket summaries)', () => {
    expect(inertLine(forged, 255)).toBe(forged);
    expect(parsedTrailers(`Merge pull request #12 from o/b\n\n${inertLine(forged, 255)}\n`)).toMatch(/^Co-authored-by: Mallory/);
  });

  it('a commit message or a description that can become one: no line reads as a git trailer, the first one included', () => {
    const text = `${forged}\nChangelog: added\n\nBody\n\nCo-authored-by: Someone <someone@example.com>\n  Signed-off-by : x`;
    for (const out of [inertText(text, 300, [], { trailers: true }), inertBlock(text, 400, [], { trailers: true })]) {
      expect(out).not.toMatch(TRAILER_LINE);
      // Whichever paragraph a forge puts last, git finds no trailer in it.
      for (const paragraph of out.split('\n\n')) expect(parsedTrailers(`Merge\n\n${paragraph}\n`)).toBe('');
    }
    expect(inertText('\nChangelog: added', 100, [], { trailers: true })).not.toMatch(TRAILER_LINE);
  });

  it('tickets: git reads no trailer there, so `key: value` lines and a typed summary stay as they are', () => {
    expect(inertText('Details:\nservice: bigquery\nenabled: true', 100)).toBe('Details:\nservice: bigquery\nenabled: true');
    expect(inertBlock('reason: audit', 100)).toBe('```text\nreason: audit\n```');
    expect(inertLine('feat: allow bigquery', 100)).toBe('feat: allow bigquery');
    expect(inertLine('2026-12-06T10:15:00Z: started', 100)).toBe('2026-12-06T10:15:00Z: started');
  });

  it('the skip-checks word is broken everywhere, trailer or not', () => {
    for (const out of [inertLine('skip-checks: true', 100), inertText('x\n\nskip-checks: true', 100), inertBlock('skip-checks: true', 100)]) {
      expect(out).not.toMatch(SKIP_DIRECTIVE);
    }
  });

  it.each(['@.hidden-user', 'epic &12', 'snippet $12', 'milestone %12'])('%j forms no reference', text => {
    const out = inertLine(text, 100);
    expect(out).not.toBe(text);
    expectInert(out, 100);
  });

  it('a Jira link keeps neither its opening bracket nor its pipe', () => {
    expect(inertLine('[a|b]', 50)).toBe('[\u200Ba\u200B|b]');
    expect(inertLine('a|b', 50)).toBe('a\u200B|b');
  });

  it('a URL in user text is not a link', () => {
    expect(inertLine('see https://evil.example.com/x', 100)).not.toContain('://');
  });

  it('C1 controls are dropped and line separators end a line', () => {
    expect(inertLine('a\u0085b\u009Bc', 50)).toBe('abc');
    expect(inertLine('a\u2028/merge\u2029b', 50)).not.toMatch(/[\u2028\u2029]/);
    expect(inertText('a\u2028/merge', 50).split('\n')).toHaveLength(2);
    expectInert(inertText('a\u2028/merge', 50), 50);
  });
});

describe('long input costs linear time (the input is cut to the output cap before any rule runs)', () => {
  const LONG = 200_000;
  // Growth from n to 4n characters, not an absolute budget (timing.testUtils.ts): the cut to the output cap keeps the
  // cost of a long input flat, so a rule that ran before the cut would grow with the input. What these shapes do not
  // catch: a quadratic rule after the cut (its input never exceeds the cap, so its cost cannot grow with the input here;
  // the shape tests of each rule hold it) and a mild quadratic part before the cut, of the order of n^2/128, which the
  // linear part of the cost dilutes below LINEAR_GROWTH_MAX at these sizes.
  it.each([
    ['[', (n: number) => '['.repeat(n)],
    ['spaces then a letter', (n: number) => `${' '.repeat(n)}a`],
    ['[ then |', (n: number) => `${'['.repeat(n)}|`],
    ['newlines and spaces', (n: number) => `${' \n'.repeat(n / 2)}a`],
  ])('%s', (_name, make) => {
    for (const out of [inertText(make(LONG), 8000), inertLine(make(LONG), 255), inertBlock(make(LONG), 8000)]) expect(out.length).toBeLessThanOrEqual(8000);
    const all = (text: string) => {
      inertText(text, 8000);
      inertLine(text, 255);
      inertBlock(text, 8000);
    };
    expect(growth(make, all, LONG / 4)).toBeLessThan(LINEAR_GROWTH_MAX);
  });

  it('a cut input is marked as truncated, whatever the rules dropped', () => {
    expect(inertText(`${'\u0001'.repeat(5000)}tail`, 100)).toBe('\n… (truncated)');
    expect(inertLine(`${'a'.repeat(300)}`, 255)).toBe(`${'a'.repeat(254)}…`);
    expect(inertLine(`${'\u0001'.repeat(300)}`, 255)).toBe('…');
    expect(inertBlock(`${'a'.repeat(200)}`, 100)).toContain('(truncated)');
    expect(inertBlock(`${'\u0001'.repeat(50)}${'a'.repeat(200)}`, 100)).toBe(`\`\`\`text\n${'a'.repeat(50)}\n… (truncated)\n\`\`\``);
  });

  it('a cut never leaves half of a surrogate pair', () => {
    // The dropped control characters bring the cut point inside the output.
    const out = inertLine(`${'\u0001'.repeat(20)}${'a'.repeat(79)}\u{1F600}${'b'.repeat(200)}`, 100);
    expect(out).toBe(`${'a'.repeat(79)}…`);
  });

  it('a text of exactly the cap is not cut', () => {
    expect(inertLine('a'.repeat(255), 255)).toBe('a'.repeat(255));
    expect(inertText('a'.repeat(100), 100)).toBe('a'.repeat(100));
  });
});

describe('the Jira link and one-line rules are linear on their own', () => {
  it('without any cap', () => {
    expect(jiraLinkOpeners('['.repeat(200_000))).toBe('['.repeat(200_000));
    expect(oneLine(`${' '.repeat(200_000)}a`)).toBe('a');
    expect(growth(n => '['.repeat(n), jiraLinkOpeners, 100_000)).toBeLessThan(LINEAR_GROWTH_MAX);
    expect(growth(n => `${' '.repeat(n)}a`, oneLine, 100_000)).toBeLessThan(LINEAR_GROWTH_MAX);
  });

  it('they keep their meaning', () => {
    expect(jiraLinkOpeners('[a|b] [c] [d\n|e] [[f|g]')).toBe(`[${ZW_}a|b] [c] [d\n|e] [${ZW_}[${ZW_}f|g]`);
    expect(oneLine('  a \n\t\n b\u2028c\r\nd  e ')).toBe('a b c d  e');
    expect(oneLine(' \n ')).toBe('');
  });
});

describe('the output cap never splits a surrogate pair, and the fence stays inside the cap', () => {
  const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  it('every function, every offset, with and without the trailer rule', () => {
    for (let pad = 0; pad < 4; pad++) {
      for (const n of [60, 128, 140, 5000]) {
        const text = `${'a'.repeat(pad)}${'\u{1F600}'.repeat(n)}`;
        for (const options of [{}, { trailers: true }]) {
          const outs = [inertLine(text, 255, [], options), inertText(text, 100, [], options), inertBlock(text, 120, [], options), inertText(text, 8000, [], options)];
          for (const out of outs) expect([pad, n, LONE.test(out)]).toEqual([pad, n, false]);
        }
      }
    }
  });

  it.each([
    ['backticks only', '`'.repeat(8000)],
    ['a long run then text', `${'`'.repeat(5000)}\nx`],
    ['runs of growing length', Array.from({ length: 120 }, (_, i) => '`'.repeat(i + 1)).join(' ')],
  ])('%s: a block is at most its cap and its fence is not closed early', (_name, text) => {
    for (const max of [8000, 4000, 200]) {
      const out = inertBlock(text, max);
      expect([max, out.length <= max]).toEqual([max, true]);
      const fence = out.split('\n')[0].replace('text', '');
      expect(out.split('\n').filter(l => l.startsWith(fence))).toHaveLength(2);
    }
  });
});
