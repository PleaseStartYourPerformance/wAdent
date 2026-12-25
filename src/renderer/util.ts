/** Electron prefixes errors from the main process; show only the message. */
export const messageOf = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/^.*?Error: /s, '');
