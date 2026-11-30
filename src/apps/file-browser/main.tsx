import { startApp } from '@/sdk/start';
import { FileBrowser } from './FileBrowser';
import { filesChildWindow } from './files/childWindows';
import { CompressWindow } from './files/CompressWindow';
import { PropertiesWindow } from './files/PropertiesWindow';
import { ShortcutsWindow } from './files/ShortcutsWindow';
import { UploadWindow } from './files/UploadWindow';
import { uploadWindowFiles } from './files/upload';

void startApp(() => {
  const upload = uploadWindowFiles();
  if (upload) return <UploadWindow files={upload} />;
  const child = filesChildWindow();
  switch (child?.window) {
    case 'properties':
      return <PropertiesWindow dir={child.dir} names={child.names} />;
    case 'compress':
      return <CompressWindow dir={child.dir} names={child.names} />;
    case 'shortcuts':
      return <ShortcutsWindow />;
    default:
      return <FileBrowser />;
  }
});
