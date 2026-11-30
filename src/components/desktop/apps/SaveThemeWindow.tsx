import { useId, useState, type KeyboardEvent } from 'react';
import { Loader2, Save } from 'lucide-react';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useOwnWindowHeader } from '@/contexts/WindowFrameContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import { useDesktopThemeEditor } from '@/hooks/useDesktopTheme';
import { useToast } from '@/hooks/useToast';
import { useThemeActions } from '@/hooks/useThemes';
import type { AppComponentProps } from '@/lib/apps';
import { isLocalBackground } from '@/lib/profileTheme';
import { THEME_DESCRIPTION_MAX, THEME_TITLE_MAX } from '@/lib/themeDefinition';
import { PanelButton, PanelField, PanelGroup, PanelNote, PanelWindow } from '@/shared/panelWindow';

/**
 * Settings → Themes → Save as Theme…, in a window of its own
 * (src/lib/themeWindows.ts): the custom theme worn, named and published on
 * Nostr (kind 36767), where anyone can find it and try it on. Saving closes
 * it; its `at` launch param starts it over.
 */
export function SaveThemeWindow({ windowId, params }: AppComponentProps) {
  useWindowTitle('Save as Theme');
  useOwnWindowHeader();
  return <SaveTheme key={String(params?.at)} windowId={windowId} />;
}

function SaveTheme({ windowId }: { windowId: string }) {
  const { close } = useWindowActions();
  const editor = useDesktopThemeEditor();
  const actions = useThemeActions();
  const { toast } = useToast();
  const formId = useId();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const theme = editor.theme;
  const uploads = !!theme?.background && isLocalBackground(theme.background.url);

  const save = async () => {
    const name = title.trim();
    if (!name || !theme || busy) return;
    setBusy(true);
    try {
      const published = await actions.publish({
        theme,
        title: name,
        description: description.trim() || undefined,
      });
      editor.apply(published.theme);
      toast({
        title: `${published.title} saved`,
        description: 'It’s in Your Themes, and others can find it in the App Store.',
      });
      close(windowId);
    } catch (error) {
      toast({
        title: 'Couldn’t save the theme',
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || busy || e.defaultPrevented) return;
    e.preventDefault();
    close(windowId);
  };

  return (
    <PanelWindow
      title="Save as Theme"
      icon="/icons/apps/settings.png"
      region={WindowDragRegion}
      controls={<WindowControls />}
      onKeyDown={onKeyDown}
      description={
        <>
          Your theme is published on Nostr under this name, where anyone can find it and try it on.
          {uploads && ' Its background picture is on this computer, so it will be uploaded to your Blossom servers first.'}
        </>
      }
      footer={
        <>
          <PanelButton disabled={busy} onClick={() => close(windowId)}>
            Cancel
          </PanelButton>
          <PanelButton type="submit" form={formId} variant="primary" disabled={busy || !title.trim() || !theme}>
            {busy ? <Loader2 className="size-4.5 animate-spin" aria-hidden /> : <Save className="size-4.5" strokeWidth={1.75} aria-hidden />}
            Save
          </PanelButton>
        </>
      }
    >
      {theme ? (
        <form
          id={formId}
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <PanelGroup label="Theme">
            <PanelField id={`${formId}-title`} label="Name">
              <Input id={`${formId}-title`} value={title} maxLength={THEME_TITLE_MAX} onChange={(e) => setTitle(e.target.value)} disabled={busy} autoFocus />
            </PanelField>
            <PanelField id={`${formId}-description`} label="Description" hint="Optional">
              <Textarea
                id={`${formId}-description`}
                value={description}
                maxLength={THEME_DESCRIPTION_MAX}
                onChange={(e) => setDescription(e.target.value)}
                disabled={busy}
                rows={3}
              />
            </PanelField>
          </PanelGroup>
        </form>
      ) : (
        <PanelNote>Wear a custom theme in Settings → Themes to save it.</PanelNote>
      )}
    </PanelWindow>
  );
}
