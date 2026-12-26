#!/usr/bin/env node
// GCP plugin suite for Backstage (gcp-backstage-plugins): brand image generator.
// Writes <plugin-id>/banner.html, <plugin-id>/social-preview.html and suite/banner.html (self-contained: Roboto is
// embedded as base64 woff2, OFL 1.1, no network at render), then renders each to PNG with Playwright at
// deviceScaleFactor 1. Usage, from the brand directory's parent or anywhere:
//   node <brand>/_build/build.js            # HTML + PNG
//   node <brand>/_build/build.js --html     # HTML only
// No logo or brand mark of Backstage, Google or their products: product names are used nominatively in text.
'use strict';
const fs = require('fs');
const path = require('path');

const BRAND = path.resolve(__dirname, '..');
const FONTS = path.join(__dirname, 'fonts');

// ---------------------------------------------------------------- tokens
const BASE = { bg: '#121417', text: '#E6E6E6', suite: '#9BF0E1' };

const PLUGINS = {
  'gcp-core': {
    name: 'GCP <em>Core</em>', plain: 'GCP Core', accent: '#9AA0A6', ink: '#C4C8CD', rgb: '154,160,166',
    hd: ['#3C4043', '#5F6368'], role: 'Shared foundation',
    eyebrow: 'Open-source plug-in for Backstage · shared foundation',
    promise: 'Who may <b>read</b> or <b>configure</b> which project, answered once for every plug-in.',
    promiseShort: 'Who may <b>read</b> or <b>configure</b> which project, answered once.',
    chips: ['Project access', 'ADC / WIF auth', 'GitOps + ITSM hooks'],
  },
  'gca-license-manager': {
    name: 'GCA License <em>Manager</em>', plain: 'GCA License Manager', accent: '#A142F4', ink: '#C58AF9', rgb: '161,66,244',
    hd: ['#4A1580', '#7B2BC4'], role: 'Code Assist seats',
    eyebrow: 'Open-source plug-in for Backstage · Gemini Code Assist seats',
    promise: 'Request, approve and <b>reclaim seats</b>, with <b>no ticket</b> to file.',
    promiseShort: 'Request, approve and <b>reclaim seats</b> without a ticket.',
    chips: ['9-step request', 'Waiting list', 'Idle seat reclaim'],
  },
  'looker-core-admin': {
    name: 'Looker Core <em>Admin</em>', plain: 'Looker Core Admin', accent: '#4285F4', ink: '#8AB4F8', rgb: '66,133,244',
    hd: ['#123F8C', '#2A64C8'], role: 'Looker access & seats',
    eyebrow: 'Open-source plug-in for Backstage · Looker (Google Cloud core)',
    promise: 'Who holds <b>which seat</b>, what it costs, and <b>who went idle</b>.',
    promiseShort: 'Who holds <b>which seat</b>, and <b>who went idle</b>.',
    chips: ['Seats vs cap', 'Group-based access', 'Idle reclaim'],
  },
  'gcp-spend-protection': {
    name: 'Spend <em>Protection</em>', plain: 'GCP Spend Protection', accent: '#F29900', ink: '#FBBC5A', rgb: '242,153,0',
    hd: ['#7A4100', '#AD6200'], role: 'Budgets & caps',
    eyebrow: 'Open-source plug-in for Backstage · GCP budgets and caps',
    promise: 'Catch a <b>runaway project in hours</b>, not at the end of the month.',
    promiseShort: 'Catch a <b>runaway project in hours</b>, not at month end.',
    chips: ['Pacing alerts', 'Growth detector', 'Reversible caps'],
  },
  'gcp-api-allowlist': {
    name: 'API <em>Allowlist</em>', plain: 'GCP API Allowlist', accent: '#1E8E3E', ink: '#6CCB8A', rgb: '30,142,62',
    hd: ['#0B4F20', '#167232'], role: 'GitOps API self-service',
    eyebrow: 'Open-source plug-in for Backstage · GCP APIs, self-service',
    promise: 'Switch on the <b>APIs you need</b>, through a <b>reviewed merge request</b>.',
    promiseShort: 'Switch on <b>APIs</b> through a <b>reviewed merge request</b>.',
    chips: ['Tiered catalog', 'GitOps changes', 'Drift monitor'],
  },
  'apigee-explorer': {
    name: 'Apigee X <em>Explorer</em>', plain: 'Apigee X Explorer', accent: '#9BF0E1', ink: '#9BF0E1', rgb: '155,240,225',
    hd: ['#005B4B', '#187656'], role: 'Apigee X matrix & drift',
  },
};
const ORDER = ['gcp-core', 'gca-license-manager', 'looker-core-admin', 'gcp-spend-protection', 'gcp-api-allowlist', 'apigee-explorer'];

