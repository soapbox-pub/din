import type { SessionService } from './context';

/** Every module in ./services/ (tests aside), by its file's name, loaded together by startSessionServices. */
export const services: { name: string; start: SessionService }[] = Object.entries(
  import.meta.glob<SessionService>(['./services/*.ts', '!./services/*.test.ts'], { eager: true, import: 'default' }),
).map(([file, start]) => ({ name: file.replace(/^.*\/|\.ts$/g, ''), start }));
