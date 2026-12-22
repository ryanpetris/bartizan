import { z } from 'zod';
import { themeIds } from '../themes';

export const fontSchema = z.string().max(256).refine(value => !/[\x00-\x1f\x7f-\x9f]/.test(value), 'Invalid font family').transform(value => value.trim());
export const fontSizeSchema = z.number().int().min(8).max(32);

export const terminalFields = {
  font: fontSchema,
  font_size: fontSizeSchema,
  ligatures: z.boolean(),
  webgl: z.boolean(),
  scrollback: z.int().min(0).max(100000),
};
const ui = z.object({
  theme: z.enum(themeIds),
  color_mode: z.enum(['dark', 'light', 'system']),
  font: fontSchema,
  focus_outlines: z.enum(['auto', 'always']),
});
const terminal = z.object({ color_mode: z.enum(['match', 'light', 'dark']), ...terminalFields });
export const settingsSchema = z.object({ ui, terminal, remote_sessions: z.boolean() });
export const settingsFileSchema = z.object({
  ui: ui.partial().optional(),
  terminal: terminal.partial().optional(),
  remote_sessions: z.boolean().optional(),
});
export const settingsPatchSchema = z.strictObject({
  ui: ui.partial().strict().optional(),
  terminal: terminal.partial().strict().optional(),
  remote_sessions: z.boolean().optional(),
});