// ---------------------------------------------------------------- fonts
function fontFace() {
  const f = (family, file, weight) => {
    // build script: font file names written in this file
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
    const p = path.join(FONTS, file);
    const b64 = fs.readFileSync(p).toString('base64');
    return `@font-face{font-family:"${family}";font-style:normal;font-weight:${weight};font-display:block;src:url(data:font/woff2;base64,${b64}) format("woff2")}`;
  };
  return [
    f('Roboto', 'roboto-latin-400-normal.woff2', 400), f('Roboto', 'roboto-latin-500-normal.woff2', 500),
    f('Roboto', 'roboto-latin-700-normal.woff2', 700), f('Roboto', 'roboto-latin-900-normal.woff2', 900),
    f('Roboto Mono', 'roboto-mono-latin-500-normal.woff2', 500), f('Roboto Mono', 'roboto-mono-latin-700-normal.woff2', 700),
  ].join('\n');
}
const FONT_CSS = fontFace();

// ---------------------------------------------------------------- shared CSS (layout grid, type, chips, mark, window)
const CSS = `
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:1280px;overflow:hidden}
body{font-family:Roboto,"Helvetica Neue",Helvetica,Arial,sans-serif;position:relative;background:${BASE.bg};color:${BASE.text};-webkit-font-smoothing:antialiased}
.mono{font-family:"Roboto Mono",ui-monospace,"DejaVu Sans Mono",monospace}
/* background: accent glows + fine 40px grid fading in toward the mock-up */
.bg{position:absolute;inset:0}
.grid{position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,.045) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.045) 1px,transparent 1px);background-size:40px 40px;-webkit-mask-image:linear-gradient(90deg,transparent 35%,#000 75%);mask-image:linear-gradient(90deg,transparent 35%,#000 75%)}
/* text column */
.txt{position:absolute;left:56px;display:flex;flex-direction:column;z-index:3}
.eyebrow{font-weight:500;letter-spacing:.01em;color:var(--ink);white-space:nowrap}
h1{font-weight:900;line-height:.98;color:#fff}
h1 em{font-style:normal;color:var(--ink)}
.q{color:#D4D7DB;line-height:1.25}
.q b{color:#fff;font-weight:700}
.chips{display:flex}
.chip{display:flex;align-items:center;font-weight:700;border-radius:9999px;white-space:nowrap;background:rgba(36,39,43,.92);border:2px solid #4A4F55;color:#F1F3F4}
.chip i{border-radius:4px;display:inline-block;flex:none}
.chip.c1 i{background:var(--accent)}
.chip.c2 i{border:3px solid var(--accent)}
.chip.c3 i{border:3px dashed var(--ink)}
/* suite mark */
.mark{position:absolute;display:flex;align-items:center;gap:10px;color:#9AA0A6;font-weight:500;white-space:nowrap;z-index:4}
.mark b{color:#E6E6E6;font-weight:700}
.dots{display:grid;grid-template-columns:repeat(3,7px);gap:3px}
.dots i{width:7px;height:7px;border-radius:2px;display:block;opacity:.55}
.dots i.on{opacity:1;box-shadow:0 0 0 1.5px #fff}
/* product glimpse: a Backstage-like page, light theme, tilted */
.stage{position:absolute;left:0;top:0;width:1280px;perspective:1500px}
.win{position:absolute;width:580px;border-radius:14px;overflow:hidden;display:flex;background:#fff;color:#111;z-index:2;transform-origin:center center;
 box-shadow:0 40px 80px rgba(0,0,0,.6),0 0 0 1px rgba(var(--rgb),.45),0 0 70px rgba(var(--rgb),.30)}
.side{width:46px;background:#171717;display:flex;flex-direction:column;align-items:center;gap:18px;padding-top:24px;flex:none}
.side i{width:20px;height:20px;border-radius:5px;border:2.5px solid #b5b5b5;display:block;position:relative}
.side i.s{border-color:#fff}.side i.s:before{content:"";position:absolute;left:-15px;top:-10px;width:4px;height:36px;background:var(--accent)}
.pg{flex:1;background:#F8F8F8;display:flex;flex-direction:column;min-width:0}
.hd{background:linear-gradient(90deg,var(--hd1),var(--hd2));color:#fff;padding:14px 20px 16px}
.hd small{display:block;font-size:13px;letter-spacing:.12em;text-transform:uppercase;font-weight:700;opacity:.85}
.hd strong{display:block;font-size:26px;font-weight:700;margin-top:2px;white-space:nowrap}
.card{margin:16px;background:#fff;border-radius:8px;border:1px solid #E6E6E6;overflow:hidden}
.pill{display:inline-flex;align-items:center;gap:7px;font-weight:700;padding:4px 10px;border-radius:9999px;font-size:15px;white-space:nowrap}
.pill i{width:10px;height:10px;border-radius:50%;display:inline-block}
.g{background:#e6f4ea;color:#0c632b}.g i{background:#1DB954}
.a{background:#fff1d6;color:#8a4b00}.a i{background:#F29900}
.r{background:#ffdcdc;color:#991919}.r i{background:#E22134}
.n{background:#f1f1f1;color:#555}.n i{background:#9e9e9e}
.bl{background:#dde9fd;color:#174ea6}.bl i{background:#1a73e8}
`;

