import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, MessageCircle, Phone, RefreshCw, Smartphone, SquarePen } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import type { PhoneConversation, PhoneDevice, PhoneMessage } from '@/lib/phone';
import { cn } from '@/lib/utils';
import { appLink, type Launch, useOnLaunch, windowLaunch } from '@/shared/launch';
import { useDocumentVisible, useMediaQuery, useMenuBar, useWindowFocused, WindowControls, WindowDragRegion } from '@/sdk/react';
import { toast } from '@/shared/toast';
import { ContentPane, SearchField, SidebarTitle, SidebarTitleIcon, ToolButton } from '@/shared/appChrome';
import { searchRow, toolIcon } from '@/shared/appChromeStyles';
import { callNumber, cleanPhoneError, formatAddress, phoneDigits } from '@/shared/phone';
import { useContacts, useConversations, useMessages, usePhone, usePhoneState, usePhoneSync } from './messages/api';
import { PersonAvatar as Avatar } from '@/shared/PersonAvatar';
import { Composer } from './messages/Composer';
import { ConversationList } from './messages/ConversationList';
import { namedFirst, type Person } from '@/shared/people';
import { conversationKey, displayName, groupTitle } from './messages/format';
import { reactionText } from '@/shared/phoneReactions';
import { Recipients, type Recipient } from './messages/Recipients';
import { Thread } from './messages/Thread';
import { bundledIconProps } from '@/shared/iconSizes';

type Selection =
  | { kind: 'thread'; phoneId: string; threadId: string; addresses: string[] }
  | { kind: 'new' }
  | null;

function fromLaunch(launch: Pick<Launch, 'params'>): Selection {
  const { phoneId, threadId } = launch.params;
  if (typeof phoneId === 'string' && typeof threadId === 'string') return { kind: 'thread', phoneId, threadId, addresses: [] };
  if ('new' in launch.params || recipientsOf(launch).length) return { kind: 'new' };
  return null;
}

/** A launch's `{ to: [{ name, address }] }` (Contacts' Send Message): who a new message is for. */
function recipientsOf(launch: Pick<Launch, 'params'>): Recipient[] {
  const { to } = launch.params;
  if (!Array.isArray(to)) return [];
  return to.flatMap((r: unknown) => {
    const { name, address } = (r ?? {}) as { name?: unknown; address?: unknown };
    return typeof address === 'string' && address.trim() ? [{ name: typeof name === 'string' && name ? name : formatAddress(address), address: address.trim() }] : [];
  });
}

/** Text shared to Messages (its manifest's `share_target`), to start a new message with. */
function sharedText(launch: Pick<Launch, 'params'>): { key: string; text: string } | null {
  const { shareNonce, text } = launch.params;
  if (typeof shareNonce !== 'string' || text === undefined || text === null) return null;
  return { key: shareNonce, text: String(text).slice(0, 10_000) };
}

function sameAddresses(a: string[], b: string[]): boolean {
  const key = (list: string[]) => list.map((x) => phoneDigits(x) || x).sort().join(',');
  return key(a) === key(b);
}

/**
 * Messages: the texts on the user's phones (Settings → Phone adds them), in
 * conversations, answered from here. A launch with `{ phoneId, threadId }`
 * (a notification's click) opens that conversation; the New Message
 * shortcut starts one, and `{ to: [{ name, address }] }` one to them. Text
 * or a link shared to it (its `share_target`) starts one with it written in.
 */
