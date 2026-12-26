import type { TrezorAccount, TrezorBridge, TrezorDevice, TrezorSettings, TrezorState, TrezorWallet } from '@/lib/trezor';
import { getTrezorBridge } from '@/lib/trezor';
import { formatBtc, formatSats, parseBtc } from '@/shared/bitcoinAmounts';
import type { TxCoin, TxDetails } from '@/shared/bitcoinTx';
import { CommandError, type Area, type CommandContext, type Param } from './types';
import { cleanError, command, need } from './util';
import { describeSchemeLinks, setSchemeDefault } from './links';

/**
 * `din wallet`: the signed-in account's onchain bitcoin, as the Wallet app
 * shows it (its pubkey's Taproot address, src/shared/bitcoin.ts), and the
 * Trezor hardware wallets Wallet keeps (src/shared/trezorWallet.ts), as
 * watch-only accounts. Sending from the Nostr account opens Wallet's Send
 * filled in: what spends money is signed only after Din's prompt shows the
 * user where it goes, so the command hands it to the window that asks.
 * Sending from a Trezor account goes to the Trezor, whose own screen shows
 * where it goes, and which signs only once the user confirms on it; what it
 * asks of the computer on the way (a PIN, a passphrase) Wallet asks, opened
 * for it.
 */

/** Loaded on first use, not with the desktop. */
const bitcoin = () => import('@/shared/bitcoin');
const esplora = () => import('@/shared/esplora');
const trezorWallet = () => import('@/shared/trezorWallet');
const blockbook = () => import('@/shared/blockbook');

async function address(ctx: CommandContext): Promise<string> {
  if (!ctx.pubkey) throw new CommandError('Nobody is signed in to Din');
  return (await bitcoin()).bitcoinAddress(ctx.pubkey);
}

const trezor = () => need(getTrezorBridge(), 'Trezor');

/** Electron's wrapping off a Trezor failure, in the words Wallet uses. */
async function failure(error: unknown): Promise<CommandError> {
  if (error instanceof CommandError) return error;
  return new CommandError((await trezorWallet()).trezorFailure(new Error(cleanError(error))));
}

async function attempt<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    throw await failure(e);
  }
}

/** The accounts of every wallet kept, numbered as `din wallet accounts` lists them. */
function allAccounts(state: TrezorState): { n: number; wallet: TrezorWallet; account: TrezorAccount }[] {
  let n = 0;
  return state.wallets.flatMap((wallet) => wallet.accounts.map((account) => ({ n: ++n, wallet, account })));
}

/** A Trezor account by its number in `din wallet accounts`, its name, or its path (with its wallet's name before a slash if two wallets have it). */
async function findAccount(state: TrezorState, ref: string): Promise<{ wallet: TrezorWallet; account: TrezorAccount }> {
  const { accountName } = await trezorWallet();
  const list = allAccounts(state);
  if (!list.length) throw new CommandError('Wallet keeps no Trezor accounts yet: plug one in and run din wallet trezor-open');
  const text = ref.trim();
  if (/^\d+$/.test(text)) {
    const hit = list.find((a) => a.n === Number(text));
    if (!hit) throw new CommandError(`There’s no account ${text}: din wallet accounts lists them`, 'usage');
    return hit;
  }
  const norm = (s: string) => s.trim().toLowerCase().replace(/h/g, "'");
  const slash = text.indexOf('/');
  const [walletName, rest] = slash > 0 && !/^m$/i.test(text.slice(0, slash)) ? [text.slice(0, slash), text.slice(slash + 1)] : [null, text];
  const hits = list.filter(
    (a) =>
      (!walletName || a.wallet.name.toLowerCase() === walletName.toLowerCase()) &&
      (accountName(a.account).toLowerCase() === rest.toLowerCase() || norm(a.account.path) === norm(rest)),
  );
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new CommandError(`More than one wallet has “${ref}”: give its number from din wallet accounts`, 'usage');
  throw new CommandError(`No Trezor account is called “${ref}”: din wallet accounts lists them`, 'usage');
}

/** The Trezor plugged in by its id or name, or the only one. */
function findDevice(state: TrezorState, ref: string | undefined): TrezorDevice {
  if (!state.devices.length) throw new CommandError('No Trezor is plugged in');
  if (!ref) {
    if (state.devices.length > 1) throw new CommandError(`${state.devices.length} Trezors are plugged in: say which with --device`, 'usage');
    return state.devices[0];
  }
  const hit = state.devices.find((d) => d.id === ref || d.label?.toLowerCase() === ref.toLowerCase() || d.name.toLowerCase() === ref.toLowerCase());
  if (!hit) throw new CommandError(`No Trezor plugged in is called “${ref}”: din wallet trezors lists them`, 'usage');
  return hit;
}

/** The device a wallet is on, which has to be plugged in. */
async function deviceOf(state: TrezorState, wallet: TrezorWallet): Promise<TrezorDevice> {
  const device = (await trezorWallet()).deviceFor(state, wallet);
  if (!device) throw new CommandError(`Plug in the Trezor that holds ${wallet.name}`);
  return device;
}