// social (1280x640) and banner (1280x320) grids
const CSS_SOCIAL = `
html,body{height:640px}.stage{height:640px;perspective-origin:1000px 340px}
.txt{top:48px;bottom:48px;width:640px}
.eyebrow{font-size:23px}
h1{font-size:100px;letter-spacing:-2.5px;margin-top:18px}
.q{font-size:33px;margin-top:24px;max-width:610px}
.chips{gap:12px;margin-top:auto}
.chip{gap:11px;font-size:25px;padding:11px 20px}
.chip i{width:17px;height:17px}
.mark{right:44px;top:34px;font-size:18px}
.win{left:672px;top:110px;transform:rotateY(-13deg) rotateX(5deg) rotateZ(1deg) scale(.9)}
.xs{}
`;
const CSS_BANNER = `
html,body{height:320px}.stage{height:320px;perspective-origin:1000px 170px}
.txt{top:0;bottom:0;width:760px;justify-content:center}
.eyebrow{font-size:19px}
h1{font-size:72px;letter-spacing:-1.8px;margin-top:8px;white-space:nowrap}
.q{font-size:24px;margin-top:10px;white-space:nowrap}
.chips{gap:10px;margin-top:20px}
.chip{gap:9px;font-size:19px;padding:7px 15px}
.chip i{width:13px;height:13px}
.mark{right:30px;top:16px;font-size:14px}
.mark .dots{grid-template-columns:repeat(3,6px);gap:2px}.mark .dots i{width:6px;height:6px}
.win{left:772px;top:-14px;transform:rotateY(-13deg) rotateX(5deg) rotateZ(1deg) scale(.62)}
.xs{display:none!important}
`;

function bgFor(p, kind) {
  const c = p.rgb;
  if (kind === 'social') return `radial-gradient(520px 380px at 1010px 340px,rgba(${c},.36),transparent 70%),radial-gradient(420px 320px at 1240px 90px,rgba(${c},.16),transparent 70%),radial-gradient(500px 300px at 760px 640px,rgba(${c},.22),transparent 70%)`;
  return `radial-gradient(420px 260px at 1010px 160px,rgba(${c},.36),transparent 70%),radial-gradient(320px 200px at 1250px 20px,rgba(${c},.16),transparent 70%),radial-gradient(420px 180px at 780px 330px,rgba(${c},.20),transparent 70%)`;
}

function mark(current) {
  const dots = ORDER.map((id) => `<i style="background:${PLUGINS[id].accent}"${id === current ? ' class="on"' : ''}></i>`).join('');
  return `<div class="mark"><span class="dots">${dots}</span><span><b>GCP Backstage Plugins</b> · open-source suite</span></div>`;
}

// auto-fit: shrink a single-line element until it fits its box (guards against overflow if a name changes)
const FIT_JS = `<script>
document.fonts.ready.then(()=>{for(const el of document.querySelectorAll('[data-fit]')){
 const max=parseFloat(el.getAttribute('data-fit'));let s=parseFloat(getComputedStyle(el).fontSize);
 while(el.scrollWidth>Math.ceil(max)&&s>10){s-=1;el.style.fontSize=s+'px';}}
 document.body.setAttribute('data-ready','1');});
</script>`;

