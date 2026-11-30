import { startApp } from '@/sdk/start';
import { windowLaunch } from '@/shared/launch';
import { Calendar } from './Calendar';
import { EventEditorWindow } from './calendar/EventEditor';
import { eventWindowOf } from './calendar/eventWindow';

void startApp(() => {
  // A new event, or one being changed, in a window of its own.
  const event = eventWindowOf(windowLaunch().params);
  return event ? <EventEditorWindow id={event.id} initial={event.draft} editing={event.editing} /> : <Calendar />;
});
