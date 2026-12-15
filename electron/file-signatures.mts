import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, open, realpath, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { GpgImport, GpgKey, SignatureResult, SigningKey } from '../src/shared/fileSignatures.ts';
import { embeddedDisplay, embeddedDisplayEnv } from './native-display.mts';

const FINGERPRINT = /^(?:[A-F0-9]{40}|[A-F0-9]{64})$/;
const GPG_TIMEOUT_MS = 5 * 60_000;
const MAX_GPG_OUTPUT = 4 * 1024 * 1024;
const MAX_KEY_FILE_BYTES = 16 * 1024 * 1024;
const SIGNING_FILE_CHANGED = 'The file changed. Reopen the signing window or run the command again.';
const IMPORT_FILE_CHANGED = 'The key file changed. Choose it again before importing.';

function stoppedReading(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EPIPE' || code === 'ECONNRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE';
}

async function digestFile(file: FileHandle, destination?: Writable): Promise<string> {
  const hash = createHash('sha256');
  const input = file.createReadStream({ autoClose: false, start: 0 });
  if (destination) {
    input.on('data', (chunk) => { hash.update(chunk); });
    try {
      await pipeline(input, destination);
    } catch (error) {
      // GnuPG can stop reading as soon as a signature fails verification.
      if (stoppedReading(error)) {
        return '';
      }
      throw error;
    }
  } else {
    for await (const chunk of input) {
      hash.update(chunk);
    }
  }
  return hash.digest('hex');
}

interface GpgOptions {
  input?: FileHandle | Buffer;
  signature?: FileHandle;
  /** It may ask for the key's passphrase, in pinentry's window. */
  pinentry?: 'graphical';
}

/**
 * Where pinentry can show its window: gpg-agent starts it with gpg's
 * environment, and Electron's names no display. GNOME's pinentry asks the
 * session bus to start GCR, so the bus needs the display too, even before
 * any native app has opened one.
 */
async function pinentryEnv(): Promise<NodeJS.ProcessEnv | undefined> {
  const display = await embeddedDisplay();
  // Signing with a cached passphrase needs no prompt.
  if (!display) return undefined;
  const env = await embeddedDisplayEnv(display);
  return {
    ...process.env,
    DISPLAY: env.DISPLAY,
    XAUTHORITY: env.XAUTHORITY,
    WAYLAND_DISPLAY: env.WAYLAND_DISPLAY,
    XDG_SESSION_TYPE: env.XDG_SESSION_TYPE,
    QT_QPA_PLATFORM: env.QT_QPA_PLATFORM,
    DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS,
  };
}

async function runGpg(args: string[], { input, signature, pinentry }: GpgOptions = {}) {
  // --no-options also stops GnuPG from making its home when there's none.
  if (!process.env.GNUPGHOME) {
    await mkdir(path.join(homedir(), '.gnupg'), { recursive: true, mode: 0o700 });
  }
  const child = spawn('gpg', ['--no-options', '--batch', '--no-tty', ...args], {
    env: pinentry === 'graphical' && process.env.DIN_DESKTOP_SESSION === '1' ? await pinentryEnv() : undefined,
    stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe', signature ? 'pipe' : 'ignore'],
  });
  const exited = new Promise<{ code: number | null; output: Buffer; error: string }>((resolve, reject) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    const stop = (message: string) => {
      reject(new Error(message));
      child.kill('SIGKILL');
    };
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_GPG_OUTPUT) {
        stop('GnuPG produced too much output.');
        return;
      }
      chunks.push(chunk);
    };
    const timer = setTimeout(() => stop('GnuPG did not finish in time.'), GPG_TIMEOUT_MS);
    child.stdout!.on('data', collect(stdout));
    child.stderr!.on('data', collect(stderr));
    child.once('error', (error: NodeJS.ErrnoException) => {
      reject(error.code === 'ENOENT' ? new Error('Install GnuPG to use OpenPGP.', { cause: error }) : error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output: Buffer.concat(stdout), error: Buffer.concat(stderr).toString().trim() });
    });
  });
  try {
    const streamed = Buffer.isBuffer(input)
      ? pipeline([input], child.stdin!).catch((error) => { if (!stoppedReading(error)) { throw error; } })
      : input && digestFile(input, child.stdin!);
    const [result, digest, signatureDigest] = await Promise.all([
      exited,
      streamed,
      signature && digestFile(signature, child.stdio[3] as Writable),
    ]);
    return { ...result, digest, signatureDigest };
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
}