// ---------------------------------------------------------------- mock-ups (fictional, generic data)
const MOCKS = {
  'gcp-core': {
    hd: ['My projects', 'alex@example.com'],
    css: `
table{border-collapse:collapse;width:100%;table-layout:fixed}
th{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:#6E6E6E;text-align:left;padding:0 0 0 14px;height:36px;font-weight:700;background:#fafafa;border-bottom:1px solid #E6E6E6}
th:first-child{width:196px}th.c{text-align:center;padding:0}
td{padding:0 0 0 14px;height:66px;border-bottom:1px solid #E6E6E6;vertical-align:middle}
td.c{text-align:center;padding:0}
tr:last-child td{border-bottom:0}
td b{display:block;font-family:"Roboto Mono",monospace;font-weight:500;color:#0A6EBE;font-size:18px;white-space:nowrap}
td small{display:block;font-size:13px;color:#6E6E6E;margin-top:3px;font-weight:500}
.ck{display:inline-block;width:30px;height:30px;border-radius:50%;background:#1DB954;position:relative}
.ck:after{content:"";position:absolute;left:10px;top:5px;width:8px;height:15px;border:solid #fff;border-width:0 4px 4px 0;transform:rotate(45deg)}
.no{display:inline-block;width:18px;height:4px;border-radius:2px;background:#c4c4c4}`,
    body: `<div class="card"><table><thead><tr><th>Project</th><th class="c">read</th><th class="c">configure</th><th>via</th></tr></thead><tbody>
<tr><td><b>shop-web-dev</b><small>env dev</small></td><td class="c"><span class="ck"></span></td><td class="c"><span class="ck"></span></td><td><span class="pill n">group</span></td></tr>
<tr><td><b>shop-web-prod</b><small>env prod</small></td><td class="c"><span class="ck"></span></td><td class="c"><span class="no"></span></td><td><span class="pill n">group</span></td></tr>
<tr class="xs"><td><b>data-lake-prod</b><small>env prod</small></td><td class="c"><span class="ck"></span></td><td class="c"><span class="no"></span></td><td><span class="pill n">IAM</span></td></tr>
<tr><td><b>ml-sandbox-dev</b><small>env dev</small></td><td class="c"><span class="ck"></span></td><td class="c"><span class="ck"></span></td><td><span class="pill n">catalog</span></td></tr>
</tbody></table></div>`,
  },
  'gca-license-manager': {
    hd: ['License pool', 'Code Assist · Enterprise'],
    css: `
.pool{padding:18px 20px 14px}
.pool .k{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:#6E6E6E;font-weight:700}
.pool .big{font-size:56px;font-weight:900;letter-spacing:-1px;line-height:1.05;margin-top:4px;color:#111}
.pool .big span{color:#8a8a8a;font-weight:500;font-size:34px;letter-spacing:0}
.bar{height:14px;border-radius:7px;background:#eee;margin-top:10px;overflow:hidden;display:flex}
.bar i{display:block;height:100%}
.meta{display:flex;gap:10px;margin-top:12px}
.steps{border-top:1px solid #E6E6E6;padding:16px 20px 18px}
.steps .k{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:#6E6E6E;font-weight:700;display:flex;justify-content:space-between}
.steps .k em{font-style:normal;color:#174ea6;letter-spacing:.02em;text-transform:none;font-size:15px}
.row{display:flex;align-items:center;margin-top:14px}
.row .d{width:32px;height:32px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:15px;color:#fff;flex:none}
.row .l{flex:1;height:4px;background:#1DB954}
.row .l.o{background:#d0d0d0}
.d.ok{background:#1DB954}.d.sk{background:#bdbdbd}.d.wt{background:#1a73e8;box-shadow:0 0 0 4px #c9dcfb}.d.td{background:#fff;color:#8a8a8a;border:2.5px solid #c4c4c4}`,
    body: `<div class="card"><div class="pool"><div class="k">Seats assigned</div>
<div class="big">412 <span>/ 500</span></div>
<div class="bar"><i style="width:82.4%;background:#A142F4"></i><i style="width:1.2%;background:#d7b3fb"></i></div>
<div class="meta"><span class="pill g"><i></i>82 free</span><span class="pill bl"><i></i>6 reserved</span><span class="pill a xs"><i></i>14 idle &gt; 30 d</span></div></div>
<div class="steps"><div class="k">Request · sam@example.com <em>Step 8 of 9 · license</em></div>
<div class="row"><span class="d ok">1</span><span class="l"></span><span class="d ok">2</span><span class="l"></span><span class="d ok">3</span><span class="l"></span><span class="d ok">4</span><span class="l"></span><span class="d ok">5</span><span class="l"></span><span class="d sk">6</span><span class="l"></span><span class="d ok">7</span><span class="l"></span><span class="d wt">8</span><span class="l o"></span><span class="d td">9</span></div></div></div>`,
  },
  'looker-core-admin': {
    hd: ['Seats by tier', 'All instances · this month'],
    css: `
.t{padding:14px 20px 4px}
.tr{display:grid;grid-template-columns:150px 1fr 92px;align-items:center;gap:14px;height:62px;border-bottom:1px solid #eee}
.tr:last-child{border-bottom:0}
.tr .tn{font-weight:700;font-size:17px;white-space:nowrap}
.tr .tn small{display:block;font-weight:500;font-size:12px;color:#777;margin-top:2px}
.tr .v{font-family:"Roboto Mono",monospace;font-weight:700;font-size:18px;text-align:right;white-space:nowrap}
.tr .v span{color:#8a8a8a;font-weight:500}
.tb{position:relative;height:18px;border-radius:9px;background:#eee}
.tb i{position:absolute;left:0;top:0;bottom:0;border-radius:9px}
.tb b{position:absolute;top:-6px;bottom:-6px;width:3px;right:0;background:#333;border-radius:2px}
.foot{display:flex;gap:10px;padding:10px 20px 14px;border-top:1px solid #E6E6E6;background:#fafafa}`,
    body: `<div class="card"><div class="t">
<div class="tr"><div class="tn">Developer<small>cap 20</small></div><div class="tb"><i style="width:90%;background:#F29900"></i><b></b></div><div class="v">18<span>/20</span></div></div>
<div class="tr"><div class="tn">Standard<small>cap 160</small></div><div class="tb"><i style="width:89%;background:#4285F4"></i><b></b></div><div class="v">142<span>/160</span></div></div>
<div class="tr"><div class="tn">Viewer<small>cap 600</small></div><div class="tb"><i style="width:72%;background:#4285F4"></i><b></b></div><div class="v">431<span>/600</span></div></div>
<div class="tr xs"><div class="tn">Conversational<small>cap 25</small></div><div class="tb"><i style="width:36%;background:#4285F4"></i><b></b></div><div class="v">9<span>/25</span></div></div>
</div><div class="foot xs"><span class="pill a"><i></i>23 idle &gt; 60 d</span><span class="pill r"><i></i>4 direct IAM bindings</span></div></div>`,
  },
  'gcp-spend-protection': {
    hd: ['Project · env dev', 'ml-sandbox-dev'],
    css: `
.sp{display:flex;align-items:center;gap:18px;padding:18px 20px 10px}
.gauge{position:relative;width:230px;height:128px;flex:none}
.gauge svg{display:block}
.gauge .pct{position:absolute;left:0;right:0;bottom:2px;text-align:center;font-size:40px;font-weight:900;color:#111;line-height:1}
.gauge .pct small{display:block;font-size:13px;color:#6E6E6E;font-weight:700;letter-spacing:.06em;text-transform:uppercase;margin-top:3px}
.nums{display:flex;flex-direction:column;gap:6px;min-width:0}
.nums .k{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:#6E6E6E;font-weight:700}
.nums .m{font-size:30px;font-weight:900;font-family:"Roboto Mono",monospace;letter-spacing:-1px;white-space:nowrap}
.nums .m span{color:#8a8a8a;font-weight:500;font-size:20px;letter-spacing:0}
.alert{margin:6px 20px 14px;border-radius:8px;background:#fff4e0;border:1.5px solid #F29900;padding:10px 14px;display:flex;align-items:center;gap:12px}
.alert .ic{width:30px;height:30px;border-radius:50%;background:#F29900;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:900;font-size:20px;flex:none}
.alert .tx{font-size:16px;color:#5c3200;line-height:1.3}
.alert .tx b{display:block;font-size:17px;color:#3d2100}
.cap{display:flex;gap:10px;padding:0 20px 16px}`,
    body: `<div class="card"><div class="sp"><div class="gauge">
<svg width="230" height="128" viewBox="0 0 230 128"><path d="M20 118 A95 95 0 0 1 210 118" fill="none" stroke="#eee" stroke-width="22" stroke-linecap="round"/>
<path d="M20 118 A95 95 0 0 1 210 118" fill="none" stroke="#F29900" stroke-width="22" stroke-linecap="round" pathLength="100" stroke-dasharray="78 100"/>
<line x1="88" y1="31" x2="81" y2="10" stroke="#333" stroke-width="4" stroke-linecap="round"/></svg>
<div class="pct">78%<small>of budget</small></div></div>
<div class="nums"><div class="k">Month to date</div><div class="m">$1,560<span> / $2,000</span></div><div class="k" style="margin-top:4px">Month elapsed</div><div class="m">41%</div></div></div>
<div class="alert"><span class="ic">!</span><div class="tx"><b>Pacing warning</b>Spend runs at 1.9x the elapsed month</div></div>
<div class="cap xs"><span class="pill a"><i></i>Hard cap +10%</span><span class="pill n"><i></i>reversible · shadow mode</span></div></div>`,
  },
  'gcp-api-allowlist': {
    hd: ['APIs · env dev', 'payments-dev'],
    css: `
.ap{display:grid;grid-template-columns:1fr 118px 64px;align-items:center;gap:12px;height:62px;padding:0 18px;border-bottom:1px solid #eee}
.ap .nm{font-family:"Roboto Mono",monospace;font-weight:500;font-size:17px;color:#0A6EBE;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ap .nm small{display:block;font-family:Roboto,sans-serif;font-size:12px;color:#777;font-weight:500;margin-top:2px}
.sw{width:56px;height:30px;border-radius:15px;background:#cfcfcf;position:relative;justify-self:end}
.sw:after{content:"";position:absolute;top:3px;left:3px;width:24px;height:24px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3)}
.sw.on{background:#1E8E3E}.sw.on:after{left:29px}
.sw.st{background:#81C995;outline:3px dashed #1E8E3E;outline-offset:2px}.sw.st:after{left:29px}
.sw.lk{background:#e9e9e9}.sw.lk:after{background:#f6f6f6;box-shadow:none;border:2px solid #d0d0d0;width:20px;height:20px}
.rq{justify-self:end;font-size:14px;font-weight:700;color:#8a4b00;border:2px solid #F29900;border-radius:6px;padding:4px 8px}
.go{display:flex;align-items:center;justify-content:space-between;padding:12px 18px;background:#fafafa}
.go span{font-weight:700;font-size:16px;color:#0c632b}
.go b{background:#1E8E3E;color:#fff;border-radius:6px;padding:8px 14px;font-size:15px}`,
    body: `<div class="card">
<div class="ap"><div class="nm">bigquery.googleapis.com<small>data · enabled</small></div><span class="pill g"><i></i>Allowed</span><span class="sw on"></span></div>
<div class="ap"><div class="nm">run.googleapis.com<small>compute · staged</small></div><span class="pill g"><i></i>Allowed</span><span class="sw st"></span></div>
<div class="ap"><div class="nm">aiplatform.googleapis.com<small>AI · needs approval</small></div><span class="pill a"><i></i>Restricted</span><span class="rq">Ask</span></div>
<div class="ap xs"><div class="nm">ml.googleapis.com<small>legacy · locked off</small></div><span class="pill r"><i></i>Forbidden</span><span class="sw lk"></span></div>
<div class="go xs"><span>+1 to enable</span><b>Apply via GitOps</b></div></div>`,
  },
};

