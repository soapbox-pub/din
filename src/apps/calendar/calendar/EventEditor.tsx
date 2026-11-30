import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Globe, Loader2, MapPin, UserPlus, X } from 'lucide-react';
import { nip19 } from 'nostr-tools';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { useWindowTitle } from '@/sdk/react';
import { HEX64, isoDate, parseIsoDate, type Participant } from '@/shared/calendar';
import { useParentLine } from '@/shared/childWindows';
import { windowLaunch } from '@/shared/launch';
import { PanelButton, PanelField, PanelGroup, PanelNote, PanelRow, PanelWindow } from '@/shared/panelWindow';
import { useEscapeCloses } from '@/shared/useEscapeCloses';
import { addDays, startOfDay, timeInput, TIME_ZONE, withTime } from './dates';
import type { EditingInfo, EditorOffer, FromEditor, ToEditor } from './eventWindow';
import { useProfiles } from './nostr';
import { nameOf, type Draft } from './model';
import { NOSTR } from './sources';
import { Avatar } from './Person';

const HOUR = 3_600_000;

/** A pubkey from an npub, nprofile or hex key, or null. */
function pubkeyFrom(input: string): Participant | null {
  const s = input.trim().replace(/^nostr:/, '');
  if (HEX64.test(s)) return { pubkey: s };
  try {
    const d = nip19.decode(s);
    if (d.type === 'npub') return { pubkey: d.data };
    if (d.type === 'nprofile') return { pubkey: d.data.pubkey, relay: d.data.relays?.[0] };
  } catch {
    // Not one.
  }
  return null;
}

const dateField = 'h-9 rounded-full bg-foreground/[0.06] px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60 aria-invalid:ring-2 aria-invalid:ring-destructive/40';

/**
 * Making or changing an event, in a window of its own (eventWindow.ts): its
 * title, when, which calendar, where, who's invited (on Nostr) and notes.
 * The Calendar window that opened it saves it.
 */
