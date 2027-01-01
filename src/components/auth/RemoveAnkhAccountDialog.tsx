import { useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAnkhAccounts, useAnkhProfile } from '@/hooks/useAnkh';
import { describeAnkhError, type AnkhAccount } from '@/lib/ankh';

/** Delete an Ankh account's key from this computer: RemoveAccountDialog, for Ankh. */
export function RemoveAnkhAccountDialog({ account, onClose }: { account: AnkhAccount | null; onClose: () => void }) {
  return (
    <Dialog open={account !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md">{account && <RemoveForm account={account} onClose={onClose} />}</DialogContent>
    </Dialog>
  );
}

function RemoveForm({ account, onClose }: { account: AnkhAccount; onClose: () => void }) {
  const { state, remove } = useAnkhAccounts();
  const { name } = useAnkhProfile(account.identity);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState(false);
  const needsPassword = state?.password ?? true;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setRemoving(true);
    setError('');
    try {
      await remove(account.identity, password);
      onClose();
    } catch (e) {
      setError(describeAnkhError(e));
      setRemoving(false);
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Remove {name} from this computer?</DialogTitle>
        <DialogDescription>
          {account.whole
            ? 'This deletes the Ankh account’s secret key from this computer. Unless you have a backup of it, the account can’t be used again.'
            : 'This deletes this computer’s key for the Ankh account. The account’s secret isn’t here, so the account itself is safe.'}
        </DialogDescription>
      </DialogHeader>
      <form className="space-y-4" onSubmit={(e) => void submit(e)}>
        {needsPassword && (
          <div className="space-y-2">
            <Label htmlFor="remove-ankh-password">Computer password</Label>
            <Input
              id="remove-ankh-password"
              type="password"
              autoComplete="current-password"
              autoFocus
              value={password}
              aria-invalid={error ? true : undefined}
              onChange={(e) => {
                setPassword(e.target.value);
                setError('');
              }}
            />
          </div>
        )}
        {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="destructive" disabled={removing || (needsPassword && !password)}>
            {removing && <Loader2 className="animate-spin" aria-hidden />}
            Remove
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