// ---------------------------------------------------------------- pages
function page({ title, kind, id, inner, bg }) {
  const p = PLUGINS[id] || PLUGINS['apigee-explorer'];
  const vars = `--accent:${p.accent};--ink:${p.ink};--rgb:${p.rgb};--hd1:${p.hd[0]};--hd2:${p.hd[1]}`;
  const size = kind === 'social' ? '1280×640' : '1280×320';
  return `<!doctype html><html lang="en"><head>
<!-- GCP plugin suite for Backstage: ${title}. Source of ${kind === 'social' ? 'social-preview' : 'banner'}.png, ${size}.
Generated by brand/_build/build.js (edit there, not here); rendered with Playwright, deviceScaleFactor 1.
Self-contained: Roboto and Roboto Mono embedded (SIL OFL 1.1), falls back to Helvetica/Arial.
Mock-up data is fictional (example.com). No logo or brand mark of Backstage, Google or their products; names used nominatively. -->
<meta charset="utf-8"><title>${title} (${size})</title>
<style>
${FONT_CSS}
${CSS}
${kind === 'social' ? CSS_SOCIAL : CSS_BANNER}
${(MOCKS[id] && MOCKS[id].css) || ''}
:root{${vars}}
.bg{background:${bg}}
</style></head><body>
<div class="bg"></div><div class="grid"></div>
${inner}
${FIT_JS}
</body></html>`;
}