/**
 * Run a call that may wait on a Trezor: say on the command line when it
 * waits on the device's own screen, and open Wallet when it asks the
 * computer for something (a PIN or a backup's words on its grid, a passphrase, the
 * code a Trezor Safe 7 shows to pair), which
 * Wallet's window asks the user. The command never answers for them.
 */
async function onDevice<T>(ctx: CommandContext, bridge: TrezorBridge, deviceId: string, work: () => Promise<T>): Promise<T> {
  let opened = false;
  let last = '';
  const look = (state: TrezorState) => {
    const prompt = state.devices.find((d) => d.id === deviceId)?.prompt;
    if (!prompt) return;
    const text =
      prompt.kind === 'button'
        ? 'Confirm on the Trezor’s screen'
        : prompt.kind === 'pin'
          ? 'Enter the PIN in Wallet'
          : prompt.kind === 'passphrase'
            ? 'Enter the passphrase in Wallet'
            : prompt.kind === 'pairing'
              ? 'Type the code the Trezor shows into Wallet'
              : 'Pick the words in Wallet, by the grid on the Trezor';
    if (text !== last) ctx.progress?.({ text });
    last = text;
    if (prompt.kind !== 'button' && !opened) {
      ctx.actions.open('wallet', {});
      opened = true;
    }
  };
  const off = bridge.onChanged(look);
  try {
    return await attempt(work);
  } finally {
    off();
  }
}

const accountParam: Param = { name: 'account', type: 'string', optional: true, help: 'A Trezor account: its number or name from din wallet accounts. Without it, the Nostr account' };
const deviceParam: Param = { name: 'device', type: 'string', optional: true, help: 'Which Trezor, by its name, when more than one is plugged in' };

/** How much someone asked for: BTC (0.001), sats (25000sats), or everything (all). */
function parseAmountArg(text: string, allowAll: boolean): number | 'max' {
  if (allowAll && /^\s*(all|max|everything)\s*$/i.test(text)) return 'max';
  const sats = /^\s*[\d,_]+\s*sats?\s*$/i.test(text) ? Number(text.replace(/[^\d]/g, '')) : parseBtc(text);
  if (!sats) throw new CommandError(`“${text}” isn’t an amount`, 'usage');
  return sats;
}

