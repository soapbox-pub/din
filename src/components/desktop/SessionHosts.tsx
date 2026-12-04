import { BootScreenSync } from './BootScreenSync';
import { AssistantHost } from './AssistantHost';
import { SecurityOptions } from './SecurityOptions';
import { ScreenshotHost } from './ScreenshotHost';
import { ScreenRecordingHost } from './ScreenRecordingHost';
import { Announcer } from './Announcer';
import { SystemNotificationsHost } from './SystemNotificationsHost';
import { ShareSheetHost } from './ShareSheetHost';
import { MenuHost } from '@/components/desktop/MenuHost';
import { CursorEffectsLayer } from './CursorEffectsLayer';
import { DinDragOverlay } from './DinDragOverlay';
import { FilePickerBridgeHost } from './FilePickerBridgeHost';
import { BrowserExtensionHost } from './BrowserExtensionHost';
import { ExtensionPopupHost } from './ExtensionPopupHost';
import { PasskeyPrompt } from './PasskeyPrompt';
import { PasswordAutofillHost } from './PasswordAutofillHost';
import { NostrBridgeHost } from './NostrBridgeHost';
import { HighlightBridgeHost } from './HighlightBridgeHost';
import { PromptHost } from './PromptHost';
import { AdminPromptHost, PolkitPromptHost } from './AdminPrompt';
import { ProgramSignerHost } from './ProgramSignerPrompt';
import { ScreenSharePicker } from './ScreenShareHost';
import { EyeDropperHost } from './EyeDropperHost';
import { CommandHost } from './CommandHost';
import { UpdateNotifier } from './UpdateNotifier';
import { AirPlayPromptHost } from './AirPlayIndicator';
import { BluetoothPromptHost } from './BluetoothIndicator';
import { VolumesHost } from './VolumesHost';
import { PageFullscreenHost } from './PageFullscreenHost';
import { WindowSessionHost } from './WindowSessionHost';

/**
 * The session's hosts that draw with React (prompts, pickers, overlays) or
 * lean on React contexts no session service gets. SessionServices loads
 * this chunk and mounts it once Din's first frame has painted; it takes no
 * props, so nothing above re-renders it.
 */
export default function SessionHosts() {
  return (
    <>
      <FilePickerBridgeHost />
      <BrowserExtensionHost />
      <ExtensionPopupHost />
      <PasswordAutofillHost />
      <PasskeyPrompt />
      <NostrBridgeHost />
      <HighlightBridgeHost />
      <PromptHost />
      <AdminPromptHost />
      <PolkitPromptHost />
      <ProgramSignerHost />
      <ScreenSharePicker />
      <EyeDropperHost />
      <AssistantHost />
      <SecurityOptions />
      <ScreenshotHost />
      <ScreenRecordingHost />
      <CommandHost />
      <SystemNotificationsHost />
      <ShareSheetHost />
      <MenuHost />
      <CursorEffectsLayer />
      <DinDragOverlay />
      <UpdateNotifier />
      <AirPlayPromptHost />
      <BluetoothPromptHost />
      <VolumesHost />
      <PageFullscreenHost />
      <BootScreenSync />
      <WindowSessionHost />
      <Announcer />
    </>
  );
}
