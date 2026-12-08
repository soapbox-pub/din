// @ts-check
/* global document, HTMLVideoElement, window */
const { ipcRenderer, webFrame } = require('electron');
const PRELOAD_WORLD = 999;

// Keep the video from the trusted click in this frame, including iframe
// players. Context-menu coordinates in main are relative to the whole guest.
/** @type {HTMLVideoElement | undefined} */
let video;
window.addEventListener('contextmenu', (event) => {
  if (!event.isTrusted) return;
  video = event.composedPath().find((node) => node instanceof HTMLVideoElement);
}, true);

/**
 * @param {HTMLVideoElement | undefined} target
 * @param {boolean} exit
 * @returns {Promise<boolean>}
 */
async function setPictureInPicture(target, exit) {
  if (!target?.isConnected) return false;
  if (exit) {
    if (document.pictureInPictureElement !== target) return false;
    return document.exitPictureInPicture().then(() => true, () => false);
  }
  if (document.pictureInPictureElement === target) return true;
  if (pipWorld.dinEnterPictureInPicture) return false;
  // Keep the element and the API call out of the page's JS world.
  return new Promise((resolve) => {
    const enter = () => {
      delete pipWorld.dinEnterPictureInPicture;
      void target.requestPictureInPicture().then(() => resolve(true), () => resolve(false));
    };
    pipWorld.dinEnterPictureInPicture = enter;
    void webFrame.executeJavaScriptInIsolatedWorld(PRELOAD_WORLD, [{
      code: 'void globalThis.dinEnterPictureInPicture?.()',
    }], true).then(() => {
      // Execution finished without calling enter (e.g. navigation).
      if (pipWorld.dinEnterPictureInPicture === enter) {
        delete pipWorld.dinEnterPictureInPicture;
        resolve(false);
      }
    }, () => {
      if (pipWorld.dinEnterPictureInPicture === enter) delete pipWorld.dinEnterPictureInPicture;
      resolve(false);
    });
  });
}

ipcRenderer.on('browser:picture-in-picture', (_event, exit, src) => {
  const target = video;
  video = undefined;
  if (target?.currentSrc === src) void setPictureInPicture(target, exit);
});

ipcRenderer.on('browser:picture-in-picture-command', (event, exit) => {
  const port = event.ports[0];
  if (!port) return;
  const target = exit
    ? document.pictureInPictureElement
    : Array.from(document.querySelectorAll('video')).find((video) =>
      !video.paused && !video.disablePictureInPicture && video.videoWidth > 0);
  void setPictureInPicture(target instanceof HTMLVideoElement ? target : undefined, exit).then((ok) => {
    port.postMessage(ok);
    port.close();
  });
});

/** @type {typeof globalThis & { dinEnterPictureInPicture?: () => void }} */
const pipWorld = globalThis;