export function Messages() {
  const phone = usePhone();
  const qc = useQueryClient();
  usePhoneSync();
  const state = usePhoneState();
  const conversations = useConversations();
  const focused = useWindowFocused();
  const visible = useDocumentVisible();
  const narrow = !useMediaQuery('(min-width: 680px)');

  const [selection, setSelection] = useState<Selection>(() => fromLaunch(windowLaunch()));
  const [search, setSearch] = useState('');
  const [deleting, setDeleting] = useState<PhoneConversation | null>(null);
  const [newFrom, setNewFrom] = useState<string | null>(null);
  const [recipients, setRecipients] = useState<Recipient[]>(() => recipientsOf(windowLaunch()));
  const [shared, setShared] = useState(() => sharedText(windowLaunch()));

  const phones = useMemo(() => state.data?.phones ?? [], [state.data]);
  const phoneById = useMemo(() => new Map(phones.map((p) => [p.id, p])), [phones]);
  const list = useMemo(() => conversations.data ?? [], [conversations.data]);

  useOnLaunch((launch) => {
    const next = fromLaunch(launch);
    if (next) setSelection(next);
    const to = recipientsOf(launch);
    if (to.length || next?.kind === 'new') setRecipients(to);
    const text = sharedText(launch);
    if (text) setShared(text);
  });

  // The conversation on screen: the one picked; one started here, under the
  // phone's own id once the phone has it; or, in a wide window, the newest.
  const current = useMemo(() => {
    if (selection?.kind === 'thread') {
      const exact = list.find((c) => c.phoneId === selection.phoneId && c.threadId === selection.threadId);
      if (exact || selection.addresses.length === 0) return exact ?? null;
      return list.find((c) => c.phoneId === selection.phoneId && sameAddresses(c.addresses, selection.addresses)) ?? null;
    }
    return selection === null && !narrow ? list[0] ?? null : null;
  }, [selection, list, narrow]);

  // What's on screen is read.
  useEffect(() => {
    if (phone && current && current.unread > 0 && focused && visible) void phone.markRead(current.phoneId, current.threadId);
  }, [phone, current, focused, visible]);

  const select = (c: PhoneConversation) => setSelection({ kind: 'thread', phoneId: c.phoneId, threadId: c.threadId, addresses: c.addresses });
  const startNew = () => {
    setRecipients([]);
    setSelection({ kind: 'new' });
  };

  const refresh = useCallback(() => {
    for (const p of phones) void phone?.refresh(p.id).catch(() => {});
    void qc.invalidateQueries({ queryKey: ['phone'] });
  }, [phone, phones, qc]);

  const markRead = (c: PhoneConversation) => void phone?.markRead(c.phoneId, c.threadId);
  const copyNumbers = (c: PhoneConversation) => void navigator.clipboard.writeText(c.addresses.join(', '));
  const call = (c: PhoneConversation) => callNumber(c.addresses[0], c.phoneId);
  const remove = (c: PhoneConversation) => {
    void phone?.deleteConversation(c.phoneId, c.threadId).then(() => {
      if (current && conversationKey(current) === conversationKey(c)) setSelection(null);
    });
  };

  const send = async (phoneId: string, addresses: string[], text: string): Promise<string> => {
    try {
      return await phone!.send(phoneId, addresses, text);
    } catch (error) {
      toast('Couldn’t send the text', { body: cleanPhoneError(error), destructive: true });
      throw error;
    }
  };

  const retry = (m: PhoneMessage) => void send(m.phoneId, m.addresses, m.body).catch(() => {});

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return list;
    const digits = q.replace(/\D/g, '');
    return list.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.last.body.toLowerCase().includes(q) ||
        (digits.length >= 3 && c.addresses.some((a) => a.replace(/\D/g, '').includes(digits))),
    );
  }, [list, search]);

  useMenuBar(
    [
      {
        label: 'File',
        items: [
          { id: 'new', label: 'New Message', accelerator: 'Ctrl+N', enabled: phones.length > 0 },
          { id: 'new-call', label: 'New Call…', accelerator: 'Ctrl+Shift+N', enabled: phones.length > 0 },
        ],
      },
      {
        label: 'Conversation',
        items: [
          { id: 'call', label: 'Call', enabled: current?.addresses.length === 1 },
          { id: 'read', label: 'Mark as Read', enabled: !!current && current.unread > 0 },
          { id: 'copy', label: 'Copy Number', enabled: !!current },
          { type: 'separator' },
          { id: 'delete', label: 'Delete Conversation…', enabled: !!current, destructive: true },
        ],
      },
      {
        label: 'View',
        items: [
          { id: 'refresh', label: 'Check for New Messages', accelerator: 'Ctrl+R', enabled: phones.length > 0 },
          { id: 'search', label: 'Search', accelerator: 'Ctrl+F', notInFields: true },
          { type: 'separator' },
          { id: 'settings', label: 'Phone Settings…' },
        ],
      },
    ],
    (id) => {
      switch (id) {
        case 'new': return startNew();
        case 'new-call': return callNumber();
        case 'call': return current && call(current);
        case 'read': return current && markRead(current);
        case 'copy': return current && copyNumbers(current);
        case 'delete': return current && setDeleting(current);
        case 'refresh': return refresh();
        case 'search': return document.getElementById('messages-search')?.focus();
        case 'settings': return void window.open(appLink('settings', { section: 'phone' }));
      }
    },
  );

  if (!phone) {
    return (
      <Shell>
        <Empty icon={MessageCircle} title="Messages">Messages needs the Din desktop app to reach your phone.</Empty>
      </Shell>
    );
  }

  if (state.isSuccess && phones.length === 0) {
    return (
      <Shell>
        <Empty icon={Smartphone} title="Text from your computer">
          Connect your iPhone or Android phone to read and answer its texts here.
          <Button className="mt-6" onClick={() => void window.open(appLink('settings', { section: 'phone', add: true, nonce: Date.now() }))}>
            Set Up a Phone
          </Button>
        </Empty>
      </Shell>
    );
  }

  const showList = !narrow || !selection;
  const showPane = !narrow || !!selection;
  const currentPhone = current ? phoneById.get(current.phoneId) : selection?.kind === 'thread' ? phoneById.get(selection.phoneId) : undefined;

  return (
    <div className="relative flex h-full text-foreground">
      {showList && (
        <aside
          aria-label="Conversations"
          className={cn('flex min-w-0 shrink-0 flex-col', narrow ? 'flex-1' : 'w-80')}
        >
          <SidebarTitle icon={<SidebarTitleIcon {...bundledIconProps('/icons/apps/messages.png')} />} title="Messages">
            <ToolButton label="Check for new messages" onClick={refresh}>
              <RefreshCw {...toolIcon} />
            </ToolButton>
            <ToolButton label="New message" onClick={startNew}>
              <SquarePen {...toolIcon} />
            </ToolButton>
            {narrow && <WindowControls />}
          </SidebarTitle>
          <div className={searchRow}>
            <SearchField className="flex-1" id="messages-search" size="sm" value={search} onValueChange={setSearch} placeholder="Search" aria-label="Search conversations" />
          </div>
          <PhoneStrip phones={phones} onSettings={() => void window.open(appLink('settings', { section: 'phone' }))} />
          <div className="min-h-0 flex-1 overflow-y-auto">
            {!conversations.isPending && filtered.length === 0 ? (
              <p className="px-6 py-10 text-center text-sm text-muted-foreground">
                {search ? 'No conversations match.' : 'No messages yet. New texts show up here as they arrive.'}
              </p>
            ) : (
              <ConversationList
                conversations={filtered}
                loading={conversations.isPending}
                selected={current ? conversationKey(current) : null}
                phoneNames={phones.length > 1 ? new Map(phones.map((p) => [p.id, p.name])) : null}
                onSelect={select}
                onCall={call}
                onMarkRead={markRead}
                onCopyNumbers={copyNumbers}
                onDelete={setDeleting}
              />
            )}
          </div>
        </aside>
      )}

      {showPane && (
        <div className="flex min-w-0 flex-1 flex-col">
          {selection?.kind === 'new' ? (
            <NewMessage
              phones={phones}
              from={newFrom ?? phones.find((p) => p.status === 'connected')?.id ?? phones[0]?.id ?? null}
              onFrom={setNewFrom}
              recipients={recipients}
              onRecipients={setRecipients}
              prefill={shared}
              narrow={narrow}
              onBack={() => setSelection(null)}
              onSend={async (phoneId, text) => {
                const addresses = recipients.map((r) => r.address);
                const threadId = await send(phoneId, addresses, text);
                setSelection({ kind: 'thread', phoneId, threadId, addresses });
              }}
            />
          ) : current ? (
            <ConversationPane
              key={conversationKey(current)}
              conversation={current}
              phone={currentPhone}
              narrow={narrow}
              onBack={() => setSelection(null)}
              onCall={current.addresses.length === 1 ? () => call(current) : null}
              onSend={(text) => send(current.phoneId, current.addresses, text).then(() => {})}
              onRetry={retry}
            />
          ) : (
            <>
              <WindowDragRegion className="flex h-12 shrink-0 items-center justify-end px-3">
                <WindowControls />
              </WindowDragRegion>
              <ContentPane inset={!narrow} className="grid place-items-center p-8 text-sm text-muted-foreground">
                {conversations.isPending ? '' : 'Pick a conversation, or start a new one.'}
              </ContentPane>
            </>
          )}
        </div>
      )}

      <AlertDialog open={deleting !== null} onOpenChange={(o) => !o && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete the conversation with {deleting ? displayName(deleting.name) : ''}?</AlertDialogTitle>
            <AlertDialogDescription>
              It’s deleted from this computer. It stays on the phone, and new texts from them start it again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90 focus-visible:ring-destructive/20"
              onClick={() => deleting && remove(deleting)}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function ConversationPane({
  conversation,
  phone,
  narrow,
  onBack,
  onCall,
  onSend,
  onRetry,
}: {
  conversation: PhoneConversation;
  phone: PhoneDevice | undefined;
  narrow: boolean;
  onBack: () => void;
  /** Call them; null for a group. */
  onCall: (() => void) | null;
  onSend: (text: string) => Promise<void>;
  onRetry: (m: PhoneMessage) => void;
}) {
  const messages = useMessages(conversation.phoneId, conversation.threadId);
  const contacts = useContacts(conversation.phoneId);
  const group = conversation.addresses.length > 1;
  const nameOf = useCallback(
    (address: string) => {
      const digits = phoneDigits(address);
      return contacts.data?.find((c) => c.numbers.some((n) => phoneDigits(n) === digits))?.name ?? formatAddress(address);
    },
    [contacts.data],
  );
  const people: Person[] = useMemo(() => conversation.addresses.map((address) => ({ address, name: nameOf(address) })), [conversation.addresses, nameOf]);
  const name = group ? groupTitle(people) : displayName(conversation.name);
  const everyone = namedFirst(people).map((p) => displayName(p.name)).join(', ');

  return (
    <>
      <WindowDragRegion className="flex h-12 shrink-0 items-center gap-2.5 pr-3 pl-2">
        {narrow ? (
          <ToolButton label="Back to conversations" onClick={onBack}>
            <ChevronLeft {...toolIcon} />
          </ToolButton>
        ) : (
          <span className="w-1" />
        )}
        <Avatar people={people} className="size-8 text-xs" />
        <div className="min-w-0 flex-1 leading-tight">
          <h2 className="truncate text-[15px] font-semibold">{name}</h2>
          <p className="truncate text-[11px] text-muted-foreground" title={group ? everyone : undefined}>
            {group
              ? `${people.length + 1} people: you, ${everyone}`
              : name === conversation.addresses.map(formatAddress).join(', ')
                ? phone?.name
                : conversation.addresses.map(formatAddress).join(', ')}
          </p>
        </div>
        {onCall && (
          <ToolButton label={`Call ${name}`} onClick={onCall}>
            <Phone {...toolIcon} />
          </ToolButton>
        )}
        <WindowControls />
      </WindowDragRegion>
      <ContentPane inset={!narrow}>
        <Thread
          messages={messages.data ?? []}
          loading={messages.isPending}
          group={group}
          people={conversation.addresses}
          nameOf={nameOf}
          onRetry={onRetry}
          onReact={sendBlocked(phone) ? null : (m, emoji, removed) => void onSend(reactionText(m, emoji, removed)).catch(() => {})}
        />
        <Composer
          draftKey={`${conversation.phoneId}\u0000${conversation.threadId}`}
          disabled={sendBlocked(phone)}
          placeholder="Text Message"
          onSend={onSend}
          autoFocus
        />
      </ContentPane>
    </>
  );
}

function NewMessage({
  phones,
  from,
  onFrom,
  recipients,
  onRecipients,
  prefill,
  narrow,
  onBack,
  onSend,
}: {
  phones: PhoneDevice[];
  from: string | null;
  onFrom: (id: string) => void;
  recipients: Recipient[];
  onRecipients: (r: Recipient[]) => void;
  prefill: { key: string; text: string } | null;
  narrow: boolean;
  onBack: () => void;
  onSend: (phoneId: string, text: string) => Promise<void>;
}) {
  const contacts = useContacts(from);
  const phone = phones.find((p) => p.id === from);
  return (
    <>
      <WindowDragRegion className="flex h-12 shrink-0 items-center gap-2 pr-3 pl-2">
        {narrow ? (
          <ToolButton label="Back to conversations" onClick={onBack}>
            <ChevronLeft {...toolIcon} />
          </ToolButton>
        ) : (
          <span className="w-2" />
        )}
        <h2 className="min-w-0 truncate text-[15px] font-semibold">New Message</h2>
        {phones.length > 1 && (
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            From
            <select
              value={from ?? ''}
              onChange={(e) => onFrom(e.target.value)}
              className="rounded-lg bg-foreground/[0.06] px-1.5 py-1 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {phones.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="min-w-2 flex-1" />
        <WindowControls />
      </WindowDragRegion>
      <ContentPane inset={!narrow}>
        <Recipients recipients={recipients} contacts={contacts.data ?? []} onChange={onRecipients} />
        <div className="flex-1 p-6 text-center text-xs text-muted-foreground">
          {recipients.length > 1 &&
            (phone?.groupTexts ? 'The phone sends this as a group text, to all of them.' : 'The phone sends this to each of them separately.')}
        </div>
        <Composer
          draftKey="new"
          prefill={prefill}
          disabled={recipients.length === 0 ? 'Add who it’s to.' : sendBlocked(phone)}
          placeholder="Text Message"
          onSend={(text) => (from ? onSend(from, text) : Promise.reject(new Error('No phone')))}
        />
      </ContentPane>
    </>
  );
}

/** Why a text can't be sent from this phone now, or null. */
function sendBlocked(phone: PhoneDevice | undefined): string | null {
  if (!phone) return 'This phone has been removed.';
  if (phone.status === 'connected') return null;
  if (phone.status === 'connecting') return `Connecting to ${phone.name}…`;
  return `${phone.name} isn’t connected. Bring it near this computer.`;
}

/** The phones, when one needs attention: not connected, or a problem. */
function PhoneStrip({ phones, onSettings }: { phones: PhoneDevice[]; onSettings: () => void }) {
  const away = phones.filter((p) => p.status !== 'connected');
  if (away.length === 0) return null;
  return (
    <div className="mx-2 mb-2 flex flex-col gap-1">
      {away.map((p) => (
        <button
          key={p.id}
          type="button"
          onClick={onSettings}
          className="flex items-start gap-2 rounded-lg bg-foreground/[0.05] px-2.5 py-2 text-left text-xs text-muted-foreground hover:bg-foreground/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Smartphone className={cn('mt-0.5 size-3.5 shrink-0', p.error && 'text-destructive')} aria-hidden />
          <span className="min-w-0">
            <span className="font-medium text-foreground">{p.name}</span>{' '}
            {p.status === 'connecting' ? 'is connecting…' : p.error ?? 'isn’t connected.'}
          </span>
        </button>
      ))}
    </div>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full flex-col text-foreground">
      <WindowDragRegion className="flex h-12 shrink-0 items-center justify-end px-3">
        <WindowControls />
      </WindowDragRegion>
      <div className="flex min-h-0 flex-1 flex-col bg-background">{children}</div>
    </div>
  );
}

function Empty({ icon: Icon, title, children }: { icon: typeof Smartphone; title: string; children: React.ReactNode }) {
  return (
    <div className="grid flex-1 place-items-center p-8">
      <div className="flex max-w-sm flex-col items-center text-center">
        <div className="mb-5 grid size-20 place-items-center rounded-3xl bg-gradient-to-b from-emerald-400 to-green-600 text-white shadow-lg">
          <Icon className="size-10" aria-hidden />
        </div>
        <h1 className="font-[family-name:var(--font-title)] text-2xl font-semibold">{title}</h1>
        <div className="mt-2 flex flex-col items-center text-sm text-muted-foreground">{children}</div>
      </div>
    </div>
  );
}