function pluginPage(id, kind) {
  const p = PLUGINS[id];
  const m = MOCKS[id];
  const chips = p.chips.map((c, i) => `<div class="chip c${i + 1}"><i></i>${c}</div>`).join('');
  const social = kind === 'social';
  const h1 = social ? p.name.replace(' <em>', '<br><em>') : p.name;
  const txtW = social ? 640 : 760;
  const inner = `${mark(id)}
<div class="txt">
 <div class="eyebrow" data-fit="${txtW}">${p.eyebrow}</div>
 <h1 ${social ? '' : `data-fit="${txtW}"`}>${h1}</h1>
 <div class="q" ${social ? '' : `data-fit="${txtW}"`}>${social ? p.promise : p.promiseShort}</div>
 <div class="chips">${chips}</div>
</div>
<div class="stage"><div class="win" aria-hidden="true">
 <div class="side"><i></i><i></i><i class="s"></i><i></i><i></i></div>
 <div class="pg"><div class="hd"><small>${m.hd[0]}</small><strong>${m.hd[1]}</strong></div>${m.body}</div>
</div></div>`;
  return page({ title: `${p.plain} ${social ? 'social preview' : 'README banner'}`, kind, id, inner, bg: bgFor(p, kind) });
}

// suite banner: six tiles, one per plug-in, gcp-core marked as the foundation
const GLYPHS = {
  'gcp-core': `<span class="gl core"><i></i><i></i><i></i></span>`,
  'gca-license-manager': `<span class="gl gca"><i></i><b></b><u></u></span>`,
  'looker-core-admin': `<span class="gl lk"><i style="height:40%"></i><i style="height:70%"></i><i style="height:100%"></i></span>`,
  'gcp-spend-protection': `<span class="gl sp"><i></i><b></b></span>`,
  'gcp-api-allowlist': `<span class="gl al"><i class="on"></i><i></i><i class="on"></i></span>`,
  'apigee-explorer': `<span class="gl ax">${'<i></i>'.repeat(9)}</span>`,
};
function suitePage() {
  const tiles = ['apigee-explorer', 'gca-license-manager', 'looker-core-admin', 'gcp-spend-protection', 'gcp-api-allowlist'].map((id) => {
    const p = PLUGINS[id];
    return `<div class="tile${['gcp-spend-protection','gcp-api-allowlist'].includes(id)?' w':''}" style="--a:${p.accent};--k:${p.ink};--r:${p.rgb}">${GLYPHS[id]}<div><b>${p.plain}</b><small>${p.role}</small></div></div>`;
  }).join('');
  const core = PLUGINS['gcp-core'];
  const css = `
.tiles{position:absolute;left:574px;top:30px;width:676px;display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:10px;z-index:3}
.tile{grid-column:span 2}.tile.w{grid-column:span 3}
.tile{display:flex;align-items:center;gap:10px;height:78px;padding:0 10px;border-radius:12px;background:rgba(30,33,37,.94);border:1.5px solid rgba(var(--r),.55);box-shadow:0 0 28px rgba(var(--r),.16);border-top:4px solid var(--a)}
.tile b{display:block;color:#fff;font-size:15.5px;font-weight:700;white-space:nowrap;letter-spacing:-.2px}
.tile small{display:block;color:#B7BCC2;font-size:13px;font-weight:500;margin-top:3px;white-space:nowrap}
.tile.core{grid-column:1 / span 6;height:64px;justify-content:flex-start}
.tile.core small{display:inline;margin:0 0 0 10px}
.tile.core b{display:inline}
.gl{width:36px;height:36px;flex:none;display:flex;position:relative}
.gl.core{flex-direction:column;gap:3px;justify-content:center}.gl.core i{height:10px;border-radius:2px;background:var(--a)}.gl.core i:nth-child(1){margin:0 10px}.gl.core i:nth-child(2){margin:0 5px}
.gl.gca i{position:absolute;left:0;top:9px;width:18px;height:18px;border-radius:50%;border:5px solid var(--a)}.gl.gca b{position:absolute;left:16px;top:15px;width:20px;height:6px;background:var(--a);border-radius:2px}.gl.gca u{position:absolute;left:28px;top:19px;width:5px;height:9px;background:var(--a);border-radius:1px}
.gl.lk{align-items:flex-end;gap:4px;padding:2px}.gl.lk i{flex:1;background:var(--a);border-radius:2px}
.gl.sp i{position:absolute;left:2px;top:6px;width:36px;height:36px;border-radius:50%;border:6px solid var(--a);border-bottom-color:transparent;border-left-color:#3a3f45;transform:rotate(-45deg)}.gl.sp b{position:absolute;left:18px;top:10px;width:4px;height:16px;background:#fff;border-radius:2px;transform:rotate(35deg);transform-origin:bottom center}
.gl.al{flex-direction:column;gap:4px;justify-content:center}.gl.al i{height:10px;border-radius:5px;background:#3a3f45;position:relative}.gl.al i:after{content:"";position:absolute;top:1px;left:1px;width:8px;height:8px;border-radius:50%;background:#9aa0a6}.gl.al i.on{background:var(--a)}.gl.al i.on:after{left:auto;right:1px;background:#fff}
.gl.ax{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;padding:2px}.gl.ax i{border-radius:3px;background:var(--a);opacity:.9}.gl.ax i:nth-child(6){background:#F84C55}
.txt{width:500px}
`;
  const inner = `<style>${css}</style>
<div class="txt">
 <div class="eyebrow" data-fit="500">Open-source plug-ins for Backstage · Apache-2.0</div>
 <h1 data-fit="500">GCP Backstage <em>Plugins</em></h1>
 <div class="q" data-fit="500">Six plug-ins, <b>one foundation</b>, one look.</div>
 <div class="chips"><div class="chip c1"><i></i>Install one or all</div><div class="chip c2"><i></i>Shadow mode first</div></div>
</div>
<div class="tiles">${tiles}<div class="tile core" style="--a:${core.accent};--k:${core.ink};--r:${core.rgb}">${GLYPHS['gcp-core']}<div><b>GCP Core</b><small>Shared foundation: auth, project access, GitOps, ITSM, shared UI</small></div></div></div>`;
  const bg = `radial-gradient(300px 200px at 760px 120px,rgba(155,240,225,.20),transparent 70%),radial-gradient(260px 200px at 980px 60px,rgba(161,66,244,.20),transparent 70%),radial-gradient(260px 200px at 1180px 120px,rgba(66,133,244,.20),transparent 70%),radial-gradient(300px 180px at 860px 300px,rgba(242,153,0,.16),transparent 70%),radial-gradient(300px 180px at 1100px 300px,rgba(30,142,62,.20),transparent 70%)`;
  return page({ title: 'GCP plugin suite README banner', kind: 'banner', id: 'apigee-explorer', inner, bg });
}

