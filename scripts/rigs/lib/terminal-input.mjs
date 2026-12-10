import { createHash } from 'node:crypto';
import { expect } from '@playwright/test';

const block = '\\\u{1f642}'.repeat(205000);
export const largePaste = `${block}\nsecond\r\nthird\r${block}`;

export function pasteIntoTerminal(page, text, enter = false) {
  return page.locator('.terminal-surface:not([hidden]) .xterm-helper-textarea').evaluate((field, { text, enter }) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    if (enter) field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
  }, { text, enter });
}

export async function checkTerminalPaste(page, send, output) {
  const bytes = Buffer.from(`\x1b[200~${block}\rsecond\rthird\r${block}\x1b[201~\r`);
  const hash = createHash('sha256').update(bytes).digest('hex');
  await send(`saved=$(stty -g); stty raw -echo; printf '\\033[?2004hPASTE_%s\\n' READY; head -c ${bytes.length} | sha256sum; stty "$saved"; printf '\\033[?2004lPASTE_%s\\n' DONE\n`);
  await expect(page.locator('.terminal-surface:not([hidden]) .xterm-rows')).toContainText('PASTE_READY');
  await pasteIntoTerminal(page, largePaste, true);
  await expect.poll(output, { timeout: 15000 }).toContain(hash);
  await expect.poll(output).toContain('PASTE_DONE');
}
