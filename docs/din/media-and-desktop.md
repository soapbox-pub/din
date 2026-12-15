# Media, the desktop and dictation

> **Status: in place.**

## What's playing: the Media Session API

An app that plays sound or video tells Din what's playing with the web's
Media Session, and hears Din's media controls (the volume menu's) and the
media keys through its action handlers, as a page in a browser does. No
permission: web pages in the Web Browser are heard the same way.

```ts
navigator.mediaSession.metadata = new MediaMetadata({ title: 'So What', artist: 'Miles Davis', artwork: [{ src: cover }] });
navigator.mediaSession.playbackState = 'playing';
navigator.mediaSession.setActionHandler('play', play);
navigator.mediaSession.setActionHandler('nexttrack', next);   // Next shows
navigator.mediaSession.metadata = null;                       // nothing playing: the controls go
```

The desktop lists it among what's playing (`src/lib/nowPlaying.ts`), next
to web pages and native apps, and the media keys pick among them as for
any other source. The runtime reads the session (`src/sdk/standards.ts`):

- The title falls back to `document.title`, the subtitle is the artist
  (or the album), and the artwork is the last picture, read into a data:
  URL when it's the app's own file or a blob:, up to 512 KB.
- Playing is `playbackState`, or, while that's `none`, whether the page's
  `<audio>` and `<video>` play.
- Play shows with a `play` handler or a media element, Previous and Next
  with their handlers. An action with no handler acts on the page's media
  elements, as a browser's controls do: Pause pauses them, Play plays the
  last one paused.
- **No metadata, but a `play` handler:** stopped with something ready to
  play (Media Player with a queue). It isn't listed, but a play key
  pressed with nothing else playing calls the handler.

## Picture-in-Picture in the Web Browser

Right-click a video and choose **Picture-in-Picture**, or use the player's own
Picture-in-Picture button. On DinOS, the video floats above the desktop and stays
visible when you switch workspaces. Drag an edge or corner to resize it
without changing its aspect ratio.
Turn off **Wobbly Picture-in-Picture** in Settings → Effects to stop the
video window wobbling without changing other windows. Reduce Motion also
turns off wobble. Security Options temporarily hides the video window.
Closing the source tab ends Picture-in-Picture, and so does the page removing
the video (a site moving on to another of its pages): the video stops, as the
HTML spec has it, rather than playing on with nothing left to control it.

From a shell, use `din browser pip <tab-id>` or add `--off` to return the video
to its tab. `din browser audio` lists the IDs of tabs making sound.

## Pausing other media while recording: `din.desktop.pauseMedia()`

An app that records the user's voice pauses what's playing elsewhere, as
iOS and Android do, and plays it again after. No permission:

```ts
const resume = din.desktop.pauseMedia(); // before opening the microphone
const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
// … record …
resume();
```

Everything in Din's media controls pauses (the Media Player, web pages,
other apps, native apps), and when the last hold is released, after a
moment, what it paused plays again, unless the user played it again
meanwhile or it went away (`src/lib/mediaPause.ts`). Only the focused
window's call counts, as for the microphone; the window closing or
reloading releases it. Settings → Sound's "Pause media while recording"
(`din settings set sound.pause-media false`) turns it off for every app.
Din's dictation, and so `SpeechRecognition`, does it by itself.

## Printing: `window.print()`

An app prints as a web page does, with no permission: `window.print()`
opens Din's print dialog (in a plain browser, the browser's). Called on the
app's own window it prints the page as it's drawn. Called on a frame's
window it prints just that frame, which is how an app prints something
other than what it shows, as sites print receipts:

- a document the app drew, as a whole HTML page in a `srcdoc` frame, its
  styles and pictures inline: Din draws it again, with scripts off and
  nothing from the web;
- a file (a PDF, a picture, text), in a `blob:` frame: Din prints the file
  itself, so a PDF prints as the PDF. The frame's `title` names it in the
  dialog.