// ---------------------------------------------------------------- write + render
function writeAll() {
  const jobs = [];
  for (const id of ORDER.filter((x) => MOCKS[x])) {
    const dir = path.join(BRAND, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'banner.html'), pluginPage(id, 'banner'));
    fs.writeFileSync(path.join(dir, 'social-preview.html'), pluginPage(id, 'social'));
    jobs.push([path.join(dir, 'banner.html'), 320], [path.join(dir, 'social-preview.html'), 640]);
  }
  const sdir = path.join(BRAND, 'suite');
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, 'banner.html'), suitePage());
  jobs.push([path.join(sdir, 'banner.html'), 320]);
  return jobs;
}

async function render(jobs) {
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  for (const [html, h] of jobs) {
    const page = await browser.newPage({ viewport: { width: 1280, height: h }, deviceScaleFactor: 1 });
    // a file this script has just written, under its own folder: no outside input
    // nosemgrep: javascript.playwright.security.audit.playwright-goto-injection.playwright-goto-injection
    await page.goto('file://' + html);
    await page.waitForSelector('body[data-ready="1"]');
    const out = html.replace(/\.html$/, '.png');
    await page.screenshot({ path: out, clip: { x: 0, y: 0, width: 1280, height: h } });
    await page.close();
    console.log('wrote', path.relative(BRAND, out));
  }
  await browser.close();
}

const jobs = writeAll();
if (!process.argv.includes('--html')) render(jobs).catch((e) => { console.error(e); process.exit(1); });
