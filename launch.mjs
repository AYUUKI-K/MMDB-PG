// Stable entry point for launchers and existing installations.
import {fileURLToPath} from 'node:url';
export const {main,chooseLAN,startServices}=await import('./src/server/launch.mjs');

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