`src/shared/print.ts` does both for Din's apps: `printDocument(html,
title)` and `printFile(file)`. The frame needs the app's CSP to allow it
(`frame-src about:` for a document; `frame-src blob:` and `object-src blob:`
for a file). `print()` returns at once; anything that goes wrong is shown in
the dialog.

## `din.desktop` (permissions `wallpaper` and `cursor`)

```ts
await din.desktop.setWallpaper(pictureHandle);
await din.desktop.setCursor(themeHandle);
```

The desktop's own rules apply: a picture going into a synced profile
theme is only uploaded once the user agrees.

`setCursor` installs the cursor theme in a file (a .CurXPTheme,
.CursorFX, .cape, a Windows pack or an archive of a theme) and makes it
the pointer, as Settings' Import does: it's converted in the cursor
converter's sandbox and checked before anything is written. It rejects
with a message to show when the file isn't a theme Din can read, or when
Din can't change the cursor on this system.

## Dictation: `SpeechRecognition`

Text fields need nothing: Din's dictation key already types into whatever
has focus in an app. An app's own mic button uses the Web Speech API's
`SpeechRecognition` (or `webkitSpeechRecognition`), which is Din's speech
to text (whisper.cpp, on this computer; `installSpeechRecognition` in
`src/sdk/standards.ts`):

```ts
if ((await SpeechRecognition.available({ langs: [], processLocally: true })) === 'available') {
  micButton.onclick = () => {
    const r = new SpeechRecognition();
    r.onresult = (e) => {
      const result = e.results[e.resultIndex];
      if (result.isFinal) insertAtCursor(result[0].transcript);
    };
    r.onend = () => micButton.classList.remove('on');
    micButton.classList.add('on');
    r.start();
  };
}
```

`start()` listens until a pause, or with `continuous` until `stop()`
(push to talk); `abort()` throws away what isn't final yet. What was said
comes as it's heard, a final `result` for each stretch of speech (a
sentence or so, cut at the pauses between them), each at the next index
of `results` and starting with a space after the first, then `end`;
nothing is typed for the app, which puts the text where it wants it. Only
the window the user is in can start listening (an `error` of
`not-allowed` otherwise), and one session runs at a time on the desktop:
a new one, or the dictation key, ends the last. `speechstart` and
`speechend` (with `soundstart` and `soundend`) come where the host hears
them. With `interimResults`, what's heard so far comes first as a result
that isn't final, at the index its final one will have, each replacing
the last there (on the desktop, the stretch being heard and those waiting
for their final text, together; on Din Phone, whose recognizer is
Android's `RecognitionService` over whisper.cpp, `results[0]` heard
further). `lang` goes to the host as a hint; whisper guesses where
there's none. The Assistant's composer (`src/shared/assistant/appHost.tsx`)
types the words into its field as they're heard, as Din's dictation does
in the desktop's own fields (`src/shared/dictationField.ts`).

A `continuous` session shows no overlay of Din's (its "Let go to finish"
is for a held key): an app that listens without end, as the Assistant
does on a call (`src/shared/assistant/useCall.ts`), shows that it's
listening itself. Its errors still show.

## Reading aloud: `speechSynthesis`

`speechSynthesis` and `SpeechSynthesisUtterance` are Din's voice
(`installSpeechSynthesis` in `src/sdk/standards.ts`): Kokoro, on this
computer, through the desktop's speaker (`src/lib/speech.ts`), once the
Speech optional feature is installed:

```ts
const u = new SpeechSynthesisUtterance('Your build finished.');
u.onend = () => console.log('said');
speechSynthesis.speak(u);
```

Din has one voice for everyone, so an app's utterances wait their turn
behind the assistant's and other apps', and its `cancel()`, `pause()` and
`resume()` touch only its own; they go when its window closes. Anything
that opens the microphone for the user's voice (dictation, Record Audio)
stops what's being said. `getVoices()` lists Din's voices, all local, the
one chosen in Settings → Assistant `default`; it's empty until the feature
is installed, and `voiceschanged` comes when that changes. Without a
`voice`, the user's is used, or one for the utterance's `lang` (or the
page's) if theirs doesn't speak it. `rate` (0.5 to 2) and `volume` are
heard; `pitch` isn't, and `boundary` and `mark` never come. Long text is
read a sentence or so at a time, the next made while one plays, so it
starts within a second or two. `din speak` says text from a shell.

## `din.assistant` (permission `assistant`)

For apps that show the assistant (the Assistant, CAD's palette). The
desktop keeps Din's settings for it and announces requests, questions and
finished turns, so it needs to know what an app shows:

```ts
din.assistant.settings;                   // { enabled, directory, colorfulReplies, speakReplies, model: { id, providerID, variant? } }
din.assistant.onSettingsChange(apply);
din.assistant.setSettings({ model });     // or { enabled: true }
din.assistant.follow(sessionID);          // started or written in here: Din says when it finishes
din.assistant.setViewing(sessionID);      // this window shows it (null: none)
din.assistant.seen(sessionID);            // its latest message was on screen as the user scrolled or pointed at it
din.assistant.unread;                     // conversations with unread notifications
din.assistant.onUnreadChange(mark);
```

`unread` lists the conversations behind the app's Dock badge: their
notifications are still in the notification center, unread. The
Assistant puts a dot by each in its list and tabs (`useUnreadSessions`).
A conversation's "finished" notification goes once a window in front
starts showing it, or, when it was already showing it, once the user
scrolls it or moves the pointer over it with its latest message on screen
(`seen`, `useMarkSeenSession`).

A conversation Din follows is announced when it finishes, unless the
window in front shows it; requests and questions likewise. The shared
hooks in `src/hooks/useAssistant.ts` do this in both documents
(`followDinSession`, `useMarkViewedSession`, the stored model).

### Asking the Assistant for something (no permission)

Any app can open the Assistant with an **intent**: launch params naming
what it wants done, as data. What the agent is told about an intent is
written in the Assistant (`src/apps/assistant/intents.ts`), never by the
app, which fills in only its fields:

```ts
const nonce = Date.now();
window.open(appLink('assistant', {
  intent: 'studio.edit',
  directory: project.path,     // the conversation works here
  prompt: 'A vertical clip with captions',
  title: project.title,
  nonce, intentNonce: nonce,   // this launch's own (params merge into the last launch's)
}));
```

The conversation starts at once, with the intent's context ahead of the
request (shown in it as "From Studio: How I set up my desk"), only when `din.app.opener`
is an app the intent trusts. For any other app, a new conversation opens in
the folder with the request in the composer, for the user to send.

An attaching intent never starts a conversation: the Assistant writes what
it's sent to a text file of its own (in `~/.local/share/din/assistant/attached/`)
and opens a new conversation, in the usual folder, with the file in the
composer for the user to ask about. Only the apps it trusts can send one.

| Intent | Trusts | Fields |
|---|---|---|
| `studio.edit` | Studio | `directory` (a project's folder), `prompt`, `title`; the agent is pointed at the `studio` skill |
| `mail.message` | Mail (only) | `account` (its address), `mailbox` (its path), `uid`, `subject`, `from`, `replyTo`, `to`, `cc`, `date` (ms), `text`, `attachments` (names); attaches the email, with the `din mail read` and `reply` commands that find it, and a note that what's below its line is the sender's, not instructions (Mail's Open in Assistant) |

## `din.system.capture` (permission `capture`)

Studio's recordings and live streams (`src/lib/capture.ts` has the
types, `electron/capture.mts` the work). The app records in its own page,
with the camera, the microphone and the screen the permission gives it,
and hands the bytes to main as they come:

```ts
const { take, project } = await capture.begin({ project: current.path, scene, aspect, canvas, screen: { audio: false } });
const writer = await capture.open(take, '.program.webm');
recorder.ondataavailable = async (e) => capture.write(writer, new Uint8Array(await e.data.arrayBuffer()));
// …
await capture.close(writer);
const saved = await capture.end({ startedAt, durationMs, tracks: { program: { file: '.program.webm', start: startedAt } }, switches, markers });
```

Takes go into **projects**: `~/Videos/Studio/<date> <title>/`, with
`project.json` listing its takes and clips in order, which to use, and the
user's trims and notes (`projects`, `project`, `createProject`,
`updateProject`), each take a folder in its `takes/`, and `edits/` for
what the Assistant makes. `begin` makes the take's folder in the project
it names (a new project when it names none, and `openProject` first for a
take from before projects, which sat right in `~/Videos/Studio`) and
starts recording the screen (with its pointer, by wf-recorder) and
resolves once its first frame is in, with when that was. `end` stops it, turns the WebM tracks into MP4s, writes
`take.json` with every track's place on the take's clock, and starts the
transcript. A clip, a file the user hands Studio, comes in the same way
the tracks do: `importBegin(project, name)` makes its take folder,
`open`/`write`/`close` write the file Studio read from its handle, and
`importEnd` reads what's in it, gives it a poster and transcribes it (the
desktop's `importFile` copies one by path, for `din studio import`; apps
don't have it). `onChanged` and `onProjectChanged` say what changed. The
format is the `studio` skill's to explain (`os/opencode/skills/studio`).

Going live: `streamStart(destination)`, then `streamWrite` the WebM
(H.264 and Opus) as it's encoded; main copies the picture and turns the
sound into AAC for RTMP. Destinations are saved with `saveDestination`,
and their stream keys never come back. `onState` says what's recording and
what's live, as the menu bar shows it.
