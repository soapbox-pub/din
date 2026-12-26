/**
 * Trezor hardware wallets (din.system.trezor, for the Wallet app in
 * src/apps/wallet/, and window.dinos.trezor for `din wallet`), run in main
 * by electron/trezor.mts: the Trezors plugged in, what each asks of the
 * host mid-call (a PIN, a passphrase, a place on a grid, or to look at it), deriving
 * keys and addresses, signing transactions and messages, the device's
 * settings, setting one up, and the wallets opened on them, kept watch-only
 * (their accounts' xpubs, names and labels; never a key).
 *
 * A device's own screen and buttons are where the user confirms what it
 * signs or changes: a call waits on them (the device's `prompt` says so),
 * and nothing here gets around them.
 */

/** How an account's coins are locked: which script its addresses are, and its BIP-44 purpose. */
export type AccountType = 'taproot' | 'segwit' | 'nested' | 'legacy';

export type InputScriptType = 'SPENDADDRESS' | 'SPENDP2SHWITNESS' | 'SPENDWITNESS' | 'SPENDTAPROOT';
export type OutputScriptType = 'PAYTOADDRESS' | 'PAYTOP2SHWITNESS' | 'PAYTOWITNESS' | 'PAYTOTAPROOT';

/** What the device is waiting on in the middle of a call. */
export type TrezorPrompt =
  /** Something to look at and confirm on the device (`code` is Trezor's ButtonRequest code). */
  | { kind: 'button'; code: string; /** A passphrase typed on it now is the standard wallet's, which is empty. */ standard?: boolean }
  /** A Model One's PIN, typed on the host by position on the grid its screen scrambles. `type` is which PIN (current, new, again). */
  | { kind: 'pin'; type: string }
  /** A hidden wallet's passphrase, typed here or (`onDevice`) on the device. */
  | { kind: 'passphrase'; onDevice: boolean }
  /**
   * A Model One's recovery: the next choice, picked by position on the grid
   * its screen scrambles, `pick` 1 to 4 of the backup's `word`th word. The
   * last pick's grid has two columns.
   */
  | { kind: 'matrix'; word: number; pick: number; columns: 2 | 3 }
  /** Pairing with a Trezor Safe 7 (THP): the six-digit code its screen shows, typed here. */
  | { kind: 'pairing' };

export type TrezorAnswer = { pin: string } | { passphrase: string } | { passphraseOnDevice: true } | /** 1 to 9 as on a number pad, or `back` to undo a pick. */ { position: string } | { code: string } | { cancel: true };

/** How a Trezor is connected. */
export type TrezorConnection = 'usb' | 'bluetooth' | 'emulator';

/** Over THP, whether Din is paired with it: `autoconnect` once the Trezor lets Din connect without asking on its screen. */
export type TrezorPairing = 'unpaired' | 'paired' | 'autoconnect';

export interface TrezorDevice {
  /** Din's id for it while it's plugged in. */
  id: string;
  emulator: boolean;
  connection: TrezorConnection;
  /** False for a Trezor paired over Bluetooth that isn't connected now (asking anything of it connects it). */
  connected: boolean;
  /** The protocol it speaks, once Din has talked to it: v1, or THP (the Trezor Safe 7's, encrypted and paired). */
  protocol: 'v1' | 'thp' | null;
  /** Over THP, while Din is connected to it, whether it's paired. */
  pairing: TrezorPairing | null;
  /** Trezor's internal model (T1B1, T2T1, T3B1, T3T1, T3W1). */
  model: string;
  /** What to call it: "Trezor Safe 5". */
  name: string;
  /** The name the user gave it. */
  label: string | null;
  /** The device's id, which changes when it's wiped: a wallet's key starts with it. */
  deviceId: string | null;
  firmware: string | null;
  bootloader: boolean;
  initialized: boolean;
  pinProtection: boolean;
  passphraseProtection: boolean;
  /** Whether a passphrase can be typed on the device itself. */
  passphraseOnDevice: boolean;
  passphraseAlwaysOnDevice: boolean;
  /** Whether its PIN has been entered (null before it's said). */
  unlocked: boolean | null;
  needsBackup: boolean;
  noBackup: boolean;
  backupType: string | null;
  autoLockDelayMs: number | null;
  safetyChecks: string | null;
  busy: boolean;
  prompt: TrezorPrompt | null;
  error: string | null;
  /** The wallets open on it this time it's plugged in: each session's handle, and its master fingerprint once a key's been derived in it. */
  sessions: { handle: WalletHandle; fingerprint: string | null }[];
}

/** An account of a wallet, kept watch-only. */
export interface TrezorAccount {
  type: AccountType;
  /** Its number, from 0 (the first). */
  index: number;
  /** m/86'/0'/0' */
  path: string;
  /** Its extended public key, in the standard xpub form whatever the type. */
  xpub: string;
  name?: string;
}

/** A wallet opened on a Trezor: the standard one, or a hidden one (a passphrase's). */
export interface TrezorWallet {
  /** `${deviceId}:${fingerprint}` */
  key: string;
  deviceId: string;
  /** The master key's fingerprint, hex, which tells one passphrase's wallet from another's. */
  fingerprint: string;
  hidden: boolean;
  name: string;
  /** The device's name when it was opened ("Trezor Safe 5"). */
  model: string;
  accounts: TrezorAccount[];
  /** The user's labels, by txid or address. */
  labels: Record<string, string>;
  addedAt: number;
  /** Kept only in memory, while its Trezor is connected (a hidden wallet, unless the user has it remembered). */
  temporary?: boolean;
}

