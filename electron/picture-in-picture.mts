import { MessageChannelMain } from 'electron';

export async function setTabPictureInPicture(contents: Electron.WebContents, exit: boolean): Promise<boolean> {
  for (const frame of contents.mainFrame.framesInSubtree) {
    if (contents.isDestroyed() || frame.detached) continue;
    const changed = await new Promise<boolean>((resolve) => {
      const { port1, port2 } = new MessageChannelMain();
      const done = (result: boolean) => {
        clearTimeout(timer);
        port1.close();
        resolve(result);
      };
      const timer = setTimeout(() => done(false), 500);
      port1.once('message', ({ data }) => done(data === true));
      port1.start();
      try {
        frame.postMessage('browser:picture-in-picture-command', exit, [port2]);
      } catch {
        port2.close();
        done(false);
      }
    });
    if (changed) return true;
  }
  return false;
}