export const walletArea: Area = {
  name: 'wallet',
  summary:
    'Wallet: the signed-in account’s onchain bitcoin, at its Nostr key’s address, and Trezor hardware wallets’ accounts: addresses, balances and activity, sending (the Nostr account’s in Wallet’s window, which asks first; a Trezor’s on the Trezor, which shows it and signs once confirmed on it), and the Trezor’s settings',
  commands: [
    command('wallet', 'address', 'An address to be paid at: the Nostr account’s (its key’s Taproot address), or a Trezor account’s next unused one', [accountParam], async (args, ctx) => {
      const ref = args.optString('account');
      if (!ref) {
        const addr = await address(ctx);
        return { data: { address: addr }, text: addr };
      }
      const state = await trezor().state();
      const { wallet, account } = await findAccount(state, ref);
      const tw = await trezorWallet();
      const info = await attempt(async () => (await blockbook()).getAccount(state.server, tw.accountDescriptor(account, wallet.fingerprint), { pageSize: 1 }));
      const next = tw.nextAddress(account, info, 0);
      return {
        data: { address: next.address, path: next.path, wallet: wallet.name, account: tw.accountName(account) },
        text: `${next.address}\nNot yet checked on the Trezor: din wallet verify-address --account ${ref} shows it on its screen.`,
      };
    }),
    command('wallet', 'balance', 'The bitcoin in the Nostr account, or a Trezor account: confirmed, and what’s waiting to confirm', [accountParam], async (args, ctx) => {
      const ref = args.optString('account');
      if (!ref) {
        const addr = await address(ctx);
        const b = await (await esplora()).fetchBalance(addr);
        const total = b.confirmed + b.pending;
        const lines = [`${formatBtc(total)} BTC (${formatSats(total)})`];
        if (b.pending) lines.push(`${formatBtc(b.pending)} BTC of it waiting to confirm`);
        return { data: { address: addr, ...b, total }, text: lines.join('\n') };
      }
      const state = await trezor().state();
      const { wallet, account } = await findAccount(state, ref);
      const tw = await trezorWallet();
      const info = await attempt(async () => (await blockbook()).getAccount(state.server, tw.accountDescriptor(account, wallet.fingerprint), { pageSize: 1 }));
      const total = info.balance + info.pending;
      const lines = [`${formatBtc(total)} BTC (${formatSats(total)})`];
      if (info.pending) lines.push(`${formatBtc(info.pending)} BTC of it waiting to confirm`);
      return { data: { wallet: wallet.name, account: tw.accountName(account), confirmed: info.balance, pending: info.pending, total, transactions: info.txCount }, text: lines.join('\n') };
    }),
    command(
      'wallet',
      'activity',
      'The Nostr account’s Bitcoin transactions, or a Trezor account’s, newest first',
      [accountParam, { name: 'limit', type: 'integer', optional: true, min: 1, max: 1000, help: 'How many, for a Trezor account (50)' }],
      async (args, ctx) => {
        const { explorerUrl, fetchActivity } = await esplora();
        const ref = args.optString('account');
        let list: { txid: string; net: number; confirmed: boolean; time?: number; label?: string }[];
        if (!ref) list = await fetchActivity(await address(ctx));
        else {
          const state = await trezor().state();
          const { wallet, account } = await findAccount(state, ref);
          const tw = await trezorWallet();
          const info = await attempt(async () =>
            (await blockbook()).getAccount(state.server, tw.accountDescriptor(account, wallet.fingerprint), { pageSize: args.optNumber('limit') ?? 50 }),
          );
          list = info.transactions.map((t) => ({ ...t, ...(wallet.labels[t.txid] ? { label: wallet.labels[t.txid] } : {}) }));
        }
        return {
          data: list.map((a) => ({ ...a, url: explorerUrl('tx', a.txid) })),
          text: list.length
            ? list
                .map((a) =>
                  [a.confirmed && a.time ? new Date(a.time * 1000).toISOString() : 'pending', `${a.net > 0 ? '+' : ''}${formatBtc(a.net)} BTC`, a.txid, a.label ?? ''].join('\t').trimEnd(),
                )
                .join('\n')
            : 'No transactions yet',
        };
      },
    ),
    command(
      'wallet',
      'transaction',
      'A transaction in full: what it did to the Nostr account, or a Trezor account, its confirmations, fee, and every address in it; with --show, open its page in Wallet',
      [
        { name: 'txid', type: 'string', positional: true, help: 'Its ID, from din wallet activity' },
        accountParam,
        { name: 'show', type: 'boolean', optional: true, help: 'Open it in Wallet' },
      ],
      async (args, ctx) => {
        const { feeRateLabel, isTxid, txEffect } = await import('@/shared/bitcoinTx');
        const txid = args.string('txid').trim().toLowerCase();
        if (!isTxid(txid)) throw new CommandError(`“${args.string('txid')}” isn’t a transaction’s ID: din wallet activity lists them`, 'usage');
        const ref = args.optString('account');
        const { explorerUrl, fetchTransaction } = await esplora();
        let tx: TxDetails;
        let own: Set<string>;
        let label: string | undefined;
        let page: Record<string, string>;
        if (!ref) {
          own = new Set([await address(ctx)]);
          tx = await attempt(() => fetchTransaction(txid));
          page = { section: 'activity', tx: txid };
        } else {
          const state = await trezor().state();
          const { wallet, account } = await findAccount(state, ref);
          const tw = await trezorWallet();
          const bb = await blockbook();
          const [info, found] = await attempt(() =>
            Promise.all([bb.getAccount(state.server, tw.accountDescriptor(account, wallet.fingerprint), { pageSize: 1 }), bb.getTransaction(state.server, txid)]),
          );
          own = new Set(info.addresses.map((a) => a.address));
          tx = found;
          label = wallet.labels[txid];
          page = { wallet: wallet.key, account: account.path, tx: txid };
        }
        if (args.optBool('show')) ctx.actions.open('wallet', page);
        const { net, touches } = txEffect(tx, own);
        const mark = (coins: TxCoin[]) => coins.map((c) => ({ ...c, own: c.address !== undefined && own.has(c.address) }));
        const inputs = mark(tx.inputs);
        const outputs = mark(tx.outputs);
        const rate = feeRateLabel(tx);
        const url = explorerUrl('tx', txid);
        const list = (coins: typeof inputs) => coins.map((c) => `  ${c.mined ? 'newly mined' : `${formatBtc(c.value)} BTC\t${c.address ?? 'no address'}`}${c.own ? '\tthis account' : ''}`);
        return {
          data: { ...tx, inputs, outputs, net, ...(label ? { label } : {}), url },
          text: [
            touches ? `${net < 0 ? 'Sent' : 'Received'} ${formatBtc(Math.abs(net))} BTC (${formatSats(Math.abs(net))})${label ? `: ${label}` : ''}` : 'It didn’t pay this account or spend from it',
            tx.confirmed
              ? `Confirmed${tx.time ? ` ${new Date(tx.time * 1000).toISOString()}` : ''}${tx.height ? ` in block ${tx.height}` : ''}${tx.confirmations ? `, ${tx.confirmations} confirmation${tx.confirmations === 1 ? '' : 's'}` : ''}`
              : 'Waiting to confirm',
            `Fee: ${formatSats(tx.fee)}${rate ? ` (${rate})` : ''}`,
            'Spent:',
            ...list(inputs),
            'Paid to:',
            ...list(outputs),
            url,
          ].join('\n'),
        };
      },
    ),
    command(
      'wallet',
      'send',
      'Pay someone. From the Nostr account, opens Wallet’s Send filled in, where Din shows where the money goes and asks before signing; from a Trezor account (--account), the Trezor shows it and signs once the user confirms on it, and it’s sent',
      [
        { name: 'to', type: 'string', positional: true, help: 'A Bitcoin address, bitcoin: link or npub' },
        { name: 'amount', type: 'string', positional: true, optional: true, help: 'How much, in BTC (0.001), or sats with “sats” after it (25000sats); from a Trezor account, “all” for everything' },
        accountParam,
        { name: 'speed', type: 'string', optional: true, choices: ['fast', 'normal', 'slow'], help: 'From a Trezor account: how soon it should confirm, which sets the fee (normal)' },
        { name: 'compose', type: 'boolean', optional: true, help: 'From a Trezor account: open Wallet’s Send filled in instead, to look it over and send it there' },
      ],
      async (args, ctx) => {
        const to = args.string('to');
        const recipient = (await bitcoin()).parseRecipient(to);
        if (!recipient) throw new CommandError(`“${to}” isn’t a Bitcoin address, bitcoin: link or npub`, 'usage');
        const ref = args.optString('account');
        const text = args.optString('amount');
        if (!ref) {
          await address(ctx);
          const amount = text ? parseAmountArg(text, false) : undefined;
          ctx.actions.open('wallet', { section: 'send', to, ...(amount ? { amount } : {}) });
          return { text: 'Wallet is open with it filled in; send it from there.' };
        }
        const bridge = trezor();
        const state = await bridge.state();
        const { wallet, account } = await findAccount(state, ref);
        if (args.optBool('compose')) {
          const amount = text ? parseAmountArg(text, true) : undefined;
          ctx.actions.open('wallet', { wallet: wallet.key, account: account.path, view: 'send', to, ...(amount ? { amount } : {}) });
          return { text: `Wallet is open at ${wallet.name}’s Send with it filled in; send it from there.` };
        }
        const amount = text ? parseAmountArg(text, true) : recipient.amount;
        if (!amount) throw new CommandError('How much? Give an amount, or “all”', 'usage');
        const device = await deviceOf(state, wallet);
        const tw = await trezorWallet();
        const fees = await attempt(async () => (await blockbook()).getFeeRates(state.server));
        const speed = (args.optString('speed') ?? 'normal') as 'fast' | 'normal' | 'slow';
        ctx.progress?.({ text: 'Preparing…' });
        const { txid, plan } = await onDevice(ctx, bridge, device.id, () =>
          tw
            .sendFromTrezor({
              bridge,
              server: state.server,
              device,
              wallet,
              account,
              to: recipient.address,
              amount,
              feeRate: fees[speed],
              onStage: (stage) => ctx.progress?.({ text: stage === 'confirm' ? 'Confirm on the Trezor’s screen' : stage === 'sending' ? 'Sending…' : 'Preparing…' }),
            })
            .catch((e: unknown) => {
              if (!(e instanceof tw.PaymentUnsent)) throw e;
              throw new CommandError(
                `The Trezor signed it, but the network didn’t say it took it: ${e.message}\nIt may have been sent (${e.payment.txid}), so don’t pay again. Send the same payment again, which can’t pay twice:\ndin wallet send-signed ${e.payment.tx}`,
              );
            }),
        );
        const { explorerUrl } = await esplora();
        return {
          data: { txid, amount: plan.amount, fee: plan.fee, to: recipient.address, url: explorerUrl('tx', txid) },
          text: `Sent ${formatBtc(plan.amount)} BTC to ${recipient.address}, with a fee of ${formatSats(plan.fee)}.\n${explorerUrl('tx', txid)}`,
        };
      },
    ),
    command(
      'wallet',
      'send-signed',
      'Give the network a Trezor account’s payment that was signed but may not have been sent, as din wallet send says to when that happens; it’s the same payment, so it can’t pay twice',
      [{ name: 'transaction', type: 'string', positional: true, help: 'The signed transaction, hex' }],
      async (args) => {
        const tx = args.string('transaction').trim().toLowerCase();
        if (!/^([0-9a-f]{2})+$/.test(tx)) throw new CommandError('That isn’t a signed transaction', 'usage');
        const { server } = await trezor().state();
        const txid = await attempt(async () => (await trezorWallet()).sendSigned(server, tx));
        const url = (await esplora()).explorerUrl('tx', txid);
        return { data: { txid, url }, text: `The network has it.\n${url}` };
      },
    ),
    // Settings → Nostr & Storage's Other links, for bitcoin: (din links).
    command('wallet', 'links', 'Where bitcoin: links open: the apps that open them, and the one chosen to open them without asking', [], (_args, ctx) =>
      describeSchemeLinks(need(ctx.schemeLinks, 'bitcoin: links'), 'bitcoin'),
    ),
    command('wallet', 'link-default', 'Open bitcoin: links in an app without asking, as Always does; without an app, ask again', [
      { name: 'app', type: 'string', positional: true, optional: true, help: 'Its id or name, from din wallet links' },
    ], (args, ctx) => setSchemeDefault(ctx, 'bitcoin', args.optString('app'))),
    command('wallet', 'receive', 'Open Wallet showing an address to be paid at and its QR code: the Nostr account’s, or a Trezor account’s', [accountParam], async (args, ctx) => {
      const ref = args.optString('account');
      if (!ref) {
        const addr = await address(ctx);
        ctx.actions.open('wallet', { section: 'receive' });
        return { data: { address: addr }, text: addr };
      }
      const { wallet, account } = await findAccount(await trezor().state(), ref);
      ctx.actions.open('wallet', { wallet: wallet.key, account: account.path, view: 'receive' });
      return { text: `Wallet is open at ${wallet.name}’s Receive, where it can be checked on the Trezor.` };
    }),

    // Trezors
    command('wallet', 'trezors', 'The Trezors plugged in, and the wallets kept from them', [], async () => {
      const state = await trezor().state();
      const devices = state.devices.map((d) => ({
        id: d.id,
        name: d.label ?? d.name,
        model: d.name,
        connection: d.connection,
        connected: d.connected,
        protocol: d.protocol,
        pairing: d.pairing,
        firmware: d.firmware,
        setUp: d.initialized,
        pin: d.pinProtection,
        hiddenWallets: d.passphraseProtection,
        backedUp: d.initialized ? !d.needsBackup : null,
        busy: d.busy,
        prompt: d.prompt,
      }));
      const wallets = state.wallets.map((w) => ({ name: w.name, model: w.model, hidden: w.hidden, accounts: w.accounts.length, remembered: !w.temporary, pluggedIn: state.devices.some((d) => d.deviceId === w.deviceId) }));
      const lines = [
        ...(devices.length
          ? devices.map((d) => `${d.name}\t${d.model}${d.firmware ? ` ${d.firmware}` : ''}\t${d.connection === 'bluetooth' ? (d.connected ? 'Bluetooth' : 'Bluetooth, not connected') : d.connection === 'usb' ? 'USB' : 'emulator'}${d.pairing === 'unpaired' ? ', not paired' : ''}\t${!d.firmware && !d.setUp ? 'not read yet' : !d.setUp ? 'not set up' : [d.pin ? 'PIN' : 'no PIN', d.hiddenWallets ? 'hidden wallets on' : null, d.backedUp === false ? 'NOT BACKED UP' : null].filter(Boolean).join(', ')}`)
          : ['No Trezor is plugged in']),
        ...(wallets.length ? ['', 'Wallets:', ...wallets.map((w) => `${w.name}\t${w.accounts} account${w.accounts === 1 ? '' : 's'}${w.hidden ? ', hidden' : ''}${w.pluggedIn ? '' : ', not plugged in'}`)] : []),
      ];
      return { data: { devices, wallets, server: state.server }, text: lines.join('\n') };
    }),
    command('wallet', 'accounts', 'The Trezor accounts Wallet keeps, numbered for --account', [], async () => {
      const state = await trezor().state();
      const tw = await trezorWallet();
      const list = allAccounts(state).map(({ n, wallet, account }) => ({ n, wallet: wallet.name, account: tw.accountName(account), type: account.type, path: account.path, xpub: account.xpub }));
      return {
        data: list,
        text: list.length ? list.map((a) => `${a.n}\t${a.wallet}\t${a.account}\t${a.path}`).join('\n') : 'No Trezor accounts yet: plug one in and run din wallet trezor-open',
      };
    }),
    command(
      'wallet',
      'trezor-open',
      'Open the wallet on a Trezor plugged in, finding its accounts, or look again for new ones; with --hidden, a hidden wallet, whose passphrase Wallet asks for',
      [
        deviceParam,
        { name: 'hidden', type: 'boolean', optional: true, help: 'A hidden wallet (a passphrase’s), kept in Wallet while its Trezor is connected' },
        { name: 'remember', type: 'boolean', optional: true, help: 'Keep the hidden wallet in Wallet when its Trezor is unplugged too' },
      ],
      async (args, ctx) => {
        const bridge = trezor();
        const state = await bridge.state();
        const device = findDevice(state, args.optString('device'));
        if (!device.initialized) throw new CommandError(`${device.label ?? device.name} has no wallet yet: din wallet trezor-setup makes one`);
        const tw = await trezorWallet();
        const wallet = await onDevice(ctx, bridge, device.id, () =>
          tw.openWallet(bridge, state.server, device, {
            hidden: !!args.optBool('hidden'),
            remember: !!args.optBool('remember'),
            existing: state.wallets,
            onProgress: (p) => ctx.progress?.({ text: p.stage === 'keys' ? 'Reading the wallet’s keys…' : `Looking for accounts… ${p.found} found` }),
          }),
        );
        return {
          data: { name: wallet.name, accounts: wallet.accounts.map((a) => ({ name: tw.accountName(a), path: a.path })) },
          text: `${wallet.name}: ${wallet.accounts.map((a) => tw.accountName(a)).join(', ')}`,
        };
      },
    ),
    command(
      'wallet',
      'add-account',
      'Add the next account of a kind to a Trezor wallet',
      [
        { name: 'wallet', type: 'string', positional: true, help: 'The wallet’s name, from din wallet trezors' },
        { name: 'type', type: 'string', positional: true, optional: true, choices: ['segwit', 'taproot', 'nested', 'legacy'], help: 'Its kind of address (segwit)' },
      ],
      async (args, ctx) => {
        const bridge = trezor();
        const state = await bridge.state();
        const name = args.string('wallet').toLowerCase();
        const wallet = state.wallets.find((w) => w.name.toLowerCase() === name);
        if (!wallet) throw new CommandError(`No wallet is called “${args.string('wallet')}”`, 'usage');
        const device = await deviceOf(state, wallet);
        const tw = await trezorWallet();
        const account = await onDevice(ctx, bridge, device.id, () => tw.addAccount(bridge, device, wallet, (args.optString('type') ?? 'segwit') as TrezorAccount['type']));
        return { data: { name: tw.accountName(account), path: account.path }, text: `Added ${tw.accountName(account)} (${account.path})` };
      },
    ),
    command(
      'wallet',
      'trezor-remember',
      'Keep a hidden wallet in Wallet when its Trezor is unplugged, or with --no-remember, only while it’s connected, with nothing on this computer’s disk saying it exists',
      [
        { name: 'wallet', type: 'string', positional: true, help: 'The wallet’s name, from din wallet trezors' },
        { name: 'remember', type: 'boolean', optional: true, help: 'Whether to (--no-remember to stop)' },
      ],
      async (args) => {
        const bridge = trezor();
        const state = await bridge.state();
        const name = args.string('wallet');
        const wallet = state.wallets.find((w) => w.name.toLowerCase() === name.toLowerCase());
        if (!wallet) throw new CommandError(`No Trezor wallet is called “${name}”`, 'usage');
        if (!wallet.hidden) throw new CommandError(`${wallet.name} isn’t a hidden wallet: it’s always remembered`, 'usage');
        const remember = args.optBool('remember') ?? true;
        if (!remember) await deviceOf(state, wallet);
        await attempt(() => bridge.saveWallet({ ...wallet, temporary: !remember }));
        return { text: remember ? `${wallet.name} stays in Wallet` : `${wallet.name} leaves Wallet when its Trezor is unplugged` };
      },
    ),
    command('wallet', 'trezor-forget', 'Forget a Trezor wallet’s accounts and labels; the bitcoin stays on the Trezor', [
      { name: 'wallet', type: 'string', positional: true, help: 'The wallet’s name, from din wallet trezors' },
    ], async (args, ctx) => {
      const bridge = trezor();
      const state = await bridge.state();
      const name = args.string('wallet').toLowerCase();
      const wallet = state.wallets.find((w) => w.name.toLowerCase() === name);
      if (!wallet) throw new CommandError(`No wallet is called “${args.string('wallet')}”`, 'usage');
      const ok = await ctx.confirm({
        title: `Forget “${wallet.name}”?`,
        description: 'A command asked Wallet to forget this Trezor wallet’s accounts and your labels. The bitcoin stays on the Trezor, and opening the wallet again brings the accounts back, but not the labels.',
        action: 'Forget',
        destructive: true,
      });
      if (!ok) throw new CommandError('Not forgotten');
      await attempt(() => bridge.removeWallet(wallet.key));
      return { text: `Forgot ${wallet.name}` };
    }),
    command(
      'wallet',
      'label',
      'Label a Trezor account’s transaction or address, as Wallet shows it; an empty label takes it off',
      [
        { name: 'target', type: 'string', positional: true, help: 'A txid or an address' },
        { name: 'label', type: 'string', positional: true, optional: true, help: 'The label' },
        { name: 'account', type: 'string', help: 'The Trezor account, by its number or name from din wallet accounts' },
      ],
      async (args) => {
        const bridge = trezor();
        const { wallet } = await findAccount(await bridge.state(), args.string('account'));
        const label = args.optString('label')?.trim() || null;
        await attempt(() => bridge.setLabel(wallet.key, args.string('target'), label));
        return { text: label ? `Labeled “${label}”` : 'Label taken off' };
      },
    ),
    command(
      'wallet',
      'verify-address',
      'Show a Trezor account’s address on the Trezor’s own screen, to check it against the one given out; resolves once the user confirms it there',
      [accountParam, { name: 'index', type: 'integer', optional: true, min: 0, help: 'Which receiving address (the next unused one)' }],
      async (args, ctx) => {
        const ref = args.optString('account');
        if (!ref) throw new CommandError('Which Trezor account? --account, from din wallet accounts', 'usage');
        const bridge = trezor();
        const state = await bridge.state();
        const { wallet, account } = await findAccount(state, ref);
        const device = await deviceOf(state, wallet);
        const tw = await trezorWallet();
        let index = args.optNumber('index');
        if (index === undefined) index = tw.nextAddress(account, await attempt(async () => (await blockbook()).getAccount(state.server, tw.accountDescriptor(account, wallet.fingerprint), { pageSize: 1 })), 0).index;
        const path = `${account.path}/0/${index}`;
        const expected = tw.deriveAddress(account, 0, index);
        await onDevice(ctx, bridge, device.id, () => tw.verifyAddress(bridge, device, wallet, account, path, expected));
        return { data: { address: expected, path, confirmed: true }, text: `${expected}\nThe Trezor showed the same address, and it was confirmed there.` };
      },
    ),
    command(
      'wallet',
      'sign-message',
      'Sign a message with a Trezor account’s address (BIP-137), to show the address is the user’s; the Trezor shows the message and signs once confirmed on it. --compose opens Wallet’s Sign Message window filled in instead',
      [
        { name: 'message', type: 'string', positional: true, help: 'The message' },
        { name: 'account', type: 'string', help: 'The Trezor account, by its number or name from din wallet accounts' },
        { name: 'index', type: 'integer', optional: true, min: 0, help: 'Which receiving address (0)' },
        { name: 'compose', type: 'boolean', optional: true, help: 'Open Wallet’s Sign Message window instead' },
      ],
      async (args, ctx) => {
        const bridge = trezor();
        const state = await bridge.state();
        const { wallet, account } = await findAccount(state, args.string('account'));
        if (!(await trezorWallet()).canSignMessages(account)) throw new CommandError('A Trezor doesn’t sign messages with a Taproot address: use an account of another kind', 'usage');
        if (args.optBool('compose')) {
          ctx.actions.open('wallet', { window: 'sign', wallet: wallet.key, account: account.path, message: args.string('message') });
          return { text: 'Wallet’s Sign Message window is open with it filled in; sign it there.' };
        }
        const device = await deviceOf(state, wallet);
        const tw = await trezorWallet();
        const index = args.optNumber('index') ?? 0;
        const expected = tw.deriveAddress(account, 0, index);
        const message = args.string('message');
        const result = await onDevice(ctx, bridge, device.id, async () => {
          const handle = await tw.sessionFor(bridge, device, wallet);
          return bridge.signMessage(device.id, handle, { path: `${account.path}/0/${index}`, scriptType: tw.accountKind(account.type).input, message });
        });
        if (result.address !== expected) throw new CommandError('The Trezor signed with a different address than this account’s');
        return { data: result, text: `${result.signature}\nBy ${result.address}` };
      },
    ),
    command(
      'wallet',
      'trezor-set',
      'Change a Trezor’s settings, as its Settings window in Wallet does; the Trezor asks to confirm each on its screen',
      [
        deviceParam,
        { name: 'label', type: 'string', optional: true, help: 'Its name, shown on it when it starts' },
        { name: 'hidden-wallets', type: 'boolean', optional: true, help: 'Let a passphrase open a hidden wallet (--no-hidden-wallets turns it off)' },
        { name: 'passphrase-on-device', type: 'boolean', optional: true, help: 'Always type the passphrase on the Trezor, never on the computer' },
        { name: 'auto-lock', type: 'integer', optional: true, min: 1, max: 1440, help: 'Minutes left alone before it locks' },
        { name: 'safety-checks', type: 'string', optional: true, choices: ['strict', 'prompt'], help: 'strict refuses keys and transactions that look wrong; prompt asks instead, until it restarts' },
      ],
      async (args, ctx) => {
        const bridge = trezor();
        const device = findDevice(await bridge.state(), args.optString('device'));
        const settings: TrezorSettings = {};
        if (args.has('label')) settings.label = args.string('label').trim();
        if (args.has('hidden-wallets')) settings.usePassphrase = args.bool('hidden-wallets');
        if (args.has('passphrase-on-device')) settings.passphraseAlwaysOnDevice = args.bool('passphrase-on-device');
        if (args.has('auto-lock')) settings.autoLockDelayMs = args.number('auto-lock') * 60_000;
        if (args.has('safety-checks')) settings.safetyChecks = args.string('safety-checks') === 'strict' ? 'Strict' : 'PromptTemporarily';
        if (!Object.keys(settings).length) throw new CommandError('Nothing to change: give --label, --hidden-wallets, --passphrase-on-device, --auto-lock or --safety-checks', 'usage');
        await onDevice(ctx, bridge, device.id, () => bridge.applySettings(device.id, settings));
        return { text: 'Changed' };
      },
    ),
    command(
      'wallet',
      'trezor-pin',
      'Set, change or remove a Trezor’s PIN; the new one is chosen on the Trezor (or Wallet’s grid, for a Model One)',
      [{ name: 'action', type: 'string', positional: true, choices: ['set', 'remove'], help: 'set (or change) or remove' }, deviceParam],
      async (args, ctx) => {
        const bridge = trezor();
        const device = findDevice(await bridge.state(), args.optString('device'));
        const remove = args.string('action') === 'remove';
        await onDevice(ctx, bridge, device.id, () => bridge.changePin(device.id, remove));
        return { text: remove ? 'PIN removed' : 'PIN set' };
      },
    ),
    command('wallet', 'trezor-lock', 'Lock a Trezor until its PIN is entered again', [deviceParam], async (args) => {
      const bridge = trezor();
      const device = findDevice(await bridge.state(), args.optString('device'));
      await attempt(() => bridge.lock(device.id));
      return { text: 'Locked' };
    }),
    command(
      'wallet',
      'trezor-pair',
      'Connect to a Trezor, pairing with it first if it’s a Trezor Safe 7 Din isn’t paired with: it shows a code, which Wallet asks the user to type. One paired over Bluetooth in Settings → Bluetooth is connected',
      [deviceParam],
      async (args, ctx) => {
        const bridge = trezor();
        const device = findDevice(await bridge.state(), args.optString('device'));
        const state = await onDevice(ctx, bridge, device.id, () => bridge.pair(device.id));
        const after = state.devices.find((d) => d.id === device.id);
        const name = after?.label ?? after?.name ?? device.name;
        return {
          data: { id: device.id, protocol: after?.protocol ?? null, pairing: after?.pairing ?? null },
          text: after?.protocol === 'thp' ? `Paired with ${name}, and connected` : `Connected to ${name}, which doesn’t need pairing`,
        };
      },
    ),
    command('wallet', 'trezor-unpair', 'Forget Din’s pairing with a Trezor Safe 7: it pairs again, with a new code, the next time it connects', [deviceParam], async (args) => {
      const bridge = trezor();
      const device = findDevice(await bridge.state(), args.optString('device'));
      await attempt(() => bridge.unpair(device.id));
      return { text: `Forgot the pairing with ${device.label ?? device.name}` };
    }),
    command('wallet', 'trezor-backup', 'Back up a Trezor’s wallet: it shows the words on its own screen to write down', [deviceParam], async (args, ctx) => {
      const bridge = trezor();
      const device = findDevice(await bridge.state(), args.optString('device'));
      await onDevice(ctx, bridge, device.id, () => bridge.backup(device.id));
      return { text: 'Backed up' };
    }),
    command(
      'wallet',
      'trezor-setup',
      'Make a new wallet on a Trezor that has none (back it up next, with din wallet trezor-backup)',
      [deviceParam, { name: 'backup', type: 'string', optional: true, choices: ['20-words', '12-words'], help: 'Its kind of backup (20 words, which can be split into shares later; a Model One’s is 12 words)' }],
      async (args, ctx) => {
        const bridge = trezor();
        const device = findDevice(await bridge.state(), args.optString('device'));
        if (device.initialized) throw new CommandError(`${device.label ?? device.name} already has a wallet`);
        const backupType = device.model === 'T1B1' || args.optString('backup') === '12-words' ? 'Bip39' : 'Slip39_Single_Extendable';
        await onDevice(ctx, bridge, device.id, () => bridge.setup(device.id, { backupType, strength: 128 }));
        return { text: 'Made a new wallet. Back it up now: din wallet trezor-backup' };
      },
    ),
    command(
      'wallet',
      'trezor-recover',
      'Bring back a wallet from its backup onto a Trezor that has none, entered on the Trezor (a Model One’s words are picked in Wallet, by the grid it shows); with --check, check a backup against the wallet on it',
      [
        deviceParam,
        { name: 'words', type: 'string', optional: true, choices: ['12', '18', '24'], help: 'A Model One’s backup’s length (24)' },
        { name: 'check', type: 'boolean', optional: true, help: 'Only check the backup; nothing changes' },
      ],
      async (args, ctx) => {
        const bridge = trezor();
        const device = findDevice(await bridge.state(), args.optString('device'));
        const check = !!args.optBool('check');
        if (!check && device.initialized) throw new CommandError(`${device.label ?? device.name} already has a wallet`);
        const wordCount = Number(args.optString('words') ?? 24) as 12 | 18 | 24;
        await onDevice(ctx, bridge, device.id, () => bridge.recover(device.id, { check, ...(device.model === 'T1B1' || check ? { wordCount } : {}) }));
        return { text: check ? 'The backup is right' : 'Recovered. Open it with din wallet trezor-open' };
      },
    ),
    command('wallet', 'trezor-wipe', 'Erase a Trezor: its wallet comes off it, and only its backup brings the bitcoin back', [deviceParam], async (args, ctx) => {
      const bridge = trezor();
      const device = findDevice(await bridge.state(), args.optString('device'));
      const ok = await ctx.confirm({
        title: `Erase ${device.label ?? device.name}?`,
        description: 'A command asked to erase this Trezor. Its wallet comes off it, and without its backup the bitcoin in it is gone for good. The Trezor asks to confirm on its screen too.',
        action: 'Erase',
        destructive: true,
      });
      if (!ok) throw new CommandError('Not erased');
      await onDevice(ctx, bridge, device.id, () => bridge.wipe(device.id));
      return { text: 'Erased' };
    }),
    command(
      'wallet',
      'server',
      'The Blockbook server Trezor accounts are read from and sent through; with a URL, use that one (wss://…/websocket), or “default” for Trezor’s own',
      [{ name: 'url', type: 'string', positional: true, optional: true, help: 'wss://…/websocket, or default' }],
      async (args) => {
        const bridge = trezor();
        const url = args.optString('url');
        if (url) await attempt(() => bridge.setServer(/^default$/i.test(url) ? null : url));
        const state = await bridge.state();
        return { data: { server: state.server }, text: state.server ?? 'Trezor’s own (btc1–btc5.trezor.io)' };
      },
    ),
  ],
};
