#!/usr/bin/env node
// Fixes in installed packages that upstream hasn't released yet, applied to
// node_modules after every `npm i`/`npm ci` (package.json's postinstall) and
// by the DinOS Nix build (os/packages.nix, whose npm ci skips scripts).
//
// Each patch replaces an exact piece of a file. One already applied is
// skipped; one whose code isn't there fails the install, so an upgrade that
// changes it can't quietly drop the fix: check whether upstream has it, then
// remove the patch or update it.
//
//   node scripts/patch-deps.mjs          apply them
//   node scripts/patch-deps.mjs --check  only say whether they're applied

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

// Where a network filter's options start, as uBlock Origin finds it
// (static-filtering-parser.js, indexOfNetAnchor): from the last `$` back, the
// first followed by an option's name. Ghostery's engine takes the last
// unescaped `$`, and when that `$` is followed by `/` reads the whole line as
// the pattern, with no options; so a `$` ending a regexp in an option's value
// (uBO's `ipaddress=/^…$/`, `header=etag:/^W\/"…"$/`) turned filters meant
// for a few third-party servers into regexps that blocked YouTube's,
// X's and GitHub's own scripts in December 2026. With no `$` followed by an
// option's name, it's the last unescaped `$`, as before.
// https://github.com/ghostery/adblocker/issues/5878, fixed upstream by
// https://github.com/ghostery/adblocker/pull/5879: drop this once a release has it.
const OPTION_NAMES = [
  // uBO's (netOptionTokenDescriptors), and the engine's own.
  '1p', 'first-party', 'strict1p', 'strict-first-party', '3p', 'third-party', 'strict3p',
  'strict-third-party', 'all', 'badfilter', 'cname', 'content', 'csp', 'css', 'stylesheet',
  'denyallow', 'doc', 'document', 'ehide', 'elemhide', 'empty', 'frame', 'subdocument', 'from',
  'domain', 'font', 'genericblock', 'ghide', 'generichide', 'image', 'important', 'inline-font',
  'inline-script', 'ipaddress', 'match-case', 'media', 'method', 'mp4', '_', 'object',
  'object-subrequest', 'other', 'permissions', 'ping', 'beacon', 'popunder', 'popup', 'reason',
  'redirect', 'rewrite', 'redirect-rule', 'removeparam', 'queryprune', 'replace', 'requestheader',
  'responseheader', 'header', 'script', 'shide', 'specifichide', 'to', 'top', 'urlskip',
  'uritransform', 'xhr', 'xmlhttprequest', 'webrtc', 'websocket',
];
const optionsIndexFn = (findLast) => `// Din's patch (scripts/patch-deps.mjs): where a filter's options start, as uBO finds it.
// https://github.com/ghostery/adblocker/issues/5878
const DIN_OPTION_NAME = /^~?(?:${OPTION_NAMES.map((name) => name.replace(/[-]/g, '\\-')).join('|')})\\b/;
function dinOptionsIndex(line) {
    const last = ${findLast}(line, '$');
    for (let index = last; index !== -1; index = ${findLast}(line.slice(0, index), '$')) {
        if (DIN_OPTION_NAME.test(line.slice(index + 1))) {
            return index;
        }
    }
    return last;
}
`;

const ghostery = 'node_modules/@ghostery/adblocker/dist';
const PATCHES = [
  {
    file: `${ghostery}/esm/filters/network.js`,
    edits: [
      ["const MATCH_ALL = new RegExp('');\n", `${optionsIndexFn('findLastIndexOfUnescapedCharacter')}const MATCH_ALL = new RegExp('');\n`],
      ["const optionsIndex = findLastIndexOfUnescapedCharacter(line, '$');", 'const optionsIndex = dinOptionsIndex(line);'],
    ],
  },
  {
    file: `${ghostery}/commonjs/filters/network.js`,
    edits: [
      ["const MATCH_ALL = new RegExp('');\n", `${optionsIndexFn('(0, utils_js_1.findLastIndexOfUnescapedCharacter)')}const MATCH_ALL = new RegExp('');\n`],
      ["const optionsIndex = (0, utils_js_1.findLastIndexOfUnescapedCharacter)(line, '$');", 'const optionsIndex = dinOptionsIndex(line);'],
    ],
  },
];

const check = process.argv.includes('--check');
let failed = false;
for (const { file, edits } of PATCHES) {
  const target = path.join(root, file);
  let text = fs.readFileSync(target, 'utf8');
  let changed = false;
  for (const [before, after] of edits) {
    if (text.includes(after)) continue;
    if (check || !text.includes(before)) {
      console.error(`patch-deps: ${file}: ${check ? 'not patched' : `can't find ${JSON.stringify(before.slice(0, 60))}`}`);
      failed = true;
      continue;
    }
    text = text.replace(before, () => after);
    changed = true;
  }
  if (changed) fs.writeFileSync(target, text);
}
if (failed) process.exit(1);
