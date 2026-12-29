/**
 * The phone bridge (`window.dinos.phone` on the desktop, `din.system.phone`
 * with the `phone` permission): text messages from the user's phones, run in
 * Electron main by electron/phone.mts. iPhones and Android phones alike
 * connect over Bluetooth's Message Access Profile (electron/phone-map.mts).
 * Calls on them too, made and taken here over its Hands-Free Profile
 * (electron/phone-calls.mts), by the user or by the Assistant for them
 * (electron/phone-agent.mts).
 * Types shared by both sides (main checks every argument itself), and the
 * desktop's getter; Messages' is in src/shared/phone.ts.
 */

/** How a phone is reached: Bluetooth, for now the only way. */
export type PhoneKind = 'bluetooth';

export type PhoneStatus = 'connected' | 'connecting' | 'offline';

/** Which kind of phone it is, when Bluetooth can tell. */
export type PhonePlatform = 'iphone' | 'android';

export interface PhoneDevice {
  id: string;
  kind: PhoneKind;
  name: string;
  platform: PhonePlatform | null;
  status: PhoneStatus;
  /** What went wrong last time it tried to connect, in words for the user. */
  error: string | null;
  battery: number | null;
  charging: boolean | null;
  /** Unread messages across its conversations. */
  unread: number;
  /** When it last connected (ms), or null if it never has. */
  lastSeen: number | null;
  /** Whether it may share files here: over Bluetooth (electron/phone-receive.mts), and with Quick Share while it's connected (electron/quickshare.mts). */
  receiveFiles: boolean;
  /** Whether verification codes in its texts are offered in web pages' code fields (electron/verification-codes.mts). */
  fillCodes: boolean;
  /**
   * Whether a text to several people goes as one group text (an MMS), which
   * phones that share MMS over Bluetooth do (Android's); otherwise each gets
   * their own. As of when it last connected.
   */
  groupTexts: boolean;
  /** Whether calls can be made and taken here through it (electron/phone-calls.mts). */
  calls: boolean;
  /** Why not, when it's connected and won't share them, in words for the user. */
  callsError: string | null;
}

/** A phone that could be added: one paired over Bluetooth, or one found on the network. */
export interface PhoneCandidate {
  id: string;
  kind: PhoneKind;
  name: string;
  platform: PhonePlatform | null;
}

export interface PhoneState {
  phones: PhoneDevice[];
  candidates: PhoneCandidate[];
  /** Whether Bluetooth is there to reach phones with. */
  bluetooth: boolean;
}

export interface PhoneMessage {
  id: string;
  phoneId: string;
  threadId: string;
  /** The other people in the conversation (phone numbers or addresses). */
  addresses: string[];
  /** Who sent it, for messages from others: an address, or null for the user's own. */
  sender: string | null;
  body: string;
  /** ms since the epoch. */
  time: number;
  outgoing: boolean;
  read: boolean;
  /** For the user's own: whether it's on its way, sent, or failed. */
  status: 'sending' | 'sent' | 'failed' | null;
  /** Thumbnails of pictures, as data: URLs. */
  images: string[];
  /** A picture or group message (MMS), read whole: its pictures and everyone it's to are all here. */
  mms?: boolean;
  /** A picture or group message the phone wouldn't give whole yet: who sent it is all that's known. */
  unfetched?: boolean;
}

export interface PhoneConversation {
  phoneId: string;
  threadId: string;
  addresses: string[];
  /** Contact names for the addresses, or the numbers themselves. */
  name: string;
  last: PhoneMessage;
  unread: number;
}

export interface PhoneContact {
  name: string;
  numbers: string[];
}

/** Messages in these conversations changed (arrived, sent, read). */
export interface PhoneMessagesChange {
  phoneId: string;
  threadIds: string[];
}

/** A new message from someone, for a notification. */
export interface PhoneIncoming {
  message: PhoneMessage;
  /** The conversation's name, as the list shows it. */
  name: string;
  /** The sender's name, when it's a group. */
  from: string;
  /** Names for one already announced (contacts arrived after it): change its notification if it's still there, without popping it up again. */
  update?: boolean;
  /** The verification code in it, if it has one, for the notification to copy. */
  code?: string | null;
}

