// The ad blocker's build: what goes into an engine besides its lists and the
// environment their `!#if`s see, raised whenever a build starts making
// something new from the same lists (1: the `header=` rules; 2: leaving out
// the filters Ghostery's engine misreads; 3: the engine's parser patched to
// read them, scripts/patch-deps.mjs). The worker (adblock-worker.mts) writes
// it beside the engine, and the main process (adblock.mts) rebuilds an engine
// from an older one at once, rather than once the engine is old, so a fix
// reaches the filters the day it ships.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

export const ENGINE_BUILD = 3;
