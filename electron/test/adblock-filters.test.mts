// uBlock Origin filters whose options hold a `$` (a regexp's end in
// `ipaddress=/^…$/` or `header=etag:/^W\/"…"$/`) must never become filters
// that block a site's own scripts. In December 2026 Ghostery's engine read
// such lines as one bare regexp, which blocked YouTube's webcomponents-sd.js,
// X's bundles and GitHub's assets. Two guards: the parser patch
// (scripts/patch-deps.mjs, applied on install) finds the options as uBO does,
// and the worker leaves the lines out anyway (adblock-headers.mts'
// withoutMisreadFilters).

import { FiltersEngine, NetworkFilter, Request } from '@ghostery/adblocker';
import { describe, expect, it } from 'vitest';
import { withoutMisreadFilters } from '../adblock-headers.mts';

/** Lines from uBlock filters and uBlock filters – Privacy, December 2026. */
const MISREAD = [
  String.raw`/^https:\/\/[0-9a-z]{6,12}\.(?:com|de|in)(?:\/[a-z]{2,10}){1,3}(?:\?id=\d+)?$/$script,xhr,3p,match-case,from=~edu|~gov,to=com|de|in,ipaddress=/^64\.120\.116\.15[34]$/`,
  String.raw`/^https:\/\/[0-9a-z]{7,25}\.com\/(?:assets|build|bundles|chunks|dist|files|j|public|scripts|static)?\/?(?:js\/)?[0-9_a-z]{6,16}\/?[0-9_a-z]{5,120}(?:[-.](?:app|bundle|ma?in|module|prod|index|v\d|vendor))?(?:\.js)?(?:\?r=\d)?$/$script,3p,match-case,to=~adatoolbar.com|~aswpsdkus.com,header=etag:/^W\/"[0-9a-f]{64}"$/`,
];

/** First-party requests those lines blocked. */
const SITES = [
  ['https://www.youtube.com/s/desktop/10f48ce7/jsbin/webcomponents-sd.vflset/webcomponents-sd.js', 'https://www.youtube.com/'],
  ['https://github.githubassets.com/assets/react-8fde0d8abb63d2b8.js', 'https://github.com/'],
  ['https://abs.twimg.com/x-web/x-web/assets/de475733c-c95767939202f.js', 'https://x.com/'],
];

const script = (url: string, sourceUrl: string) => Request.fromRawDetails({ url, sourceUrl, type: 'script' });

describe("the ad blocker's filter parsing", () => {
  it('finds the options of a filter with a $ in an option, so its unsupported ones drop it', () => {
    for (const line of MISREAD) expect(NetworkFilter.parse(line)).toBeNull();
  });

  it('blocks none of the sites with the patched engine, even given the lines', () => {
    const engine = FiltersEngine.parse(MISREAD.join('\n'));
    for (const [url, source] of SITES) expect(engine.match(script(url, source)).match).toBe(false);
  });

  it("leaves the lines out of what the worker gives the engine, and keeps the rest", () => {
    const kept = withoutMisreadFilters([...MISREAD, '||doubleclick.net^', 'youtube.com##+js(set, a, 1)'].join('\n'));
    expect(kept.split('\n')).toEqual(['||doubleclick.net^', 'youtube.com##+js(set, a, 1)']);
  });

  it('parses ordinary filters as before', () => {
    const regexp = NetworkFilter.parse('/foo$/$script');
    expect(regexp?.isRegex()).toBe(true);
    expect(regexp?.fromScript()).toBe(true);
    expect(regexp?.fromImage()).toBe(false);
    const escaped = NetworkFilter.parse(String.raw`||example.com/a\$b$image`);
    expect(escaped?.fromImage()).toBe(true);
    expect(escaped?.fromScript()).toBe(false);
    const thirdParty = NetworkFilter.parse('||example.com^$script,third-party');
    expect(thirdParty?.firstParty()).toBe(false);
    const engine = FiltersEngine.parse('||doubleclick.net^');
    expect(engine.match(script('https://securepubads.g.doubleclick.net/tag/js/gpt.js', 'https://news.example/')).match).toBe(true);
  });
});