/** Files a phone is sharing to this computer, one share's worth, as it goes. */
export interface PhoneReceive {
  id: string;
  phoneId: string;
  phoneName: string;
  /** `done` once the share is over and something arrived; `failed` or `cancelled` if nothing did. */
  status: 'receiving' | 'done' | 'failed' | 'cancelled';
  /** The files saved so far, in Downloads. */
  files: { name: string; path: string }[];
  /** Names of files that didn't arrive. */
  failed: string[];
  /** The file arriving now; `size` is null when the phone didn't say. */
  current: { name: string; transferred: number; size: number | null } | null;
  /** Why something didn't arrive, in words for the user. */
  error: string | null;
}

export type PhoneCallState = 'dialing' | 'ringing' | 'incoming' | 'active' | 'held' | 'ended';

/** Something said on a call the Assistant is making, or that happened in it. */
export interface PhoneCallLine {
  /** `them`: the other side. `user`: what the user told the Assistant privately. `note`: a key pressed, say. */
  who: 'them' | 'assistant' | 'user' | 'note';
  text: string;
  /** ms since the epoch. */
  time: number;
}

/** The Assistant's side of a call it's making for the user (electron/phone-agent.mts). */
export interface PhoneCallAgent {
  /** What it's calling for, as the user put it. */
  goal: string;
  /** It talks through OpenAI's GPT-Live, rather than on this computer. */
  realtime: boolean;
  status: 'waiting' | 'listening' | 'thinking' | 'speaking' | 'done';
  /** What it needs to know from the user before it goes on. */
  question: string | null;
  lines: PhoneCallLine[];
  /** How it went, once the call is over. */
  outcome: string | null;
  /** The user took the call over from it. */
  takenOver: boolean;
}

/** A call on one of the user's phones. */
export interface PhoneCall {
  id: string;
  phoneId: string;
  phoneName: string;
  /** The other side's number; '' when it's withheld. */
  number: string;
  /** Their contact name, or the number itself. */
  name: string;
  state: PhoneCallState;
  outgoing: boolean;
  startedAt: number;
  answeredAt: number | null;
  endedAt: number | null;
  /** Made or answered from this computer, rather than on the phone. */
  here: boolean;
  /** Where its sound is. */
  audio: 'computer' | 'phone' | 'moving';
  muted: boolean;
  /** The user is listening in on the Assistant's call, on the speakers. */
  listening: boolean;
  agent: PhoneCallAgent | null;
  /** What went wrong, in words for the user. */
  error: string | null;
}

export interface PhoneDialOptions {
  /** The Assistant makes the call, for this. */
  goal?: string;
  /** The voice it speaks in: Kokoro's id, or MY_VOICE (src/shared/myVoice.ts). */
  voice?: string;
  /** The model it thinks with, as provider/model. */
  model?: string;
  /**
   * It talks through OpenAI's GPT-Live (electron/phone-live.mts) if OpenAI
   * is connected with an API key; otherwise, or without this, on this
   * computer, in `voice`.
   */
  realtime?: boolean;
  /** GPT-Live's voice, by its name (LIVE_VOICES), when it's real time. */
  liveVoice?: string;
  /** The user listens in on the Assistant's call from the start. */
  listen?: boolean;
}

/**
 * GPT-Live's voices for English, by their API names, the first its default
 * (OpenAI's older ones, alloy, echo and so on, are left out: Din's own
 * voices have some of their names).
 */
export const LIVE_VOICES = ['marin', 'cedar', 'gleam', 'meridian', 'halo', 'vesper', 'pearl', 'ripple', 'willow', 'stone', 'delta', 'cinder'] as const;

