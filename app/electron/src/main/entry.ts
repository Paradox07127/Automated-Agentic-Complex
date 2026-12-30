// Electron emits `ready` only once its entry module has evaluated, and index.ts awaits `ready` at its top level, so
// index.ts cannot be the entry. Bundled, this import runs index.ts at once up to that await, before `ready`.
import { keepPlaces } from '../../../../protocol/errors/fault.ts';

keepPlaces();
void import('./index.ts');
