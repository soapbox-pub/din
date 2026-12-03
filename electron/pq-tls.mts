// Post-quantum key exchange for every TLS connection Node makes in this
// process: tls.connect, https, and fetch (undici) alike, so Mail's IMAP and
// SMTP, Blossom, nsites, the App Store and everything else main reaches.
//
// Chromium (the Web Browser, apps, relays' WebSockets) offers X25519MLKEM768
// already, but Electron's Node is built on BoringSSL, which offers only
// classical groups unless asked: everything main fetched could be recorded
// now and decrypted once a quantum computer can break X25519. Hybrid
// X25519MLKEM768 stays as strong as X25519 alone if ML-KEM falls, and
// servers without it get X25519 and the NIST curves as before.
//
// Imported first by every process that makes connections (main.mts,
// adblock-worker.mts): a process has its own `tls`, and a socket takes the
// default as it's opened.

import tls from 'node:tls';

export const TLS_GROUPS = 'X25519MLKEM768:X25519:P-256:P-384';

tls.DEFAULT_ECDH_CURVE = TLS_GROUPS;