export interface PhoneBridge {
  /** Calls going on, and the last few that ended, newest first. */
  calls(): Promise<PhoneCall[]>;
  /** Call a number; resolves with the call's id once the phone is dialing. */
  dial(phoneId: string, number: string, options?: PhoneDialOptions): Promise<string>;
  /** Answer an incoming call on this computer. */
  answer(callId: string): Promise<void>;
  /** End a call, or decline one that's ringing. */
  hangUp(callId: string): Promise<void>;
  /** Put a call on hold, or take it off. */
  hold(callId: string): Promise<void>;
  /** Press keys in a call. */
  sendTones(callId: string, tones: string): Promise<void>;
  setMuted(callId: string, muted: boolean): Promise<void>;
  /** Hear both sides of the Assistant's call on this computer, or stop; the other side can't hear the user. */
  setListening(callId: string, listening: boolean): Promise<void>;
  /** Move a call's sound between the phone and this computer. */
  moveCall(callId: string, to: 'phone' | 'computer'): Promise<void>;
  /** Take a call over from the Assistant. */
  takeOver(callId: string): Promise<void>;
  /** Tell the Assistant something privately during its call, or answer its question. */
  guide(callId: string, text: string): Promise<void>;
  state(): Promise<PhoneState>;
  /** Every conversation, newest first; one phone's with `phoneId`. */
  conversations(phoneId?: string): Promise<PhoneConversation[]>;
  /** A conversation's messages, oldest first. */
  messages(phoneId: string, threadId: string): Promise<PhoneMessage[]>;
  contacts(phoneId: string): Promise<PhoneContact[]>;
  /** Send a text to these addresses; resolves with its conversation's id. */
  send(phoneId: string, addresses: string[], body: string): Promise<string>;
  markRead(phoneId: string, threadId: string): Promise<void>;
  /** Forget a conversation on this computer (the phone keeps it). */
  deleteConversation(phoneId: string, threadId: string): Promise<void>;
  /** Ask the phone for what's new, and connect again if it isn't connected. */
  refresh(phoneId: string): Promise<void>;
  /** Stop talking to a phone until `refresh` connects it again (or Din starts again). */
  disconnect(phoneId: string): Promise<void>;
  /** Add a phone paired in Bluetooth, and start connecting to it. */
  add(candidateId: string): Promise<void>;
  /** Remove a phone and its messages from this computer (it stays paired in Bluetooth). */
  forget(phoneId: string): Promise<void>;
  /** Save files the phone shares over Bluetooth to Downloads, or turn them away. */
  setReceiveFiles(phoneId: string, on: boolean): Promise<void>;
  /** Offer the verification codes in its texts in web pages' code fields, or don't. */
  setFillCodes(phoneId: string, on: boolean): Promise<void>;
  /** Stop files arriving in a share (a PhoneReceive's id). */
  cancelReceive(id: string): Promise<void>;
  onChanged(cb: (state: PhoneState) => void): () => void;
  onMessages(cb: (change: PhoneMessagesChange) => void): () => void;
  onIncoming(cb: (incoming: PhoneIncoming) => void): () => void;
  onReceive(cb: (receive: PhoneReceive) => void): () => void;
  onCalls(cb: (calls: PhoneCall[]) => void): () => void;
}

/** What Messages has of it (`din.system.phone`): the messages, not calls, adding, disconnecting or forgetting phones, or their files. */
export type PhoneAppBridge = Omit<PhoneBridge, 'calls' | 'dial' | 'answer' | 'hangUp' | 'hold' | 'sendTones' | 'setMuted' | 'setListening' | 'moveCall' | 'takeOver' | 'guide' | 'onCalls' | 'add' | 'disconnect' | 'forget' | 'setReceiveFiles' | 'setFillCodes' | 'cancelReceive' | 'onReceive'>;

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    phone?: PhoneBridge;
  }
}

/** The desktop's phone bridge (Settings → Phone, notifications, `din phone`), or undefined outside Electron. */
export function getPhoneDesktopBridge(): PhoneBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.phone;
}

/** A phone's status line, as Settings and `din phone list` show it. */
export function describePhone(phone: PhoneDevice): string {
  if (phone.status === 'connecting') return 'Connecting…';
  if (phone.status === 'connected') {
    const battery = phone.battery === null ? '' : ` · ${phone.battery}%${phone.charging ? ', charging' : ''}`;
    return `Connected${battery}`;
  }
  if (!phone.lastSeen) return 'Not connected yet. Is it nearby?';
  return `Not connected · last seen ${new Date(phone.lastSeen).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
}
