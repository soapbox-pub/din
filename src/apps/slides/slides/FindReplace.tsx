import { useState } from 'react';
import { FIELD } from '@/shared/office/accent';
import { Field, OfficeButton, OfficeDialog } from '@/shared/office/chrome';

/** What Find and Replace looks for. */
export interface FindQuery {
  q: string;
  matchCase: boolean;
}

/** Find and Replace's answer: what to say, now or once the presentation answers. */
type Answer = string | null | Promise<string | null>;

/** Home > Find and Replace: text in the slides' shapes, found one at a time or replaced. */
export function FindReplaceDialog({
  initialFind,
  initialMode,
  onFind,
  onReplace,
  onReplaceAll,
  onClose,
}: {
  initialFind: string;
  initialMode: 'find' | 'replace';
  onFind: (f: FindQuery) => Answer;
  onReplace: (f: FindQuery, r: string) => Answer;
  onReplaceAll: (f: FindQuery, r: string) => Answer;
  onClose: () => void;
}) {
  const [mode, setMode] = useState(initialMode);
  const [q, setQ] = useState(initialFind);
  const [r, setR] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const say = (answer: Answer) => void Promise.resolve(answer).then(setMessage);
  const find = () => q && say(onFind({ q, matchCase }));
  return (
    <OfficeDialog
      title={mode === 'find' ? 'Find' : 'Replace'}
      onCancel={onClose}
      width={420}
      footer={
        <>
          <OfficeButton primary onClick={find}>
            Find Next
          </OfficeButton>
          {mode === 'replace' && <OfficeButton onClick={() => q && say(onReplace({ q, matchCase }, r))}>Replace</OfficeButton>}
          {mode === 'replace' && <OfficeButton onClick={() => q && say(onReplaceAll({ q, matchCase }, r))}>Replace All</OfficeButton>}
          {mode === 'find' && <OfficeButton onClick={() => setMode('replace')}>Replace…</OfficeButton>}
          <OfficeButton onClick={onClose}>Close</OfficeButton>
        </>
      }
    >
      <div className="space-y-2">
        <Field label="Find what:">
          <input
            autoFocus
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setMessage(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                find();
              }
            }}
            className={`${FIELD} w-64`}
          />
        </Field>
        {mode === 'replace' && (
          <Field label="Replace with:">
            <input value={r} onChange={(e) => setR(e.target.value)} className={`${FIELD} w-64`} />
          </Field>
        )}
        <label className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" checked={matchCase} onChange={(e) => setMatchCase(e.target.checked)} className="accent-[#c43e1c]" /> Match case
        </label>
        <p role="status" className="min-h-5 text-[12.5px] text-[#424242]">
          {message}
        </p>
      </div>
    </OfficeDialog>
  );
}