export function EventEditorWindow({ id, initial, editing }: { id: string; initial: Draft; editing: EditingInfo | null }) {
  const [offer, setOffer] = useState<EditorOffer | null>(null);
  const [saving, setSaving] = useState(false);
  const line = useParentLine<FromEditor, ToEditor>(windowLaunch().params, (message) => {
    if (message.type === 'offer') setOffer(message);
    else if (message.id !== id) return;
    else if (message.type === 'done') window.close();
    else setSaving(false);
  });
  useEffect(() => line.post({ type: 'ready' }), [line]);
  const title = editing ? 'Edit Event' : 'New Event';
  useWindowTitle(title);
  useEscapeCloses(!saving);

  const [draft, setDraft] = useState(initial);
  const isPublic = draft.target === NOSTR;
  const leavingNostr = editing?.kind === 'nostr' && !isPublic;
  const sources = offer?.sources ?? [];
  const local = sources.filter((s) => s.local);
  const nostr = sources.find((s) => s.id === NOSTR);
  const canPublish = offer?.canPublish ?? false;
  const nostrLists = offer?.nostrLists ?? [];
  const [invite, setInvite] = useState('');
  const [inviteError, setInviteError] = useState(false);
  const profiles = useProfiles(useMemo(() => draft.participants.map((p) => p.pubkey), [draft.participants]));
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));

  const startDay = startOfDay(draft.start);
  // An all-day event's end is the day after its last; the field shows the last.
  const endDay = draft.allDay ? addDays(startOfDay(draft.end), -1) : startOfDay(draft.end);
  const invalid = draft.allDay ? draft.end <= draft.start : draft.end < draft.start;

  const setAllDay = (allDay: boolean) => {
    if (allDay === draft.allDay) return;
    if (allDay) {
      const s = startOfDay(draft.start);
      const e = addDays(startOfDay(Math.max(draft.start, draft.end - 1)), 1);
      set({ allDay, start: s.getTime(), end: e.getTime() });
    } else {
      const s = withTime(startOfDay(draft.start), '09:00').getTime();
      set({ allDay, start: s, end: s + HOUR, tzid: TIME_ZONE });
    }
  };

  const setStartDate = (value: string) => {
    const d = parseIsoDate(value);
    if (!d) return;
    const length = draft.end - draft.start;
    const start = draft.allDay ? d.getTime() : withTime(d, timeInput(draft.start)).getTime();
    set({ start, end: start + length });
  };
  const setStartTime = (value: string) => {
    if (!value) return;
    const length = draft.end - draft.start;
    const start = withTime(startDay, value).getTime();
    set({ start, end: start + length });
  };
  const setEndDate = (value: string) => {
    const d = parseIsoDate(value);
    if (!d) return;
    set({ end: draft.allDay ? addDays(d, 1).getTime() : withTime(d, timeInput(draft.end)).getTime() });
  };
  const setEndTime = (value: string) => {
    if (value) set({ end: withTime(endDay, value).getTime() });
  };

  const addInvite = () => {
    const parts = invite.split(/[\s,]+/).filter(Boolean);
    const found = parts.map(pubkeyFrom);
    if (!parts.length) return;
    if (found.some((p) => !p)) {
      setInviteError(true);
      return;
    }
    const have = new Set(draft.participants.map((p) => p.pubkey));
    set({ participants: [...draft.participants, ...found.filter((p): p is Participant => !!p && !have.has(p.pubkey))] });
    setInvite('');
    setInviteError(false);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (invalid || saving || !line.connected) return;
    setSaving(true);
    line.post({
      type: 'save',
      id,
      draft: { ...draft, title: draft.title.trim() || 'New Event', tzid: draft.allDay ? undefined : TIME_ZONE, participants: isPublic ? draft.participants : [], calendar: isPublic ? draft.calendar : null },
    });
  };

  const zoneChanged = editing && !editing.allDay && editing.tzid && editing.tzid !== TIME_ZONE;

  return (
    <PanelWindow
      title={title}
      icon="/icons/apps/calendar.png"
      footer={
        <>
          <PanelButton onClick={() => window.close()} disabled={saving}>
            Cancel
          </PanelButton>
          <PanelButton type="submit" form="calendar-event" variant="primary" disabled={invalid || saving || !line.connected}>
            {saving && <Loader2 className="size-4.5 motion-safe:animate-spin" aria-hidden />}
            {isPublic && editing?.kind !== 'nostr' ? 'Publish Event' : editing ? 'Save' : 'Add Event'}
          </PanelButton>
        </>
      }
    >
      {!line.connected && <PanelNote>This window lost the Calendar window it was opened from. Close it and start the event again there.</PanelNote>}
      <form id="calendar-event" onSubmit={submit} className="contents">
        <PanelGroup label="Event">
          <PanelField id="event-title" label="Title">
            <Input id="event-title" autoFocus placeholder="New Event" value={draft.title} onChange={(e) => set({ title: e.target.value })} />
          </PanelField>
          <PanelField id="event-location" label="Location">
            <div className="relative">
              <MapPin className="pointer-events-none absolute top-1/2 left-3 size-4.5 -translate-y-1/2 text-muted-foreground" strokeWidth={1.75} aria-hidden />
              <Input
                id="event-location"
                placeholder="A place, or a video call link"
                value={draft.locations[0] ?? ''}
                onChange={(e) => set({ locations: [e.target.value, ...draft.locations.slice(1)] })}
                className="pl-9"
              />
            </div>
          </PanelField>
        </PanelGroup>

        <PanelGroup
          heading="When"
          note={
            invalid ? (
              <span className="text-destructive">It has to end after it starts.</span>
            ) : zoneChanged ? (
              <span className="flex items-center gap-1.5">
                <Globe className="size-3.5 shrink-0" aria-hidden /> Made in {editing.tzid?.replace(/_/g, ' ')}; saving puts it in {TIME_ZONE.replace(/_/g, ' ')}, at the same moment.
              </span>
            ) : undefined
          }
        >
          <PanelRow label="All day" htmlFor="event-all-day" className="min-h-12">
            <Switch id="event-all-day" checked={draft.allDay} onCheckedChange={setAllDay} />
          </PanelRow>
          <PanelRow label="Starts" className="min-h-12">
            <div className="flex flex-wrap justify-end gap-2">
              <input type="date" aria-label="Start date" required value={isoDate(startDay)} onChange={(e) => setStartDate(e.target.value)} className={dateField} />
              {!draft.allDay && <input type="time" aria-label="Start time" required step={300} value={timeInput(draft.start)} onChange={(e) => setStartTime(e.target.value)} className={cn(dateField, 'w-32')} />}
            </div>
          </PanelRow>
          <PanelRow label="Ends" className="min-h-12">
            <div className="flex flex-wrap justify-end gap-2">
              <input type="date" aria-label="End date" aria-invalid={invalid || undefined} required value={isoDate(endDay)} onChange={(e) => setEndDate(e.target.value)} className={dateField} />
              {!draft.allDay && <input type="time" aria-label="End time" aria-invalid={invalid || undefined} required step={300} value={timeInput(draft.end)} onChange={(e) => setEndTime(e.target.value)} className={cn(dateField, 'w-32')} />}
            </div>
          </PanelRow>
        </PanelGroup>

        <PanelGroup
          heading="Calendar"
          note={
            isPublic
              ? 'Shared on Nostr for anyone to find. Invite people by npub, and they can answer from any Nostr calendar app.'
              : leavingNostr
                ? 'Moving it here takes it off Nostr.'
                : undefined
          }
        >
          <PanelRow label="Calendar" htmlFor="event-calendar" className="min-h-12">
            <NativeSelect id="event-calendar" value={draft.target} onChange={(e) => set({ target: e.target.value })} className="w-56">
              {/* Until the Calendar window says which there are, the one it's in. */}
              {!offer && <option value={draft.target}>…</option>}
              {local.length > 0 && (
                <optgroup label="On this computer">
                  {local.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.title}
                    </option>
                  ))}
                </optgroup>
              )}
              {nostr && (
                <optgroup label="Public">
                  <option value={NOSTR} disabled={!canPublish}>
                    {canPublish ? 'Nostr (public)' : 'Nostr (public): sign in to use it'}
                  </option>
                </optgroup>
              )}
            </NativeSelect>
          </PanelRow>
          {isPublic && nostrLists.length > 0 && (
            <PanelRow label="Nostr list" htmlFor="event-nostr-list" className="min-h-12">
              <NativeSelect id="event-nostr-list" value={draft.calendar ?? ''} onChange={(e) => set({ calendar: e.target.value || null })} className="w-56">
                <option value="">None</option>
                {nostrLists.map((c) => (
                  <option key={c.coord} value={c.coord}>
                    {c.title}
                  </option>
                ))}
              </NativeSelect>
            </PanelRow>
          )}
        </PanelGroup>

        {isPublic && (
          <PanelGroup heading="People" note={inviteError ? <span className="text-destructive">That isn’t an npub or a public key.</span> : undefined}>
            <PanelField id="event-invite" label="Invite by npub">
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <UserPlus className="pointer-events-none absolute top-1/2 left-3 size-4.5 -translate-y-1/2 text-muted-foreground" strokeWidth={1.75} aria-hidden />
                  <Input
                    id="event-invite"
                    placeholder="npub1…"
                    value={invite}
                    aria-invalid={inviteError || undefined}
                    onChange={(e) => {
                      setInvite(e.target.value);
                      setInviteError(false);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addInvite();
                      }
                    }}
                    onBlur={() => invite.trim() && addInvite()}
                    className="pl-9"
                  />
                </div>
                <PanelButton onClick={addInvite} disabled={!invite.trim()}>
                  Add
                </PanelButton>
              </div>
            </PanelField>
            {draft.participants.length > 0 && (
              <ul className="flex flex-wrap gap-1.5 px-4 py-3" aria-label="Invited">
                {draft.participants.map((p) => (
                  <li key={p.pubkey} className="flex items-center gap-1.5 rounded-full bg-foreground/[0.06] py-0.5 pr-1 pl-0.5 text-sm">
                    <Avatar pubkey={p.pubkey} profile={profiles.get(p.pubkey)} className="size-6" />
                    <span className="max-w-40 truncate">{nameOf(p.pubkey, profiles.get(p.pubkey))}</span>
                    <button
                      type="button"
                      aria-label={`Don’t invite ${nameOf(p.pubkey, profiles.get(p.pubkey))}`}
                      onClick={() => set({ participants: draft.participants.filter((x) => x.pubkey !== p.pubkey) })}
                      className="grid size-5 place-items-center rounded-full text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
                    >
                      <X className="size-3" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </PanelGroup>
        )}

        <PanelGroup label="Notes">
          <PanelField id="event-notes" label="Notes">
            <Textarea id="event-notes" rows={4} value={draft.description} onChange={(e) => set({ description: e.target.value })} className="resize-y" />
          </PanelField>
        </PanelGroup>
      </form>
    </PanelWindow>
  );
}
