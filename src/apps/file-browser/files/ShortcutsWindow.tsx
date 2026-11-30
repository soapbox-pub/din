import { useWindowTitle } from '@/sdk/react';
import { PanelButton, PanelGroup, PanelRow, PanelWindow } from '@/shared/panelWindow';
import { useEscapeCloses } from '@/shared/useEscapeCloses';

const GROUPS: { heading: string; shortcuts: [string, string][] }[] = [
  {
    heading: 'Opening and Moving Around',
    shortcuts: [
      ['Open', 'Enter · double-click'],
      ['Quick Look', 'Space'],
      ['Go up', 'Backspace · Alt+↑'],
      ['Back / forward', 'Alt+← / Alt+→'],
      ['Home folder', 'Alt+Home'],
      ['Type a location', 'Ctrl+L'],
      ['Search this folder and subfolders', 'Start typing · Ctrl+F'],
    ],
  },
  {
    heading: 'Files and Folders',
    shortcuts: [
      ['Select all', 'Ctrl+A'],
      ['Copy / cut / paste', 'Ctrl+C / Ctrl+X / Ctrl+V'],
      ['Undo', 'Ctrl+Z'],
      ['Rename', 'F2'],
      ['Move to Trash', 'Delete'],
      ['Delete permanently', 'Shift+Delete'],
      ['New folder', 'Ctrl+Shift+N'],
      ['Properties', 'Alt+Enter'],
      ['Add to Favorites', 'Ctrl+D'],
    ],
  },
  {
    heading: 'View',
    shortcuts: [
      ['Show hidden files', 'Ctrl+H'],
      ['List / grid view', 'Ctrl+1 / Ctrl+2'],
      ['Bigger / smaller icons', 'Ctrl+= / Ctrl+-'],
      ['Show sidebar', 'F9'],
      ['Refresh', 'F5 · Ctrl+R'],
    ],
  },
  {
    heading: 'Tabs and Windows',
    shortcuts: [
      ['New tab / window', 'Ctrl+T / Ctrl+N'],
      ['Close tab', 'Ctrl+W'],
      ['Next / previous tab', 'Ctrl+Tab / Ctrl+Shift+Tab'],
    ],
  },
];

/** Files' keyboard shortcuts, in a window of its own to keep open beside it (`{ window: 'shortcuts' }`). */
export function ShortcutsWindow() {
  useWindowTitle('Files Keyboard Shortcuts');
  useEscapeCloses();
  return (
    <PanelWindow
      title="Keyboard Shortcuts"
      icon="/icons/apps/file-browser.png"
      footer={
        <PanelButton variant="primary" onClick={() => window.close()} autoFocus>
          Done
        </PanelButton>
      }
    >
      {GROUPS.map((group) => (
        <PanelGroup key={group.heading} heading={group.heading}>
          {group.shortcuts.map(([what, keys]) => (
            <PanelRow key={what} label={what} className="min-h-10 py-2">
              <kbd className="shrink-0 text-right font-mono text-xs text-muted-foreground">{keys}</kbd>
            </PanelRow>
          ))}
        </PanelGroup>
      ))}
    </PanelWindow>
  );
}
