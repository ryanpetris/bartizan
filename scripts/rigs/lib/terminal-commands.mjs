import assert from 'node:assert/strict';
import { expect } from '@playwright/test';

/** The items of the menu open in `menuPage`, as `label [shortcut]`, `-` for a separator and ` (disabled)` after a disabled one. */
const menuItems = menuPage => menuPage.evaluate(() => {
  const menu = document.querySelector('.menu');
  return menu && [...menu.children].map(item => {
    if (item.getAttribute('role') === 'separator') return '-';
    const shortcut = item.querySelector('.menu-shortcut')?.textContent;
    return `${item.querySelector('.menu-label').textContent}${shortcut ? ` [${shortcut}]` : ''}${item.getAttribute('aria-disabled') === 'true' ? ' (disabled)' : ''}`;
  });
}).catch(() => undefined);

/**
 * Checks the visible terminal's own commands at a shell prompt: scrollback search, copying a selection that stays
 * selected, the menu's shortcuts, per-terminal zoom, and that none of their keys reaches a raw remote program while
 * Ctrl+C and Ctrl+Shift+- still do. `send` writes to the terminal, `clipboard` reads and writes the clipboard the
 * terminal copies to, `menuPage` is the page its menu draws in, `fontSize` reads the saved terminal font size,
 * `setTheme` changes the theme, `other` shows another terminal and `back` this one again, and `narrow` makes the window
 * that many pixels wide, or wide again with `false`.
 */
