// Background page of Din's built-in ad blocker (see electron/adblock.mts).
//
// Network blocking for the browser's persistent session happens here (and
// query stripping, electron/tracking-params.mts), through
// chrome.webRequest, so it coexists with other installed extensions: a
// session.webRequest listener in the main process would switch theirs off.
// The main process owns the filter lists and settings; it hands this page a
// serialized engine and the settings over the `dinAdblock` bridge
// (electron/adblock-preload.cjs), and this page reports back what it blocked.
//
// Electron gives every request a tabId of -1, so pages are told apart by
// documentId instead: a top document's requests name the site it's on (their
// initiator), and a frame's requests name their parent's document, which
// leads back to a top one. That site is what the user's allowlist is keyed
// on, and what blocked requests are reported against.
//
// `DinAdblockEngine` comes from engine.js (scripts/build-adblock-engine.mjs).

/* global chrome, DinAdblockEngine, dinAdblock */
'use strict';

const { FiltersEngine, NetworkFilter, Request, HeaderFilters, chromeHeaders, stripTrackingParams } = DinAdblockEngine;

/** @type {InstanceType<typeof FiltersEngine> | null} */
let engine = null;
/** uBO's `header=` filters, built with the engine (electron/adblock-headers.mts). */
let headerFilters = null;
let enabled = true;
/** Hostnames the user turned blocking off for. */
let allowlist = new Set();

/** The site each document is part of, by documentId. */
const documentSites = new Map();
const MAX_DOCUMENTS = 5000;

/** URLs blocked in each top document, by documentId (to count each once). */
const blockedIn = new Map();

/** Blocked URLs not yet reported to the main process, by site. */
const unreported = new Map();
let reportTimer = 0;

function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function remember(map, key, value) {
  map.set(key, value);
  if (map.size > MAX_DOCUMENTS) map.delete(map.keys().next().value);
}

/** The site a request's page is on, and the top document it belongs to. */
function pageOf(details) {
  if (details.type === 'main_frame') return { site: hostnameOf(details.url), top: '' };
  const parent = details.parentDocumentId && documentSites.get(details.parentDocumentId);
  const page = parent ?? {
    site: hostnameOf(details.initiator ?? ''),
    top: details.frameId === 0 ? (details.documentId ?? '') : '',
  };
  if (details.documentId && !documentSites.has(details.documentId)) {
    remember(documentSites, details.documentId, page);
  }
  return page;
}

function applySettings(settings) {
  enabled = settings.enabled;
  allowlist = new Set(settings.allowlist);
}

async function loadEngine() {
  const [serialized, rules] = await Promise.all([dinAdblock.engine(), dinAdblock.headerRules()]);
  engine = serialized ? FiltersEngine.deserialize(serialized) : null;
  headerFilters = engine ? new HeaderFilters(rules, NetworkFilter) : null;
}

function requestOf(details) {
  return Request.fromRawDetails({
    requestId: details.requestId,
    url: details.url,
    sourceUrl: details.initiator,
    type: details.type,
  });
}

/**
 * Whether a request blocked by `filter` is a site loading its own files, by a
 * rule that would block the site itself. Din never blocks a page the user
 * went to, so a generic rule that names its host (EasyList's `://ads.`, on
 * ads.withgoogle.com) would only take its scripts and styles and leave it
 * white. A rule aimed at one of its files, or at someone else's, still blocks.
 */
function blocksItsOwnSite(details, filter) {
  if (!filter || !details.initiator || hostnameOf(details.url) !== hostnameOf(details.initiator)) return false;
  const page = `${details.initiator}/`;
  const { filter: pageFilter } = engine.match(Request.fromRawDetails({ url: page, sourceUrl: page, type: 'main_frame' }));
  return !!pageFilter && pageFilter.getId() === filter.getId();
}

function reportBlocked({ site, top }, url) {
  if (!site) return;
  if (top) {
    let urls = blockedIn.get(top);
    if (!urls) {
      urls = new Set();
      remember(blockedIn, top, urls);
    }
    if (urls.has(url)) return;
    urls.add(url);
  }
  if (!unreported.has(site)) unreported.set(site, []);
  unreported.get(site).push(url);
  if (reportTimer) return;
  reportTimer = setTimeout(() => {
    reportTimer = 0;
    dinAdblock.reportBlocked([...unreported]);
    unreported.clear();
  }, 250);
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    // A page's or frame's tracking tokens (utm_source, fbclid, …) are taken
    // off before the request goes out, ads blocked or not
    // (electron/tracking-params.mts).
    if (details.type === 'main_frame' || details.type === 'sub_frame') {
      const clean = stripTrackingParams(details.url);
      if (clean !== details.url) return { redirectUrl: clean };
    }
    if (details.type === 'main_frame' || !enabled || !engine) return {};
    const page = pageOf(details);
    if (allowlist.has(page.site)) return {};
    const { match, redirect, filter } = engine.match(requestOf(details));
    if ((match || redirect) && blocksItsOwnSite(details, filter)) return {};
    if (redirect) {
      reportBlocked(page, details.url);
      return { redirectUrl: redirect.dataUrl };
    }
    if (match) {
      reportBlocked(page, details.url);
      return { cancel: true };
    }
    return {};
  },
  { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
  ['blocking'],
);

// Google's sign-in turns away an Electron browser that says it's Chrome, and
// lets in one that says it's Electron, so requests to it say so, whatever the
// ad blocker's settings (see electron/user-agent.mts, which does the same for
// private windows).
const GOOGLE_SIGN_IN = 'https://accounts.google.com/';
const electronUserAgent = dinAdblock.electronUserAgent();
if (electronUserAgent) {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => ({
      requestHeaders: [
        ...(details.requestHeaders ?? []).filter((h) => h.name.toLowerCase() !== 'user-agent'),
        { name: 'User-Agent', value: electronUserAgent },
      ],
    }),
    { urls: [`${GOOGLE_SIGN_IN}*`] },
    ['blocking', 'requestHeaders'],
  );
}