function decodeUid(field = ''): string {
  return field.replace(/(?:\\x[0-9a-f]{2})+|\\\\/gi, (part) =>
    part === '\\\\' ? '\\' : Buffer.from(part.replace(/\\x/gi, ''), 'hex').toString());
}

async function listSigningKeys(): Promise<SigningKey[]> {
  const { code, output, error } = await runGpg(['--with-colons', '--with-subkey-fingerprint', '--list-secret-keys']);
  if (code !== 0) {
    throw new Error(error || 'GnuPG could not list signing keys.');
  }
  const keys: SigningKey[] = [];
  let current: SigningKey[] = [];
  let name = '';
  let usable = false;
  let primaryUsable = false;
  for (const line of output.toString().split('\n')) {
    const fields = line.split(':');
    const [kind, validity] = fields;
    if (kind === 'sec' || kind === 'ssb') {
      const capabilities = fields[11] ?? '';
      const active = !/^[reid]/.test(validity) && !capabilities.includes('D');
      if (kind === 'sec') {
        current = [];
        name = '';
        primaryUsable = active;
      }
      usable = primaryUsable && active && capabilities.includes('s') && fields[14] !== '#';
    } else if (kind === 'uid' && !name && !/^[reid]/.test(validity)) {
      name = decodeUid(fields[9]);
      for (const key of current) {
        key.name = name;
      }
    } else if (kind === 'fpr' && usable && FINGERPRINT.test(fields[9] ?? '')) {
      const key = { fingerprint: fields[9], name };
      keys.push(key);
      current.push(key);
    }
  }
  return keys;
}

async function keyCommand(args: string[], failure: string, options?: GpgOptions): Promise<Buffer> {
  const { code, output, error } = await runGpg(args, options);
  if (code !== 0) {
    throw new Error(error || failure);
  }
  return output;
}

function keyStatus(validity: string, capabilities: string): GpgKey['status'] {
  switch (validity) {
    case 'r': return 'revoked';
    case 'e': return 'expired';
    case 'i': return 'invalid';
    case 'd': return 'disabled';
    default: return capabilities.includes('D') ? 'disabled' : 'active';
  }
}

function parseKeyring(output: Buffer): { keys: GpgKey[]; revocations: string[] } {
  const keys: GpgKey[] = [];
  const revocations = new Set<string>();
  let key: GpgKey | undefined;
  for (const line of output.toString().split('\n')) {
    const fields = line.split(':');
    const [kind, validity] = fields;
    const hasSecret = !!fields[14] && fields[14] !== '#';
    if (kind === 'pub' || kind === 'sec') {
      key = {
        fingerprint: '',
        name: '',
        hasSecret: kind === 'sec' || hasSecret,
        inactiveName: false,
        expiresAt: Number(fields[6]) || null,
        status: keyStatus(validity, fields[11] ?? ''),
      };
    } else if (key && kind === 'fpr' && !key.fingerprint) {
      if (!FINGERPRINT.test(fields[9] ?? '')) {
        key = undefined;
        continue;
      }
      key.fingerprint = fields[9];
      keys.push(key);
    } else if (key && kind === 'uid' && (!key.name || key.inactiveName)) {
      const inactive = /^[reid]/.test(validity);
      const name = decodeUid(fields[9]);
      if (name && (!key.name || !inactive)) {
        key.name = name;
        key.inactiveName = inactive;
      }
    } else if (key && (kind === 'ssb' || (kind === 'sub' && hasSecret))) {
      key.hasSecret = true;
    } else if (kind === 'rvs' && validity === '!') {
      revocations.add(FINGERPRINT.test(fields[12] ?? '') ? fields[12] : fields[4]);
    }
  }
  return { keys, revocations: [...revocations] };
}

async function listKeyring(fingerprint?: string): Promise<GpgKey[]> {
  const args = ['--with-colons', '--with-fingerprint', '--with-secret', '--list-keys'];
  if (fingerprint) {
    args.push('--', fingerprint);
  }
  return parseKeyring(await keyCommand(args, 'GnuPG could not list keys.')).keys;
}

async function createKey(name: unknown, email: unknown): Promise<void> {
  const user = typeof name === 'string' ? name.trim() : '';
  const address = typeof email === 'string' ? email.trim() : '';
  if (!user || user.length > 100 || /[<>\p{Cc}\p{Bidi_Control}]/u.test(user)) {
    throw new Error('Enter a name of up to 100 characters without angle brackets or control characters.');
  }
  if (address.length > 254 || !/^[^\s<>@\p{Cc}\p{Bidi_Control}]+@[^\s<>@\p{Cc}\p{Bidi_Control}]+$/u.test(address)) {
    throw new Error('Enter an email address.');
  }
  await keyCommand(
    ['--quick-generate-key', '--', `${user} <${address}>`, 'ed25519', 'sign', '2y'],
    'GnuPG could not create the signing key.', { pinentry: 'graphical' },
  );
}

