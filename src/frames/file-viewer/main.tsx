/**
 * The file viewer's frame (src/shared/IsolatedFileView.tsx frames it): a
 * picture, a video, a song, a PDF or a 3D model, decoded here, in a
 * sandboxed opaque origin with a process of its own and no window.din, so
 * a file built to break a decoder reaches nothing of the app showing it.
 * It hears only the window that framed it.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { Viewer } from './Viewer';
import '@fontsource-variable/inter/index.css';
import '@/sdk/app.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <Viewer />
    </ErrorBoundary>
  </StrictMode>,
);
