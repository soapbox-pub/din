/**
 * The user's own voice, which the Assistant can make phone calls in: copied
 * from a recording they choose, kept on this computer alone
 * (electron/speech.mts).
 */

export interface MyVoice {
  /** The model that copies a voice is installed. */
  available: boolean;
  /** How long the recording it's copied from is; null without one. */
  seconds: number | null;
}

/** Its id: never among the voices Din lists, so an app can't speak in it. */
export const MY_VOICE = 'my-voice';

/** What a sample of the Assistant's voice on calls says. */
export const CALL_VOICE_SAMPLE = 'Hi, this is an AI assistant calling to book a table for two on Friday at seven. Any time between six thirty and eight is fine.';