export interface TrezorState {
  devices: TrezorDevice[];
  wallets: TrezorWallet[];
  /** The Blockbook server the user chose (wss://…/websocket), or null for Trezor's. */
  server: string | null;
}

/** A wallet's session on a device: 'standard', or a hidden one's from `openHidden`. */
export type WalletHandle = string;

export interface TrezorPublicKey {
  path: string;
  xpub: string;
  /** The master key's fingerprint, hex (null on firmware too old to say). */
  rootFingerprint: string | null;
  depth: number;
  childNum: number;
  fingerprint: number;
  chainCode: string;
  publicKey: string;
}

export interface TrezorSignInput {
  path: string;
  txid: string;
  vout: number;
  /** Sats. */
  amount: number;
  scriptType: InputScriptType;
  sequence?: number;
}

export type TrezorSignOutput = { address: string; amount: number } | { path: string; amount: number; scriptType: OutputScriptType };

/** A transaction an input spends, as Trezor asks for it to check the input's amount. */
export interface TrezorRefTx {
  txid: string;
  version: number;
  lockTime: number;
  inputs: { txid: string; vout: number; scriptSig: string; sequence: number }[];
  outputs: { amount: number; script: string }[];
}

export interface TrezorSettings {
  label?: string;
  usePassphrase?: boolean;
  passphraseAlwaysOnDevice?: boolean;
  autoLockDelayMs?: number;
  safetyChecks?: 'Strict' | 'PromptTemporarily';
}

export type TrezorBackupType = 'Bip39' | 'Slip39_Single_Extendable' | 'Slip39_Basic_Extendable' | 'Slip39_Advanced_Extendable';

export interface TrezorBridge {
  /** What's plugged in, and the wallets kept. Asking also keeps Din watching for Trezors. */
  state(): Promise<TrezorState>;
  /** Look again for Trezors, and read one's settings again. */
  refresh(id?: string): Promise<TrezorState>;
  /** A new hidden wallet's handle; its passphrase is asked for at its first call. */
  openHidden(id: string): Promise<WalletHandle>;
  publicKeys(id: string, wallet: WalletHandle, requests: { path: string; scriptType: InputScriptType }[]): Promise<TrezorPublicKey[]>;
  /** An address, shown on the device to check against with `show`. */
  address(id: string, wallet: WalletHandle, request: { path: string; scriptType: InputScriptType; show?: boolean }): Promise<{ address: string }>;
  /** Sign a transaction, after the device shows where it pays and the user confirms there. */
  signTx(
    id: string,
    wallet: WalletHandle,
    params: { inputs: TrezorSignInput[]; outputs: TrezorSignOutput[]; refTxs: TrezorRefTx[]; version?: number; lockTime?: number },
  ): Promise<{ signatures: string[]; serializedTx: string }>;
  /** Sign a message with an address's key (BIP-137); the signature in base64. */
  signMessage(id: string, wallet: WalletHandle, request: { path: string; scriptType: InputScriptType; message: string }): Promise<{ address: string; signature: string }>;
  verifyMessage(id: string, request: { address: string; signature: string; message: string }): Promise<boolean>;
  applySettings(id: string, settings: TrezorSettings): Promise<void>;
  /** Set or change the PIN, or with `remove`, take it off. */
  changePin(id: string, remove?: boolean): Promise<void>;
  /** Make a new wallet on a Trezor that has none; back it up next. */
  setup(id: string, options?: { backupType?: TrezorBackupType; strength?: 128 | 256; label?: string }): Promise<void>;
  /** Show the backup's words on the device, to write down. */
  backup(id: string): Promise<void>;
  /** Restore a wallet from its backup (`check` only checks one against the wallet on it). */
  recover(id: string, options?: { wordCount?: 12 | 18 | 24; check?: boolean }): Promise<void>;
  /** Erase the device. */
  wipe(id: string): Promise<void>;
  lock(id: string): Promise<void>;
  answer(id: string, answer: TrezorAnswer): Promise<void>;
  /** Stop what the device is doing, or decline what it's asking. */
  cancel(id: string): Promise<void>;
  /** Keep a wallet, on disk or (`temporary`) in memory. Its labels stay as they were: `setLabel` changes those. */
  saveWallet(wallet: TrezorWallet): Promise<void>;
  removeWallet(key: string): Promise<void>;
  /** Label a txid or an address (an empty label takes it off). */
  setLabel(key: string, target: string, label: string | null): Promise<void>;
  /** The Blockbook server, or null for Trezor's. */
  setServer(url: string | null): Promise<void>;
  /** Connect to a Trezor, pairing with it first over THP if Din isn't (its code is asked for in a `pairing` prompt). */
  pair(id: string): Promise<TrezorState>;
  /** Forget Din's THP pairing with a Trezor, by its id here or its device id; it pairs again at the next connection. */
  unpair(id: string): Promise<void>;
  onChanged(cb: (state: TrezorState) => void): () => void;
}

/** The bridge's methods, as the preload and the app runtime list them. */
export const TREZOR_METHODS = [
  'state',
  'refresh',
  'openHidden',
  'publicKeys',
  'address',
  'signTx',
  'signMessage',
  'verifyMessage',
  'applySettings',
  'changePin',
  'setup',
  'backup',
  'recover',
  'wipe',
  'lock',
  'answer',
  'cancel',
  'saveWallet',
  'removeWallet',
  'setLabel',
  'setServer',
  'pair',
  'unpair',
] as const satisfies readonly Exclude<keyof TrezorBridge, 'onChanged'>[];

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    trezor?: TrezorBridge;
  }
}

/** The desktop's Trezor bridge, for `din wallet`. */
export function getTrezorBridge(): TrezorBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.trezor;
}
