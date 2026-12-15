import { getSignatureBridge, signatureMessage, visibleSignatureText } from '@/lib/fileSignatures';
import { resolvePath } from './parse';
import { CommandError, type Area, type Param } from './types';
import { call, command, need } from './util';

const FILE = { name: 'file', type: 'path', positional: true, help: 'Path to the original file' } satisfies Param;

export const filesArea: Area = {
  name: 'files',
  summary: 'Files: create and verify detached OpenPGP signatures',
  commands: [
    command('files', 'signing-keys', 'List GnuPG keys that can sign, with their fingerprints (din gpg list shows the whole keyring, and din gpg create makes one)', [], async () => {
      const bridge = need(getSignatureBridge(), 'File signatures');
      const keys = await call(bridge.keys());
      return {
        text: keys.map(({ fingerprint, name }) => `${fingerprint}\t${visibleSignatureText(name)}`).join('\n'),
        data: keys,
      };
    }),
    command('files', 'sign', 'Create a detached .sig file (asks on screen first)', [
      FILE,
      { name: 'key', type: 'string', help: 'Full signing key fingerprint from din files signing-keys' },
    ], async (args, ctx) => {
      const bridge = need(getSignatureBridge(), 'File signatures');
      const file = resolvePath(args.string('file'), ctx.cwd);
      const fingerprint = args.string('key').toUpperCase();
      const [version, keys] = await Promise.all([call(bridge.prepare(file)), call(bridge.keys())]);
      if (!keys.some((key) => key.fingerprint === fingerprint)) {
        throw new CommandError('No signing key matches that fingerprint. Run din files signing-keys.');
      }
      const allowed = await ctx.confirm({
        title: 'Sign this file?',
        description: `${visibleSignatureText(file)}\n\nSigning key: ${fingerprint}`,
        action: 'Sign File',
      });
      if (!allowed) {
        throw new CommandError('Signing cancelled.');
      }
      const signature = await call(bridge.sign(file, fingerprint, version));
      return { text: visibleSignatureText(signature), data: { signature } };
    }),
    command('files', 'verify', 'Check a detached OpenPGP signature and the signer’s trust', [
      FILE,
      { name: 'signature', type: 'path', positional: true, help: 'Path to the detached signature' },
    ], async (args, ctx) => {
      const bridge = need(getSignatureBridge(), 'File signatures');
      const file = resolvePath(args.string('file'), ctx.cwd);
      const signature = resolvePath(args.string('signature'), ctx.cwd);
      const result = await call(bridge.verify(file, signature));
      const text = signatureMessage(result);
      if (result.status !== 'trusted') {
        throw new CommandError(text);
      }
      return { text, data: result };
    }),
  ],
};
