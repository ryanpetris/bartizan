/** Maximum UTF-16 code units retained or sent for one VNC tab's clipboard. */
export const vncClipboardLimit = 128 * 1024;

export const fitsVncClipboard = (text: string) => text.length <= vncClipboardLimit;

/** The text a desktop's clipboard update leaves in its tab: the update, or none when it is too large to keep. */
export const keptVncClipboard = (text: string) => (fitsVncClipboard(text) ? text : '');
