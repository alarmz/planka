// What the signed-in frame shows, decided from the answer of GET /me alone (review P2-RW4 #1).
import type { Me } from './login';

export type ShellMode = 'loading' | 'failed' | 'password' | 'ready';

/** loading: /me has not answered - nothing of the app is rendered. failed: /me could not be read - an error with a retry,
 *  never the page (it would run without knowing who this is). password: this person must change their password - that form
 *  alone, without menu, sync status or command menu. ready: the whole frame. */
export function shellMode(me: { data?: Me | null; error?: unknown }): ShellMode {
  if (me.data) return me.data.must_change_password === true ? 'password' : 'ready';
  return me.error ? 'failed' : 'loading';
}

/** The Engine archives a task to Notion only once it is done (ADR-0025 §2.3); the button is not offered before. */
export const canArchiveTask = (state: string): boolean => state === 'DONE';
