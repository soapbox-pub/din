import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { upCommand } from '../../electron/server-up.mts';

describe('upCommand', () => {
  let dir: string;
  let podman: string;

  /** Point `podman` at a build of it, as an update to the feature does. */
  const install = (build: string) => {
    fs.writeFileSync(path.join(dir, build), '');
    fs.rmSync(podman, { force: true });
    fs.symlinkSync(path.join(dir, build), podman);
  };

  /** Bring it up with a compose that says its arguments and exits with `code`. */
  const up = (code = 0) => {
    const compose = path.join(dir, 'compose');
    fs.writeFileSync(compose, `#!/bin/sh\necho "$@"\nexit ${code}\n`, { mode: 0o755 });
    const [file, ...args] = upCommand({ bash: 'bash', podman, compose: [compose, '-p', 'my app'], madeWith: path.join(dir, 'made with') });
    const { status, stdout } = spawnSync(file, args, { encoding: 'utf8' });
    return { status, said: stdout.trim() };
  };

  const kept = { status: 0, said: '-p my app up -d --remove-orphans' };
  const anew = { status: 0, said: `${kept.said} --force-recreate` };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'din-server-up-'));
    podman = path.join(dir, 'podman');
    install('podman-1');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('makes containers anew only when Podman changed', () => {
    expect(up()).toEqual(anew);
    expect(up()).toEqual(kept);
    install('podman-2');
    expect(up()).toEqual(anew);
    expect(up()).toEqual(kept);
  });

  it('makes them anew again after failing to, even back on the Podman before', () => {
    up();
    install('podman-2');
    expect(up(3).status).toBe(3);
    install('podman-1');
    expect(up()).toEqual(anew);
  });

  it('says when bringing them up fails', () => {
    up();
    expect(up(4)).toEqual({ ...kept, status: 4 });
  });
});