async function primaryFingerprint(value: unknown): Promise<string> {
  const fingerprint = typeof value === 'string' ? value.toUpperCase() : '';
  if (!FINGERPRINT.test(fingerprint)) {
    throw new Error('A full OpenPGP fingerprint is required.');
  }
  if (!(await listKeyring(fingerprint)).some((key) => key.fingerprint === fingerprint)) {
    throw new Error('No primary key matches that fingerprint.');
  }
  return fingerprint;
}

async function removeKey(value: unknown): Promise<void> {
  const fingerprint = await primaryFingerprint(value);
  await keyCommand(['--yes', '--delete-secret-and-public-key', '--', fingerprint], 'GnuPG could not remove the key.');
}

interface OpenFile {
  file: string;
  actual: string;
  handle: FileHandle;
  version: string;
}

function absoluteFile(file: unknown): string {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')) {
    throw new Error('An absolute file path is required.');
  }
  return file;
}

function checkUserPath(actual: string, profile: string): void {
  if (actual === profile || actual.startsWith(profile + path.sep)) {
    throw new Error('Choose a file outside the Din profile.');
  }
}

async function openRegular(value: unknown, profile: string): Promise<OpenFile> {
  const file = absoluteFile(value);
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) {
      throw new Error('Choose a regular file.');
    }
    const actual = await realpath(`/proc/self/fd/${handle.fd}`);
    checkUserPath(actual, profile);
    return { handle, file, actual, version: fileVersion(info, actual) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function keyFile(file: unknown, profile: string): Promise<Buffer> {
  const { handle } = await openRegular(file, profile);
  try {
    const { size } = await handle.stat();
    if (size > MAX_KEY_FILE_BYTES) {
      throw new Error('Choose an OpenPGP key file smaller than 16 MiB.');
    }
    const bytes = Buffer.allocUnsafe(size + 1);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, read);
      if (!bytesRead) {
        break;
      }
      read += bytesRead;
    }
    if (read !== size) {
      throw new Error(IMPORT_FILE_CHANGED);
    }
    return bytes.subarray(0, size);
  } finally {
    await handle.close();
  }
}

async function prepareKeyImport(file: unknown, profile: string): Promise<GpgImport> {
  return previewKeys(await keyFile(file, profile));
}

async function importKeys(file: unknown, digest: unknown, profile: string): Promise<void> {
  return importKeyBytes(await keyFile(file, profile), digest);
}

/** Bytes an app read from a file the user handed it (the `gpg` permission's import). */
function keyData(value: unknown): Buffer {
  if (!(value instanceof Uint8Array || value instanceof ArrayBuffer)) {
    throw new Error('Choose an OpenPGP key file.');
  }
  const bytes = Buffer.from(value instanceof ArrayBuffer ? new Uint8Array(value) : value);
  if (bytes.length > MAX_KEY_FILE_BYTES) {
    throw new Error('Choose an OpenPGP key file smaller than 16 MiB.');
  }
  return bytes;
}

async function previewKeys(bytes: Buffer): Promise<GpgImport> {
  const preview = parseKeyring(await keyCommand(
    ['--with-colons', '--with-fingerprint', '--import-options', 'show-only', '--dry-run', '--import'],
    'GnuPG could not read the key file.', { input: bytes },
  ));
  if (preview.keys.length === 0 && preview.revocations.length === 0) {
    throw new Error('Choose a file that contains OpenPGP keys or a revocation for a key in your keyring.');
  }
  return { digest: createHash('sha256').update(bytes).digest('hex'), ...preview };
}

async function importKeyBytes(bytes: Buffer, digest: unknown): Promise<void> {
  if (digest !== createHash('sha256').update(bytes).digest('hex')) {
    throw new Error(IMPORT_FILE_CHANGED);
  }
  await keyCommand(['--import'], 'GnuPG could not import the file.', { input: bytes, pinentry: 'graphical' });
}

/** A key's armored public key, for an app to save where the user picks. */
async function publicKey(value: unknown): Promise<string> {
  const fingerprint = await primaryFingerprint(value);
  const output = await keyCommand(['--armor', '--export', '--', fingerprint], 'GnuPG could not export the public key.');
  if (!output.length) {
    throw new Error('No public key matches that fingerprint.');
  }
  return output.toString();
}