export async function checkTerminalCommands({ page, send, clipboard, menuPage, fontSize, setTheme, other, back, narrow }) {
  const surface = page.locator('.terminal-surface:not([hidden])');
  const field = surface.locator('.xterm-helper-textarea');
  const rows = surface.locator('.xterm-rows');
  const firstRow = rows.locator(':scope > div').first();
  const selection = surface.locator('.xterm-selection > div');
  const view = page.locator('.terminal-view');
  const bar = view.locator('.find-bar');
  const findInput = page.getByRole('textbox', { name: 'Find in Terminal', exact: true });
  const count = bar.locator('.find-count');
  const button = name => bar.getByRole('button', { name, exact: true });
  const choose = (menu, label) => menu.locator('.menu [role^="menuitem"]').filter({ has: menu.locator('.menu-label').getByText(label, { exact: true }) }).click();
  /** Clears the selection with a click on a blank cell at the bottom right, which focuses the terminal. */
  const clearSelection = async () => {
    const box = await surface.locator('.xterm-screen').boundingBox();
    await page.mouse.click(box.x + box.width - 3, box.y + box.height - 3);
    await expect(selection).toHaveCount(0);
    await expect(field).toBeFocused();
  };
  const selectFirstWord = async () => {
    const box = await firstRow.boundingBox();
    await page.mouse.dblclick(box.x + 12, box.y + box.height / 2);
  };

  await send('\x03');
  await send("printf '\\033[2J\\033[HFIND_%s one\\n' NEEDLE; seq 1 300; printf 'FIND_%s two\\nCOMMANDS_%s\\n' NEEDLE READY\n");
  await expect(rows).toContainText('COMMANDS_READY');
  await clearSelection();
  await page.keyboard.press('Control+Shift+F');
  await expect(bar).toBeVisible();
  await expect(findInput).toBeFocused();
  await expect(count).toBeHidden();
  await page.keyboard.type('FIND_NEEDLE');
  await expect(count).toHaveText('2/2');
  await expect(rows).toContainText('FIND_NEEDLE two');
  await page.keyboard.press('Enter');
  await expect(count).toHaveText('1/2');
  await expect(rows).toContainText('FIND_NEEDLE one');
  await expect(rows).not.toContainText('COMMANDS_READY');
  await page.keyboard.press('Enter');
  await expect(count).toHaveText('2/2');
  await page.keyboard.press('Shift+Enter');
  await expect(count).toHaveText('1/2');
  await page.keyboard.press('Shift+Enter');
  await expect(count).toHaveText('2/2');
  await button('Previous Match').click();
  await expect(count).toHaveText('1/2');
  await button('Next Match').click();
  await expect(count).toHaveText('2/2');
  // Ctrl+Shift+F in the bar selects its text again.
  await findInput.focus();
  await page.keyboard.press('End');
  await page.keyboard.press('Control+Shift+F');
  assert.deepEqual(await findInput.evaluate(input => [input.selectionStart, input.selectionEnd]), [0, 'FIND_NEEDLE'.length]);
  await page.keyboard.type('FIND_NEEDLE three');
  await expect(count).toHaveText('0/0');
  await expect(button('Previous Match')).toBeDisabled();
  await expect(button('Next Match')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(bar).toBeHidden();
  await expect(field).toBeFocused();
  await page.keyboard.press('Control+Shift+F');
  await expect(findInput).toHaveValue('');
  await button('Close Find').click();
  await expect(bar).toBeHidden();
  await expect(field).toBeFocused();
  console.log('Ctrl+Shift+F searches the scrollback upwards from the latest output, Enter and Shift+Enter repeat either way, no match disables both, and Escape returns to the terminal.');

  // Past the counted limit the count shows only that there are more, with the active match's position while that
  // match is among the first counted from the top, and both directions still move between matches.
  await send("seq -f 'MANY_%g' 1 1200; echo MANY_DONE\n");
  await expect(rows).toContainText('MANY_DONE');
  await clearSelection();
  // Typing straight after Ctrl+Shift+F reaches the field.
  await page.keyboard.press('Control+Shift+F');
  await page.keyboard.type('MANY_');
  await expect(findInput).toHaveValue('MANY_');
  await expect(count).toHaveText('1000+');
  await expect(rows).toContainText('MANY_DONE');
  await expect(button('Previous Match')).toBeEnabled();
  await page.keyboard.press('Shift+Enter');
  await expect(count).toHaveText('1/1000+');
  await button('Next Match').click();
  await expect(count).toHaveText('2/1000+');
  await findInput.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect(count).toHaveText('1000+');
  await expect(rows).toContainText('MANY_DONE');
  await page.keyboard.press('Escape');
  await expect(field).toBeFocused();
  console.log('More matches than the find bar counts show as 1000+, with the position of a match among the first thousand, and Enter, Shift+Enter and the buttons still step through them.');

  await send("printf '\\033[2J\\033[HCOPY_%s\\n' TARGET\n");
  await expect(firstRow).toHaveText(/^COPY_TARGET/);
  await clipboard.write('');
  await selectFirstWord();
  await expect.poll(clipboard.read).toBe('COPY_TARGET');
  await expect(selection).not.toHaveCount(0);
  await clipboard.write('');
  await page.keyboard.press('Control+Shift+C');
  await expect.poll(clipboard.read).toBe('COPY_TARGET');
  await expect(selection).not.toHaveCount(0);
  await clipboard.write('');
  const box = await firstRow.boundingBox();
  await page.mouse.click(box.x + 12, box.y + box.height / 2, { button: 'right' });
  const menu = await menuPage();
  await expect.poll(() => menuItems(menu)).toEqual(['Copy [Ctrl+Shift+C]', 'Paste [Ctrl+Shift+V]', 'Select All', '-', 'Find… [Ctrl+Shift+F]']);
  await choose(menu, 'Copy');
  await expect.poll(clipboard.read).toBe('COPY_TARGET');
  await expect(selection).not.toHaveCount(0);
  await clearSelection();
  await clipboard.write('kept');
  await page.keyboard.press('Control+Shift+C');
  await page.waitForTimeout(300);
  assert.equal(await clipboard.read(), 'kept');
  await page.mouse.click(box.x + 12, box.y + box.height / 2, { button: 'right' });
  await expect.poll(() => menuItems(menu)).toEqual(['Copy [Ctrl+Shift+C] (disabled)', 'Paste [Ctrl+Shift+V]', 'Select All', '-', 'Find… [Ctrl+Shift+F]']);
  await choose(menu, 'Find…');
  await expect(findInput).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(field).toBeFocused();
  console.log('A selection is copied as it is made and stays selected; Ctrl+Shift+C and the menu copy it again, and copy nothing without one; the menu shows the bound shortcuts and opens Find.');

  const height = async () => (await firstRow.boundingBox()).height;
  const saved = await fontSize();
  const original = await height();
  await page.keyboard.press('Control+Equal');
  await page.keyboard.press('Control+Equal');
  await expect.poll(height).toBeGreaterThan(original);
  const zoomed = await height();
  await page.keyboard.press('Control+Minus');
  await expect.poll(height).toBeLessThan(zoomed);
  await page.keyboard.press('Control+Equal');
  await expect.poll(height).toBe(zoomed);
  if (other) {
    await other();
    await expect.poll(height).toBe(original);
    await back();
    await field.focus();
    await expect.poll(height).toBe(zoomed);
  }
  await page.keyboard.press('Control+0');
  await expect.poll(height).toBe(original);
  await page.keyboard.press('Control+Minus');
  await expect.poll(height).toBeLessThan(original);
  await page.keyboard.press('Control+0');
  await expect.poll(height).toBe(original);
  assert.equal(await fontSize(), saved);
  console.log(`Ctrl+=, Ctrl+- and Ctrl+0 zoom this terminal alone${other ? ', which keeps its zoom while another shows' : ''}, and leave the saved font size alone.`);

  for (const theme of ['rail', 'tabs', 'console']) {
    await setTheme(theme);
    for (const width of narrow ? [false, 360, 320] : [false]) {
      if (narrow) await narrow(width);
      const where = `in ${theme}${width ? ` at ${width} pixels` : ''}`;
      await field.focus();
      // A query without a match shows the count without scrolling the terminal.
      await page.keyboard.press('Control+Shift+F');
      await findInput.fill('NO_SUCH_TEXT');
      await expect(findInput).toHaveValue('NO_SUCH_TEXT');
      await expect(count).toHaveText('0/0');
      const { room, textSize } = await findInput.evaluate(input => {
        const style = getComputedStyle(input);
        const width = input.getBoundingClientRect().width - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth);
        return { room: width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight), textSize: parseFloat(style.fontSize) };
      });
      assert.ok(room >= 2 * textSize, `The find field has room for its text ${where}`);
      assert.ok(await bar.evaluate(node => node.scrollWidth <= node.clientWidth), `The find bar does not scroll sideways ${where}`);
      // Each part lies within the terminal's view and takes the pointer at its centre, rather than sitting under the sidebar.
      const area = await view.boundingBox();
      for (const part of [findInput, count, button('Previous Match'), button('Next Match'), button('Close Find')]) {
        await expect(part).toBeInViewport({ ratio: 1 });
        const box = await part.boundingBox();
        assert.ok(box.x >= area.x - 0.5 && box.x + box.width <= area.x + area.width + 0.5, `The find bar's parts lie within the terminal view ${where}`);
        assert.ok(await part.evaluate(node => {
          const { x, y, width, height } = node.getBoundingClientRect();
          return node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }), `The find bar's parts take the pointer ${where}`);
      }
      const below = await surface.boundingBox(), above = await bar.boundingBox();
      assert.ok(above.y + above.height <= below.y + 1, `The find bar sits above the terminal ${where}`);
      await button('Close Find').click();
      await expect(bar).toBeHidden();
    }
    if (narrow) await narrow(false);
  }
  await setTheme('rail');
  console.log(`The find bar fits above the terminal in each theme${narrow ? ', in a wide window and narrow ones' : ''}, within the terminal's view and under the pointer.`);

  // A raw remote program records every byte it receives until `!`.
  const python = "import os,tty,termios,base64\nf=0\ns=termios.tcgetattr(f)\ntry:\n tty.setraw(f)\n os.write(1,b'\\x1b[2J\\x1b[HRAW_COMMANDS\\r\\n')\n data=b''\n while True:\n  b=os.read(f,1024)\n  data+=b.split(b'!',1)[0]\n  if b'!' in b: break\n os.write(1,b'INPUT_BYTES:'+base64.b64encode(data)+b':END\\r\\n')\nfinally:\n termios.tcsetattr(f,termios.TCSANOW,s)";
  await send(`python3 -c "exec(__import__('base64').b64decode('${Buffer.from(python).toString('base64')}'))"\n`);
  await expect(firstRow).toHaveText(/^RAW_COMMANDS/);
  await clipboard.write('');
  await selectFirstWord();
  await expect.poll(clipboard.read).toBe('RAW_COMMANDS');
  await clipboard.write('');
  await page.keyboard.press('Control+Shift+C');
  await expect.poll(clipboard.read).toBe('RAW_COMMANDS');
  for (const key of ['Control+Equal', 'Control+Minus', 'Control+0']) await page.keyboard.press(key);
  await page.keyboard.press('Control+Shift+F');
  await expect(findInput).toBeFocused();
  await page.keyboard.type('RAW');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.press('Escape');
  await expect(field).toBeFocused();
  await page.keyboard.type('x');
  await page.keyboard.press('Control+C');
  await page.keyboard.press('Control+Shift+Minus');
  await page.keyboard.type('!');
  await expect(rows).toContainText(/INPUT_BYTES:[A-Za-z0-9+/=]*:END/);
  const recorded = (await rows.textContent()).match(/INPUT_BYTES:([A-Za-z0-9+/=]*):END/)[1];
  assert.equal(Buffer.from(recorded, 'base64').toString(), 'x\x03\x1f');
  console.log('A raw program receives none of the keys the terminal takes, with a selection Ctrl+C still reaches it, and Ctrl+Shift+- sends ^_.');
}
