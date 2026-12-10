// parser.js を GAS 用にコピーする: node scripts/sync-parser.mjs
import { copyFileSync } from 'node:fs';
copyFileSync(new URL('../parser.js', import.meta.url), new URL('../gas/Parser.js', import.meta.url));
console.log('copied parser.js -> gas/Parser.js');