async function exportKey(value: unknown, destination: unknown, profile: string): Promise<void> {
  const fingerprint = await primaryFingerprint(value);
  const file = absoluteFile(destination);
  const directory = await open(path.dirname(file), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const descriptor = `/proc/self/fd/${directory.fd}`;
    checkUserPath(await realpath(descriptor), profile);
    const output = await keyCommand(['--armor', '--export', '--', fingerprint], 'GnuPG could not export the public key.');
    if (!output.length) {
      throw new Error('No public key matches that fingerprint.');
    }
    const staging = await mkdtemp(`${descriptor}/.din-key-`);
    const draft = `${staging}/public.asc`;
    const target = `${descriptor}/${path.basename(file)}`;
    try {
      await writeFile(draft, output);
      try {
        await link(draft, target);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'EOPNOTSUPP') {
          throw error;
        }
        // FAT and exFAT have no hard links. Copy exclusively; Node removes failed copies.
        await copyFile(draft, target, constants.COPYFILE_EXCL);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error('A file already exists there. Choose a new name.', { cause: error });
      }
      throw error;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } finally {
    await directory.close();
  }
}

function fileVersion(info: BigIntStats, actual: string): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${actual}`;
}

async function checkUnchanged(inputs: [OpenFile, string][], profile: string): Promise<void> {
  const check = (mode: 'digest' | 'version') => Promise.all(inputs.map(async ([opened, digest]) => {
    const current = await openRegular(opened.file, profile);
    try {
      if (current.version !== opened.version || (mode === 'digest' && await digestFile(current.handle) !== digest)) {
        throw new Error('The file changed during the operation.');
      }
    } finally {
      await current.handle.close();
    }
  }));
  await check('digest');
  // An editor may have replaced either path while we were reading its bytes.
  await check('version');
}

async function signFile(file: unknown, fingerprint: unknown, approval: unknown, profile: string): Promise<string> {
  if (typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint)) {
    throw new Error('A full signing key fingerprint is required.');
  }
  const opened = await openRegular(file, profile);
  try {
    const prefix = `${opened.version}:`;
    if (typeof approval !== 'string' || !approval.startsWith(prefix)) {
      throw new Error(SIGNING_FILE_CHANGED);
    }
    // Create the sidecar in the checked directory even if its path is renamed.
    const directory = await open(path.dirname(opened.actual), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const { fd } = directory;
      const name = path.basename(opened.actual);
      const relative = `/proc/self/fd/${fd}/${name}`;
      const byDirectory = await stat(relative, { bigint: true });
      if (fileVersion(byDirectory, opened.actual) !== opened.version) {
        throw new Error(SIGNING_FILE_CHANGED);
      }
      const { code, output, error, digest } = await runGpg(
        ['--local-user', `${fingerprint}!`, '--output', '-', '--detach-sign'],
        { input: opened.handle, pinentry: 'graphical' },
      );
      if (code !== 0 || output.length === 0 || !digest) {
        throw new Error(error || 'GnuPG could not sign the file.');
      }
      // Timestamps alone are not enough on disks such as FAT. Publish only
      // if GnuPG received the approved bytes and the path still holds them.
      if (approval !== prefix + digest) {
        throw new Error(SIGNING_FILE_CHANGED);
      }
      await checkUnchanged([[opened, digest]], profile);
      try {
        await writeFile(`${relative}.sig`, output, { flag: 'wx' });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error('A signature file already exists. Move it before signing again.', { cause: error });
        }
        throw error;
      }
      return `${opened.actual}.sig`;
    } finally {
      await directory.close();
    }
  } finally {
    await opened.handle.close();
  }
}

async function verifyFile(file: unknown, signature: unknown, profile: string): Promise<SignatureResult> {
  const data = await openRegular(file, profile);
  try {
    const detached = await openRegular(signature, profile);
    try {
      const { code, output, error, digest, signatureDigest } = await runGpg([
        '--no-auto-key-retrieve', '--no-auto-key-import', '--pinentry-mode', 'error',
        '--enable-special-filenames', '--status-fd', '1', '--verify', '--', '-&3', '-',
      ], { input: data.handle, signature: detached.handle });
      const statuses = output.toString().split('\n')
        .filter((line) => line.startsWith('[GNUPG:] '))
        .map((line) => line.slice(9).split(' '));
      const has = (tag: string) => statuses.some(([kind]) => kind === tag);
      // An embedded message is not a signature over the separately selected file.
      if (has('PLAINTEXT') || statuses.filter(([kind]) => kind === 'NEWSIG').length > 1 || has('NODATA') || has('BADARMOR')) {
        return { status: 'invalid' };
      }
      if (has('NO_PUBKEY')) {
        return { status: 'missing-key' };
      }
      if (has('REVKEYSIG') || has('EXPSIG') || has('EXPKEYSIG')) {
        return { status: 'expired-or-revoked' };
      }
      const valid = statuses.find(([kind]) => kind === 'VALIDSIG');
      const fingerprint = valid?.[10] ?? valid?.[1] ?? '';
      const distrusted = has('TRUST_NEVER');
      if ((code === 0 || distrusted) && has('GOODSIG') && FINGERPRINT.test(fingerprint) && digest && signatureDigest) {
        await checkUnchanged([[data, digest], [detached, signatureDigest]], profile);
        const trusted = !distrusted && (has('TRUST_FULLY') || has('TRUST_ULTIMATE'));
        return { status: trusted ? 'trusted' : 'untrusted', fingerprint };
      }
      if (has('BADSIG') || has('ERRSIG')) {
        return { status: 'invalid' };
      }
      throw new Error(error || 'GnuPG could not verify the signature.');
    } finally {
      await detached.handle.close();
    }
  } finally {
    await data.handle.close();
  }
}

/**
 * The keyring's handlers. `file-signatures:keyring`, `create-key`,
 * `public-key`, `preview-key-data`, `import-key-data` and `remove-key` are
 * also the `gpg` permission's (electron/din-apps.mts, Passwords), which
 * hears `file-signatures:changed`; the ones that take paths, and signing,
 * stay the desktop's.
 */
export function registerSignatureHandlers({ assertShellSender, sendToShell, profilePath }: {
  assertShellSender: (event: IpcMainInvokeEvent) => void;
  sendToShell: (channel: string, payload?: unknown) => void;
  profilePath: string;
}): void {
  /** Tell the desktop and Passwords the keyring changed, whatever came of the change. */
  const changing = async <T,>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } finally {
      sendToShell('file-signatures:changed');
    }
  };
  ipcMain.handle('file-signatures:keys', (event) => {
    assertShellSender(event);
    return listSigningKeys();
  });
  ipcMain.handle('file-signatures:keyring', (event) => {
    assertShellSender(event);
    return listKeyring();
  });
  ipcMain.handle('file-signatures:create-key', (event, name: unknown, email: unknown) => {
    assertShellSender(event);
    return changing(createKey(name, email));
  });
  ipcMain.handle('file-signatures:prepare-import', async (event, file: unknown) => {
    assertShellSender(event);
    return prepareKeyImport(file, await realpath(profilePath));
  });
  ipcMain.handle('file-signatures:import-keys', async (event, file: unknown, digest: unknown) => {
    assertShellSender(event);
    return changing(realpath(profilePath).then((profile) => importKeys(file, digest, profile)));
  });
  ipcMain.handle('file-signatures:preview-key-data', (event, data: unknown) => {
    assertShellSender(event);
    return previewKeys(keyData(data));
  });
  ipcMain.handle('file-signatures:import-key-data', (event, data: unknown, digest: unknown) => {
    assertShellSender(event);
    return changing(importKeyBytes(keyData(data), digest));
  });
  ipcMain.handle('file-signatures:export-key', async (event, fingerprint: unknown, file: unknown) => {
    assertShellSender(event);
    return exportKey(fingerprint, file, await realpath(profilePath));
  });
  ipcMain.handle('file-signatures:public-key', (event, fingerprint: unknown) => {
    assertShellSender(event);
    return publicKey(fingerprint);
  });
  ipcMain.handle('file-signatures:remove-key', (event, fingerprint: unknown) => {
    assertShellSender(event);
    return changing(removeKey(fingerprint));
  });
  ipcMain.handle('file-signatures:prepare', async (event, file: unknown) => {
    assertShellSender(event);
    const { handle, version } = await openRegular(file, await realpath(profilePath));
    try {
      return `${version}:${await digestFile(handle)}`;
    } finally {
      await handle.close();
    }
  });
  ipcMain.handle('file-signatures:sign', async (event, file: unknown, fingerprint: unknown, version: unknown) => {
    assertShellSender(event);
    return signFile(file, fingerprint, version, await realpath(profilePath));
  });
  ipcMain.handle('file-signatures:verify', async (event, file: unknown, signature: unknown) => {
    assertShellSender(event);
    return verifyFile(file, signature, await realpath(profilePath));
  });
}
