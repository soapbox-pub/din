/** pdf.js's worker code, imported to run in the frame's own thread (main.tsx). */
declare module 'pdfjs-dist/build/pdf.worker.min.mjs' {
  export const WorkerMessageHandler: unknown;
}
