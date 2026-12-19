/** Background integrations target the user's primary session, regardless of UI.
 * Worker subprocesses set PI_WORKER_MODE explicitly and must not rename or
 * announce their temporary sessions as if they were user sessions.
 */
export function isPrimarySession(env: Record<string, string | undefined> = process.env): boolean {
	return !env.PI_WORKER_MODE;
}