// Pages and frames get the client hints Chrome sends with them and Electron
// leaves off (see electron/client-hints.mts, which does the same for the
// in-memory sessions), whatever the ad blocker's settings: they're this
// session's, and only a listener here can add them. Valued as this page's
// own navigator.userAgentData, the same Chromium's.
const clientHints = (() => {
  const data = navigator.userAgentData;
  if (!data) return null;
  return [
    { name: 'Sec-CH-UA', value: data.brands.map(({ brand, version }) => `"${brand}";v="${version}"`).join(', ') },
    { name: 'Sec-CH-UA-Mobile', value: data.mobile ? '?1' : '?0' },
    { name: 'Sec-CH-UA-Platform', value: `"${data.platform}"` },
  ];
})();
if (clientHints) {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      if (details.url.startsWith(GOOGLE_SIGN_IN)) return {};
      const headers = details.requestHeaders ?? [];
      if (headers.some((h) => h.name.toLowerCase() === 'sec-ch-ua')) return {};
      return { requestHeaders: [...headers, ...clientHints] };
    },
    { urls: ['https://*/*'], types: ['main_frame', 'sub_frame'] },
    ['blocking', 'requestHeaders'],
  );
}

// A YouTube embed framed by an installed nsite or a Din app gets that page's
// origin as its Referer: Chromium sends none from those schemes, and YouTube's
// player refuses to play without one (error 153). See
// electron/youtube-embed.mts, which does the same for the in-memory sessions
// and names the page here: Chromium leaves the initiator off requests from
// schemes this extension has no permission for, so a missing one is the sign
// to ask. Referer can only be changed with extraHeaders.
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.initiator !== undefined) return {};
    const headers = details.requestHeaders ?? [];
    if (headers.some((h) => h.name.toLowerCase() === 'referer' && /^https?:/i.test(h.value ?? ''))) return {};
    const referrer = dinAdblock.embedReferrer(details.frameId);
    if (!referrer) return {};
    return {
      requestHeaders: [...headers.filter((h) => h.name.toLowerCase() !== 'referer'), { name: 'Referer', value: referrer }],
    };
  },
  {
    urls: [
      'https://www.youtube.com/embed/*',
      'https://youtube.com/embed/*',
      'https://www.youtube-nocookie.com/embed/*',
      'https://youtube-nocookie.com/embed/*',
    ],
    types: ['sub_frame'],
  },
  ['blocking', 'requestHeaders', 'extraHeaders'],
);

// Every top-level response's COOP goes to the pop-up blocker (popups.mts),
// and its Onion-Location and Nsite-Location to the address bar
// (site-locations.mts), and its Link to a JSON page's schema
// (json-schema.mts), blocking on or off: a session.webRequest listener
// there would switch this one off. Electron
// doesn't fire onHeadersReceived here; onResponseStarted, with the same
// headers, it does.
chrome.webRequest.onResponseStarted.addListener(
  (details) => {
    if (details.statusCode >= 300 && details.statusCode < 400) return;
    const header = (name) => details.responseHeaders?.find((h) => h.name.toLowerCase() === name)?.value ?? null;
    const links = details.responseHeaders?.filter((h) => h.name.toLowerCase() === 'link').map((h) => h.value ?? '');
    dinAdblock.reportDocument(
      details.url,
      header('cross-origin-opener-policy'),
      header('onion-location'),
      header('nsite-location'),
      links?.length ? links.join(', ') : null,
    );
  },
  { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] },
  ['responseHeaders'],
);

// uBO's `header=` filters block a response by its headers, as uBO does here:
// Ad-Shield's mirrors are new domains every few days, and are told by their
// servers' answers instead (a redirect to a `stg.` host, say). An exception
// in the lists for the request lets it through, as in uBO, unless the filter
// is $important.
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.type === 'main_frame' || !enabled || !engine || !headerFilters?.size) return {};
    const page = pageOf(details);
    if (allowlist.has(page.site)) return {};
    const request = requestOf(details);
    const filter = headerFilters.match(request, chromeHeaders(details.responseHeaders));
    if (!filter) return {};
    if (!filter.isImportant() && [...engine.matchAll(request)].some((f) => f.isException())) return {};
    reportBlocked(page, details.url);
    return { cancel: true };
  },
  { urls: ['http://*/*', 'https://*/*'] },
  ['blocking', 'responseHeaders'],
);

// Filters can add a Content-Security-Policy to documents (`$csp`).
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (!enabled || !engine || allowlist.has(pageOf(details).site)) return {};
    const policy = engine.getCSPDirectives(requestOf(details));
    if (!policy) return {};
    const responseHeaders = details.responseHeaders ?? [];
    responseHeaders.push({ name: 'Content-Security-Policy', value: policy });
    return { responseHeaders };
  },
  { urls: ['http://*/*', 'https://*/*'], types: ['main_frame', 'sub_frame'] },
  ['blocking', 'responseHeaders'],
);

dinAdblock.onSettings(applySettings);
dinAdblock.onEngineChanged(() => {
  loadEngine().catch((error) => console.error('adblock: engine reload failed', error));
});

// This page starts with the browser session's first page, which waits for
// `ready` (prepareAdblock in electron/adblock.mts), so nothing loads before
// the filters are in.
dinAdblock
  .settings()
  .then(applySettings)
  .then(loadEngine)
  .catch((error) => console.error('adblock: startup failed', error))
  .finally(() => dinAdblock.ready());
