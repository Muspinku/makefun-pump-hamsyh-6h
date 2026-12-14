// Entrypoint bot Pump.fun 6h Paper Sprint.
//
// Bot ini berburu ekor kanan di kurva bonding: masuk hanya pada koin
// berarus beli bersih dari banyak pembeli, membangun posisi bertahap,
// membiarkan pemenang berlari tanpa take-profit kecil, dan keluar lewat
// trailing stop, stop-loss, atau batas umur posisi. Seluruh logika ada
// di strategy.ts; file ini hanya menyambungkannya ke runtime vendor.

import { runBot } from './vendor/makefun-bot.ts';
import { makeBot } from './strategy.ts';

await runBot(makeBot());
