import { homedir } from 'node:os';
import { join } from 'node:path';
import { serve } from '../main/serve';

serve(process.argv.slice(2), join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'bartizan'));
