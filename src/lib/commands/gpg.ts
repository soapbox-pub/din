import { getSignatureBridge, gpgKeyName, GPG_IMPORT_WARNING, GPG_REMOVE_WARNING, visibleSignatureText } from '@/lib/fileSignatures';
import { PASSWORDS_KEYS_PARAMS } from '@/shared/fileSignatures';
import { resolvePath } from './parse';
import { CommandError, type Area, type Param } from './types';
import { call, command, need } from './util';

const FILE = { name: 'file', type: 'path', positional: true, help: 'Key file path' } satisfies Param;
const FINGERPRINT = { name: 'fingerprint', type: 'string', positional: true, help: 'Full primary fingerprint from din gpg list' } satisfies Param;

export const gpgArea: Area = {
  name: 'gpg',
  summary: 'The GnuPG keyring, as Passwords → Keys shows it',
  commands: [
    command('gpg', 'list', 'List the keyring\'s primary keys: fingerprint, secret or public, status and user ID (din files signing-keys lists only those that can sign)', [], async () => {
      const keys = await call(need(getSignatureBridge(), 'The GnuPG keyring').keyring());
      return {
        data: keys,
        text: keys.map((key) => `${key.fingerprint}\t${key.hasSecret ? 'secret' : 'public'}\t${key.status}\t${gpgKeyName(key)}`).join('\n'),
      };
    }),
    command('gpg', 'create', 'Create an Ed25519 signing key for two years (GnuPG asks for its passphrase on screen)', [
      { name: 'name', type: 'string', positional: true, help: 'Name for the key' },
      { name: 'email', type: 'string', positional: true, help: 'Email address for the key' },
    ], async (args) => {
      const bridge = need(getSignatureBridge(), 'The GnuPG keyring');
      await call(bridge.createKey(args.string('name'), args.string('email')));
      return { text: 'Signing key created.' };
    }),
    command('gpg', 'import', 'Import OpenPGP keys from a file (asks on screen first)', [FILE], async (args, ctx) => {
      const bridge = need(getSignatureBridge(), 'The GnuPG keyring');
      const file = resolvePath(args.string('file'), ctx.cwd);
      const { digest, keys, revocations } = await call(bridge.prepareImport(file));
      const details = [
        ...keys.map((key) => `${gpgKeyName(key)}${key.hasSecret ? ' (private key data)' : ''}${key.status === 'active' ? '' : ` (${key.status} key)`}\n${key.fingerprint}`),
        ...revocations.map((fingerprint) => `Revocation certificate\n${fingerprint}`),
      ].join('\n\n');
      if (!(await ctx.confirm({
        title: 'Import OpenPGP keys?', description: `${GPG_IMPORT_WARNING}\n\n${details}`, action: 'Import Keys',
      }))) {
        throw new CommandError('Key import cancelled.');
      }
      await call(bridge.importKeys(file, digest));
      return { text: 'Key file imported.' };
    }),
    command('gpg', 'export', 'Save an armored public key to a new file', [FINGERPRINT, FILE], async (args, ctx) => {
      const bridge = need(getSignatureBridge(), 'The GnuPG keyring');
      const file = resolvePath(args.string('file'), ctx.cwd);
      await call(bridge.exportKey(args.string('fingerprint'), file));
      return { data: { file }, text: visibleSignatureText(file) };
    }),
    command('gpg', 'remove', 'Remove a key from this keyring (asks on screen first)', [FINGERPRINT], async (args, ctx) => {
      const bridge = need(getSignatureBridge(), 'The GnuPG keyring');
      const fingerprint = args.string('fingerprint').toUpperCase();
      if (!(await ctx.confirm({
        title: 'Remove this GPG key?',
        description: `${visibleSignatureText(fingerprint)}\n\n${GPG_REMOVE_WARNING}`,
        action: 'Remove Key',
        destructive: true,
      }))) {
        throw new CommandError('Key removal cancelled.');
      }
      await call(bridge.removeKey(fingerprint));
      return { text: 'Key removed.' };
    }),
    command('gpg', 'open', 'Open Passwords on its Keys', [], (_args, ctx) => {
      ctx.actions.open('passwords', { ...PASSWORDS_KEYS_PARAMS, nonce: Date.now() });
      return { text: 'Opened Passwords → Keys' };
    }),
  ],
};
