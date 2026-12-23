// @ts-check
// Preload of the page that shows one native window while it's shared
// (electron/window-mirror.mts): draws the window's buffers, shared textures,
// into a canvas that fills the page, as the desktop's preload does into the
// window's own canvas.
//
// Stays plain CommonJS (.cjs): sandboxed preloads run through Electron's own
// loader, which does not support ESM or TypeScript - typed via JSDoc instead.

const { ipcRenderer, sharedTexture } = require('electron');

/** @type {Map<number, Electron.SharedTextureImported>} buffer id -> texture */
const textures = new Map();
/** @type {HTMLCanvasElement | null} */
let canvas = null;
/** What the window is showing now. */
let showing = { buffer: -1, width: 0, height: 0 };

function draw() {
  const texture = textures.get(showing.buffer);
  if (!texture || !document.body) return;
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;object-fit:contain';
    document.documentElement.style.background = '#000';
    document.body.append(canvas);
  }
  if (canvas.width !== showing.width) canvas.width = showing.width;
  if (canvas.height !== showing.height) canvas.height = showing.height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) return;
  const frame = texture.getVideoFrame();
  try {
    // An app's own buffer may have padding where alpha would be.
    context.globalCompositeOperation = 'copy';
    context.drawImage(frame, 0, 0);
  } finally {
    frame.close();
  }
}

sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture }, buffer) => {
  textures.set(buffer, importedSharedTexture);
  // A present can beat its buffer here.
  if (showing.buffer === buffer) draw();
});

ipcRenderer.on('window-mirror:present', (_event, buffer, width, height) => {
  showing = { buffer, width, height };
  draw();
});

ipcRenderer.on('window-mirror:drop', (_event, buffer) => {
  textures.get(buffer)?.release();
  textures.delete(buffer);
});
