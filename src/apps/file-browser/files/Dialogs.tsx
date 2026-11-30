import { DialogButton, Overlay } from '@/shared/dialogs';

export { DialogButton, Overlay };

/** "Delete these for good?" and similar yes/no questions. */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  pending,
  onConfirm,
  onCancel,
}: {
  title: string;
  message?: string;
  confirmLabel: string;
  pending?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Overlay label={title} onClose={onCancel}>
      <div className="p-4">
        <p className="text-sm font-medium text-foreground">{title}</p>
        {message && <p className="mt-1 text-sm text-muted-foreground">{message}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <DialogButton onClick={onCancel} disabled={pending} autoFocus>
            Cancel
          </DialogButton>
          <DialogButton variant="destructive" onClick={onConfirm} disabled={pending}>
            {pending ? 'Working…' : confirmLabel}
          </DialogButton>
        </div>
      </div>
    </Overlay>
  );
}
