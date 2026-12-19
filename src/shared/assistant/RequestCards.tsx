import { type ComponentProps, useEffect, useId, useRef, useState } from 'react';
import { z } from 'zod';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  KeyRound,
  Loader2,
  MessageCircleQuestion,
  ShieldQuestion,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useAnswerPassword, useApprovePassword, useReplyForm, useReplyPermission } from '@/hooks/useAssistant';
import {
  cleanAssistantError,
  describePermission,
  type ApprovalDecision,
  fieldVisible,
  type FormField,
  type FormInfo,
  type FormValue,
  type PasswordRequest,
  type PermissionDecision,
  type PermissionRequest,
} from '@/lib/assistant';
import { formDraftStorageKey } from '@/lib/assistantTabs';
import { cn } from '@/lib/utils';
import { useAssistantHost } from '@/shared/assistant/host';

/** The agent asking before it does something its rules say to ask about. */
export function PermissionCard({ request, className }: { request: PermissionRequest; className?: string }) {
  const reply = useReplyPermission();
  const { notify } = useAssistantHost();
  const [picked, setPicked] = useState<PermissionDecision | null>(null);
  const { title } = describePermission(request);
  const save = request.save ?? [];

  const answer = (decision: PermissionDecision) => {
    setPicked(decision);
    reply.mutate(
      { request, decision },
      {
        onError: (error) => {
          setPicked(null);
          notify({ title: 'Couldn’t answer', description: cleanAssistantError(error), destructive: true });
        },
      },
    );
  };

  return (
    <section
      aria-label="Permission request"
      className={cn('rounded-xl bg-selected p-4', className)}
    >
      <div className="flex items-start gap-3">
        <ShieldQuestion className="mt-0.5 size-5 shrink-0 text-ink-accent" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="font-medium text-foreground">Allow the assistant to {title.toLowerCase()}?</p>
          {request.message && <p className="mt-1 text-sm text-muted-foreground">{request.message}</p>}
          {request.resources.length > 0 && (
            <ul className="mt-2 max-h-32 space-y-1 overflow-y-auto">
              {request.resources.map((resource) => (
                <li key={resource} className="break-all rounded-md bg-muted/60 px-2 py-1 font-mono text-xs text-foreground">
                  {resource}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={reply.isPending} onClick={() => answer('reject')}>
          {picked === 'reject' && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          Deny
        </Button>
        {save.length > 0 && (
          <Button
            variant="outline"
            size="sm"
            disabled={reply.isPending}
            onClick={() => answer('always')}
            title={`Always allow ${save.join(', ')}`}
          >
            {picked === 'always' && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
            Always allow
          </Button>
        )}
        <Button size="sm" disabled={reply.isPending} onClick={() => answer('once')} autoFocus>
          {picked === 'once' && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          Allow
        </Button>
      </div>
    </section>
  );
}

interface PasswordCardProps {
  request: PasswordRequest;
  focusKey?: number;
  onFocused?: () => void;
  className?: string;
}

/**
 * A command of the agent's run with sudo, waiting on the user's approval or
 * the computer's password. It doesn't take the keyboard when it appears;
 * `focusKey` changing (opening it from its notification) moves focus to it,
 * and `onFocused` says so.
 */
export function PasswordCard(props: PasswordCardProps) {
  return props.request.approve ? <ApprovalCard {...props} /> : <PasswordEntryCard {...props} />;
}

/** What the command is for: in words for one of Din's own, else the command as typed. */
function PasswordRequestSummary({ request }: { request: PasswordRequest }) {
  if (request.action) {
    return (
      <>
        <p className="font-medium text-foreground">The assistant wants to {request.action}</p>
        {request.detail && <p className="text-sm text-muted-foreground">{request.detail}</p>}
      </>
    );
  }
  return (
    <>
      <p className="font-medium text-foreground">The assistant wants to run this as administrator</p>
      <p className="max-h-32 overflow-y-auto break-all rounded-md bg-muted/60 px-2 py-1 font-mono text-xs text-foreground">
        {request.command}
      </p>
    </>
  );
}

function ApprovalCard({ request, focusKey, onFocused, className }: PasswordCardProps) {
  const approve = useApprovePassword();
  const { notify } = useAssistantHost();
  const [picked, setPicked] = useState<ApprovalDecision | null>(null);
  const card = useRef<HTMLElement>(null);

  const focused = useRef(onFocused);
  useEffect(() => {
    focused.current = onFocused;
  });
  useEffect(() => {
    if (!focusKey) return;
    card.current?.focus();
    focused.current?.();
  }, [focusKey]);

  const send = (decision: ApprovalDecision) => {
    setPicked(decision);
    approve.mutate(
      { request, decision },
      {
        onError: (error) => {
          setPicked(null);
          notify({ title: 'Couldn’t answer', description: cleanAssistantError(error), destructive: true });
        },
      },
    );
  };

  return (
    <section
      ref={card}
      tabIndex={-1}
      aria-label="Administrator request"
      className={cn('rounded-xl bg-selected p-4 outline-none', className)}
    >
      <div className="flex items-start gap-3">
        <ShieldQuestion className="mt-0.5 size-5 shrink-0 text-ink-accent" aria-hidden />
        <div className="min-w-0 flex-1 space-y-2">
          <PasswordRequestSummary request={request} />
        </div>
      </div>
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={approve.isPending} onClick={() => send('reject')}>
          {picked === 'reject' && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          Deny
        </Button>
        <Button variant="outline" size="sm" disabled={approve.isPending} onClick={() => send('conversation')}>
          {picked === 'conversation' && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          Allow for this conversation
        </Button>
        <Button size="sm" disabled={approve.isPending} onClick={() => send('once')}>
          {picked === 'once' && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          Allow
        </Button>
      </div>
    </section>
  );
}

function PasswordEntryCard({ request, focusKey, onFocused, className }: PasswordCardProps) {
  const answer = useAnswerPassword();
  const { notify } = useAssistantHost();
  const [password, setPassword] = useState('');
  const [wrong, setWrong] = useState(false);
  const [picked, setPicked] = useState<'cancel' | 'once' | 'conversation' | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();

  const focused = useRef(onFocused);
  useEffect(() => {
    focused.current = onFocused;
  });
  useEffect(() => {
    if (!focusKey) return;
    input.current?.focus();
    focused.current?.();
  }, [focusKey]);

  const send = (value: string | null, remember = false) => {
    setPicked(value === null ? 'cancel' : remember ? 'conversation' : 'once');
    answer.mutate(
      { request, password: value, remember },
      {
        onSuccess: ({ ok }) => {
          if (ok) return;
          setWrong(true);
          setPassword('');
          input.current?.focus();
        },
        onError: (error) => notify({ title: 'Couldn’t answer', description: cleanAssistantError(error), destructive: true }),
      },
    );
  };

  return (
    <section
      aria-label="Password request"
      className={cn('rounded-xl bg-selected p-4', className)}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (password && !answer.isPending) send(password);
        }}
      >
        <div className="flex items-start gap-3">
          <KeyRound className="mt-0.5 size-5 shrink-0 text-ink-accent" aria-hidden />
          <div className="min-w-0 flex-1 space-y-2">
            <PasswordRequestSummary request={request} />
            <Label htmlFor={id} className="sr-only">
              Password
            </Label>
            <Input
              ref={input}
              id={id}
              type="password"
              autoComplete="current-password"
              placeholder="Password"
              value={password}
              aria-invalid={wrong || undefined}
              aria-describedby={wrong ? `${id}-error` : undefined}
              onChange={(e) => {
                setPassword(e.target.value);
                setWrong(false);
              }}
            />
            {wrong && (
              <p id={`${id}-error`} className="text-sm text-destructive" role="alert">
                That password isn’t right.
              </p>
            )}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={answer.isPending} onClick={() => send(null)}>
            {answer.isPending && picked === 'cancel' && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
            Cancel
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!password || answer.isPending}
            onClick={() => send(password, true)}
          >
            {answer.isPending && picked === 'conversation' && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
            Allow for this conversation
          </Button>
          <Button type="submit" size="sm" disabled={!password || answer.isPending}>
            {answer.isPending && picked === 'once' && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
            Allow
          </Button>
        </div>
      </form>
    </section>
  );
}

function initialAnswers(fields: FormField[]): Record<string, FormValue | undefined> {
  const answers: Record<string, FormValue | undefined> = {};
  for (const field of fields) {
    if (field.type === 'external') continue;
    if (field.default !== undefined) answers[field.key] = field.default;
    else if (field.type === 'boolean') answers[field.key] = false;
    else if (field.type === 'multiselect') answers[field.key] = [];
  }
  return answers;
}

const formDraftSchema = z.object({
  answers: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])),
  step: z.number().int().nonnegative(),
});

/**
 * A form's answers and where the user is in it, kept in localStorage like
 * the composer's draft so they outlast switching tabs and a restart. Sending
 * or dismissing the form forgets them.
 */
function useFormDraft(form: FormInfo) {
  const storageKey = formDraftStorageKey(form.id);
  const [draft, setDraft] = useState(() => {
    const answers = initialAnswers(form.fields);
    try {
      const raw = localStorage.getItem(storageKey);
      const parsed = raw ? formDraftSchema.safeParse(JSON.parse(raw)) : null;
      if (parsed?.success) return { answers: { ...answers, ...parsed.data.answers }, step: parsed.data.step };
    } catch {
      // Unreadable: start over.
    }
    return { answers, step: 0 };
  });
  const untouched = useRef(draft);
  useEffect(() => {
    if (draft === untouched.current) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify(draft));
    } catch {
      // Full or unavailable: the form still works, just without keeping the answers.
    }
  }, [storageKey, draft]);
  const forget = () => {
    try {
      localStorage.removeItem(storageKey);
    } catch {
      // Nothing to forget.
    }
  };
  return [draft, setDraft, forget] as const;
}

function isEmpty(value: FormValue | undefined): boolean {
  return value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
}

function isMissing(field: FormField, answers: Record<string, FormValue | undefined>): boolean {
  return field.type !== 'external' && field.required === true && isEmpty(answers[field.key]);
}

/**
 * A question the agent asked, as a form to fill in. Several questions are
 * asked one at a time, with Back and Next, so a long form never outgrows the
 * window it's shown in.
 */
export function FormCard({
  form,
  className,
  onExpand,
}: {
  form: FormInfo;
  className?: string;
  /**
   * Given where the card folds as the user reads back up the conversation
   * (Assistant.tsx): over its foot it draws one line, about the composer's
   * height, with what it asks and a way back to it. An ancestor
   * `group/fold` sets how far it's folded (`--fold`, 0 open to 1 folded)
   * and `data-fold` (`open`, `between`, `folded`), and the form fades into
   * that line; its answers so far are kept.
   */
  onExpand?: () => void;
}) {
  const reply = useReplyForm();
  const { notify } = useAssistantHost();
  const [{ answers, step }, setDraft, forgetDraft] = useFormDraft(form);
  const stepRef = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
  const visible = form.fields.filter((field) => fieldVisible(field, answers));
  const missing = visible.some((field) => isMissing(field, answers));
  const paged = visible.length > 1;
  const index = Math.min(step, visible.length - 1);
  const current = visible[index];
  const last = index >= visible.length - 1;
  const currentMissing = current !== undefined && isMissing(current, answers);

  // The step's controls unmount when it changes, so keep focus in the card.
  useEffect(() => {
    if (moved.current) stepRef.current?.focus();
  }, [index]);

  const go = (to: number) => {
    moved.current = true;
    const step = Math.max(0, Math.min(to, visible.length - 1));
    setDraft((current) => ({ ...current, step }));
  };

  const set = (key: string, value: FormValue | undefined) =>
    setDraft((current) => ({ ...current, answers: { ...current.answers, [key]: value } }));

  const send = (answer: Record<string, FormValue> | null) =>
    reply.mutate(
      { form, answer },
      {
        onSuccess: forgetDraft,
        onError: (error) =>
          notify({ title: 'Couldn’t answer', description: cleanAssistantError(error), destructive: true }),
      },
    );

  const submit = () => {
    const answer: Record<string, FormValue> = {};
    for (const field of visible) {
      const value = answers[field.key];
      if (field.type !== 'external' && !isEmpty(value) && value !== undefined) answer[field.key] = value;
    }
    send(answer);
  };

  const asks = current ? current.description || current.title || form.title : form.title;
  const summary = onExpand && (
    <button
      type="button"
      onClick={onExpand}
      aria-expanded={false}
      title="Show the question"
      style={{ opacity: 'clamp(0, calc((var(--fold, 0) - 0.7) / 0.25), 1)' }}
      className="pointer-events-none invisible absolute inset-x-0 bottom-0 flex h-14 items-center gap-3 rounded-xl px-4 text-left transition-colors hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 group-data-[fold=between]/fold:visible group-data-[fold=folded]/fold:pointer-events-auto group-data-[fold=folded]/fold:visible"
    >
      <MessageCircleQuestion className="size-5 shrink-0 text-ink-accent" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-foreground">
          {paged && current?.title ? current.title : form.title}
        </span>
        <span className="block truncate text-xs text-muted-foreground">{asks}</span>
      </span>
      {paged && (
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {index + 1} of {visible.length}
        </span>
      )}
      <ChevronUp className="size-4.5 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );

  return (
    <section aria-label={form.title} className={cn('relative rounded-xl bg-selected', className)}>
      {summary}
      <form
        className="p-4 group-data-[fold=folded]/fold:invisible"
        style={onExpand ? { opacity: 'clamp(0, calc((0.7 - var(--fold, 0)) / 0.35), 1)' } : undefined}
        onSubmit={(event) => {
          event.preventDefault();
          if (!last) {
            if (!currentMissing) go(index + 1);
          } else if (missing) {
            go(visible.findIndex((field) => isMissing(field, answers)));
          } else {
            submit();
          }
        }}
      >
        <div className="flex items-start gap-3">
          <MessageCircleQuestion className="mt-0.5 size-5 shrink-0 text-ink-accent" aria-hidden />
          <div className="min-w-0 flex-1 space-y-4">
            <div className="flex items-baseline justify-between gap-3">
              <p className="font-medium text-foreground">{form.title}</p>
              {paged && (
                <p className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {index + 1} of {visible.length}
                </p>
              )}
            </div>
            {paged && (
              <nav aria-label="Questions" className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1">
                {visible.map((field, i) => {
                  const done = field.type !== 'external' && !isEmpty(answers[field.key]);
                  return (
                    <button
                      key={field.key}
                      type="button"
                      aria-current={i === index ? 'step' : undefined}
                      onClick={() => go(i)}
                      className={cn(
                        'flex max-w-40 shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        i === index
                          ? 'bg-pigment text-primary-foreground clay-pigment'
                          : 'bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground',
                      )}
                    >
                      {done && <Check className="size-3 shrink-0" aria-label="Answered" />}
                      <span className="truncate">{field.title || field.key}</span>
                    </button>
                  );
                })}
              </nav>
            )}
            {current && (
              <div ref={stepRef} tabIndex={-1} data-form-step className="outline-none">
                <FormFieldInput
                  key={current.key}
                  field={current}
                  value={answers[current.key]}
                  onChange={(v) => set(current.key, v)}
                  onPick={paged && !last ? () => go(index + 1) : undefined}
                />
              </div>
            )}
          </div>
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={reply.isPending} onClick={() => send(null)}>
            Dismiss
          </Button>
          {paged && index > 0 && (
            <Button type="button" variant="outline" size="sm" disabled={reply.isPending} onClick={() => go(index - 1)}>
              <ChevronLeft className="size-3.5" aria-hidden />
              Back
            </Button>
          )}
          {last ? (
            <Button type="submit" size="sm" disabled={reply.isPending || (paged ? currentMissing : missing)}>
              {reply.isPending && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              Answer
            </Button>
          ) : (
            <Button type="submit" size="sm" disabled={currentMissing}>
              Next
              <ChevronRight className="size-3.5" aria-hidden />
            </Button>
          )}
        </div>
      </form>
    </section>
  );
}

function FormFieldInput({
  field,
  value,
  onChange,
  onPick,
}: {
  field: FormField;
  value: FormValue | undefined;
  onChange: (value: FormValue | undefined) => void;
  /** Called after one of a single-choice field's own options is chosen. */
  onPick?: () => void;
}) {
  const id = useId();
  const { openUrl } = useAssistantHost();
  const pointer = useRef(false);
  // Whether "Something else" is chosen is the user's choice, not what their
  // text happens to say: typing "Go ahead, but…" passes through "Go ahead",
  // and that mustn't pick the option of that name out from under them.
  const [otherChosen, setOtherChosen] = useState(
    () =>
      field.type === 'string' &&
      !!field.custom &&
      typeof value === 'string' &&
      !(field.options ?? []).some((o) => o.value === value),
  );
  const label = field.title || field.key;
  const description = field.description && (
    <p id={`${id}-description`} className="text-xs text-muted-foreground">
      {field.description}
    </p>
  );

  if (field.type === 'external') {
    return (
      <div className="space-y-1.5">
        <p className="text-sm font-medium">{label}</p>
        {description}
        <Button type="button" variant="outline" size="sm" onClick={() => openUrl(field.url)}>
          <ExternalLink className="size-3.5" aria-hidden /> Open
        </Button>
      </div>
    );
  }

  if (field.type === 'boolean') {
    return (
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <Label htmlFor={id}>{label}</Label>
          {description}
        </div>
        <Switch id={id} checked={value === true} onCheckedChange={onChange} />
      </div>
    );
  }

  if (field.type === 'multiselect') {
    const selected = Array.isArray(value) ? value : [];
    const toggle = (option: string, on: boolean) =>
      onChange(on ? [...selected, option] : selected.filter((v) => v !== option));
    return (
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">{label}</legend>
        {description}
        {field.options.map((option) => (
          <label key={option.value} className="flex cursor-pointer items-start gap-2 text-sm">
            <Checkbox
              checked={selected.includes(option.value)}
              onCheckedChange={(on) => toggle(option.value, on === true)}
              disabled={!selected.includes(option.value) && field.maxItems !== undefined && selected.length >= field.maxItems}
              className="mt-0.5"
            />
            <span>
              {option.label}
              {option.description && <span className="block text-xs text-muted-foreground">{option.description}</span>}
            </span>
          </label>
        ))}
      </fieldset>
    );
  }

  if (field.type === 'string' && field.options && field.options.length > 0) {
    const other = !!field.custom && otherChosen;
    return (
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">{label}</legend>
        {description}
        <RadioGroup
          value={other ? '__other' : typeof value === 'string' ? value : ''}
          onValueChange={(v) => {
            setOtherChosen(v === '__other');
            onChange(v === '__other' ? '' : v);
            if (v !== '__other' && pointer.current) onPick?.();
          }}
          // Only a click moves on: arrow keys select each option they pass.
          onPointerDown={() => (pointer.current = true)}
          onKeyDown={() => (pointer.current = false)}
        >
          {field.options.map((option) => (
            <label key={option.value} className="flex cursor-pointer items-start gap-2 text-sm">
              <RadioGroupItem value={option.value} className="mt-0.5" />
              <span>
                {option.label}
                {option.description && <span className="block text-xs text-muted-foreground">{option.description}</span>}
              </span>
            </label>
          ))}
          {field.custom && (
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <RadioGroupItem value="__other" />
              <span>Something else</span>
            </label>
          )}
        </RadioGroup>
        {other && (
          <GrowingInput
            aria-label={`${label}: something else`}
            value={typeof value === 'string' ? value : ''}
            onChange={(e) => onChange(e.target.value)}
            autoFocus
          />
        )}
      </fieldset>
    );
  }

  const labelled = (
    <Label htmlFor={id}>
      {label}
      {field.required && <span className="text-destructive"> *</span>}
    </Label>
  );
  const describedBy = field.description ? `${id}-description` : undefined;

  if (field.type === 'string') {
    return (
      <div className="space-y-1.5">
        {labelled}
        {description}
        <GrowingInput
          id={id}
          placeholder={field.placeholder}
          value={typeof value === 'string' ? value : ''}
          aria-describedby={describedBy}
          onChange={(event) => onChange(event.target.value)}
        />
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {labelled}
      {description}
      <Input
        id={id}
        type="number"
        step={field.type === 'integer' ? 1 : undefined}
        min={field.minimum}
        max={field.maximum}
        value={value === undefined ? '' : String(value)}
        aria-describedby={describedBy}
        onChange={(event) => {
          const raw = event.target.value;
          onChange(raw === '' ? undefined : Number(raw));
        }}
      />
    </div>
  );
}

/**
 * A text answer: one line to start with, growing as it's written, like the
 * composer. Enter goes on as it would in a one-line field, and Shift+Enter
 * starts a new line.
 */
function GrowingInput({ className, onKeyDown, ...props }: ComponentProps<'textarea'>) {
  return (
    <Textarea
      rows={1}
      className={cn('max-h-60 min-h-9 resize-none py-1.5 wrap-anywhere', className)}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }
      }}
      {...props}
    />
  );
}
