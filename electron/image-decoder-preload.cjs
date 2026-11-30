// Preload for the image decoder's sandboxed window (image-decoder.mts): its
// one channel to the main process. The page is handed jobs (bytes or a URL
// to decode) and hands back pixels or an error; there's nothing else here
// for it to reach.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('imageDecoderHost', {
  /** @param {(job: unknown) => void} callback */
  onJob: (callback) => {
    ipcRenderer.on('image-decoder:job', (_event, job) => callback(job));
  },
  /** @param {unknown} outcome */
  done: (outcome) => ipcRenderer.send('image-decoder:done', outcome),
});
