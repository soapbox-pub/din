import type { SessionService } from './context';

/** Every module in ./services/ (tests aside), loaded together by startSessionServices. */
export const services: SessionService[] = Object.values(
  import.meta.glob<SessionService>(['./services/*.ts', '!./services/*.test.ts'], { eager: true, import: 'default' }),
);
