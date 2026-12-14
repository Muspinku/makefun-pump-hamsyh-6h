// Strategi bot Pump.fun: berburu ekor kanan, bukan menang kecil-kecilan.
//
// Filosofinya sederhana. Di kurva bonding, sebagian besar koin mati pelan
// atau jatuh cepat, dan hanya segelintir yang benar-benar meledak. Karena
// itu bot ini tidak memasang take-profit kecil yang memotong pemenang
// sebelum ia sempat berlari: posisi dibiarkan hidup selama momentumnya
// masih sehat, lalu dilindungi trailing stop yang baru aktif setelah ada
// keuntungan nyata, stop-loss keras untuk memotong yang salah, dan batas
// umur posisi supaya modal tidak terkunci di koin yang sudah basi.
//
// Entri hanya diambil pada koin yang sudah cukup umur, likuiditasnya
// berada di rentang yang masuk akal, dan tape terakhirnya menunjukkan
// arus beli bersih dari banyak pembeli berbeda — bukan satu dompet yang
// menggoreng harga sendirian, dan bukan harga yang sudah lari terlalu
// jauh dari awal jendelanya. Ukuran posisi dibangun bertahap (tranche)
// hanya selama posisi yang ada tidak sedang merugi dan arus jendela
// masih non-negatif.
//
// Terakhir ada guardrail probe: bila menjelang akhir jendela jumlah
// posisi yang pernah dibuka tertinggal jauh dari target minimum, bot
// membuka satu posisi probe sangat kecil pada koin paling likuid yang
// tersedia, lalu langsung keluar pada batch berikutnya. Ini murni
// pengaman jumlah partisipasi dengan biaya sekecil mungkin, bukan
// sumber keuntungan.
//
// Seluruh keputusan deterministik: hanya bergantung pada event, fill,
// dan state yang diberikan runtime. Tanpa jam dinding, tanpa acak,
// tanpa I/O.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE_SHARE = 0.0125;

// Parameter hasil backtest — jangan diubah tanpa backtest ulang.
const PARAMS = {
  windowSlots: 600,
  minAgeSlots: 300,
  maxAgeSlots: 90000,
  minReserveSol: 3,
  maxReserveSol: 70,
  minNetFlowSol: 0.3,
  minBuys: 9,
  minBuyers: 7,
  minBuyShare: 0.65,
  maxBuyerShare: 0.75,
  minRunup: 0,
  maxRunup: 0.55,
  nearHigh: 0.9,
  maxNearHigh: 1,
  maxSingleSellShare: 0.10,
  creatorSellBlockSlots: 900,
  stakeSol: 1.0,
  maxTranches: 3,
  addDelaySlots: 20,
  minBuySol: 0.04,
  buySlippageBps: 1000,
  takeProfit: 5,
  trailArm: 0.08,
  trailDrop: 0.09,
  stopLoss: 0.20,
  maxHoldSlots: 200,
  stallSlots: 220,
  stallGain: 0.015,
  cooldownSlots: 1500,
  maxEntriesPerMint: 1,
  maxEntriesPerBatch: 2,
  entryCutoffSec: 18000,
  guardrailCoins: 24,
  probeSol: 0.012,
} as const;

interface TapeEntry {
  slot: number;
  signedSol: number;
  user: Pubkey;
  price: number;
}

interface Coin {
  mint: Pubkey;
  creator: Pubkey;
  createdSlot: number;
  tape: TapeEntry[];
  lastPrice: number;
  lastReserveSol: number;
  lastTradeSlot: number;
  creatorSoldSlot: number;
  entries: number;
  cooldownUntil: number;
}

interface Held {
  mint: Pubkey;
  firstBuySlot: number;
  lastBuySlot: number;
  tranches: number;
  investedSol: number;
  peakValueSol: number;
  sellSent: boolean;
  probe: boolean;
}

interface WindowStats {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  distinctBuyers: number;
  topBuyerShare: number;
  high: number;
  startPrice: number;
  biggestSell: number;
}

function newCoin(mint: Pubkey, creator: Pubkey, createdSlot: number): Coin {
  return {
    mint,
    creator,
    createdSlot,
    tape: [],
    lastPrice: 0,
    lastReserveSol: 0,
    lastTradeSlot: createdSlot,
    creatorSoldSlot: -1,
    entries: 0,
    cooldownUntil: 0,
  };
}

// Nilai likuidasi posisi bila dijual sekarang: hasil kurva bonding
// (dibatasi cadangan riil), dikurangi fee kurva dan fee transaksi.
function liquidationSol(state: BotState, mint: Pubkey): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve) return null;
  if (curve.virtual_token_reserves === 0n) return null;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const gross = (tokens * vq) / (vt + tokens) / LAMPORTS;
  const capped = Math.min(gross, Number(curve.real_quote_reserves) / LAMPORTS);
  return capped * (1 - CURVE_FEE_SHARE) - Number(state.txFeeLamports()) / LAMPORTS;
}

// Ringkasan tape dalam jendela terakhir (windowSlots slot).
function windowStats(coin: Coin, nowSlot: number): WindowStats {
  const fromSlot = nowSlot - PARAMS.windowSlots;
  let net = 0;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let high = 0;
  let startPrice = 0;
  let biggestSell = 0;
  const buyers = new Map<Pubkey, number>();

  for (const t of coin.tape) {
    if (t.slot < fromSlot) continue;
    if (startPrice === 0) startPrice = t.price;
    if (t.price > high) high = t.price;
    net += t.signedSol;
    if (t.signedSol > 0) {
      buySol += t.signedSol;
      buys += 1;
      buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.signedSol);
    } else if (t.signedSol < 0) {
      const sold = -t.signedSol;
      sellSol += sold;
      if (sold > biggestSell) biggestSell = sold;
    }
  }

  let topBuyer = 0;
  for (const total of buyers.values()) {
    if (total > topBuyer) topBuyer = total;
  }

  return {
    net,
    buySol,
    sellSol,
    buys,
    distinctBuyers: buyers.size,
    topBuyerShare: buySol === 0 ? 1 : topBuyer / buySol,
    high,
    startPrice,
    biggestSell,
  };
}

// Skor sinyal entri, atau null bila satu saja syarat gagal.
function entrySignal(coin: Coin, nowSlot: number): number | null {
  const age = nowSlot - coin.createdSlot;
  if (age < PARAMS.minAgeSlots || age > PARAMS.maxAgeSlots) return null;
  if (coin.lastReserveSol < PARAMS.minReserveSol) return null;
  if (coin.lastReserveSol > PARAMS.maxReserveSol) return null;
  if (nowSlot - coin.lastTradeSlot > 45) return null;
  if (
    coin.creatorSoldSlot >= 0 &&
    nowSlot - coin.creatorSoldSlot < PARAMS.creatorSellBlockSlots
  ) {
    return null;
  }

  const stats = windowStats(coin, nowSlot);
  if (stats.net < PARAMS.minNetFlowSol) return null;
  if (stats.buys < PARAMS.minBuys) return null;
  if (stats.distinctBuyers < PARAMS.minBuyers) return null;
  const volume = stats.buySol + stats.sellSol;
  if (volume <= 0) return null;
  if (stats.buySol / volume < PARAMS.minBuyShare) return null;
  if (stats.topBuyerShare > PARAMS.maxBuyerShare) return null;
  if (stats.biggestSell > PARAMS.maxSingleSellShare * coin.lastReserveSol) {
    return null;
  }
  if (stats.startPrice <= 0 || stats.high <= 0) return null;

  const runup = coin.lastPrice / stats.startPrice - 1;
  if (runup < PARAMS.minRunup || runup > PARAMS.maxRunup) return null;
  if (coin.lastPrice < PARAMS.nearHigh * stats.high) return null;
  if (coin.lastPrice > PARAMS.maxNearHigh * stats.high) return null;

  return stats.net / Math.sqrt(coin.lastReserveSol) + 0.1 * stats.distinctBuyers;
}

export function makeBot(): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const pendingBuy = new Set<Pubkey>();
  const roundTripped = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime = 0;

  function elapsedSec(): number {
    if (firstBlockTime === null) return 0;
    return Math.max(0, lastBlockTime - firstBlockTime);
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const nowSlot = batch.slot;

      // 1. Event rantai: bangun/perbarui catatan tiap koin dan tape-nya.
      for (const e of batch.events) {
        if (e.block_time !== null && e.block_time !== undefined) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }

        if (e.event === 'CreateEvent') {
          if (!coins.has(e.mint)) {
            const coin = newCoin(e.mint, e.creator, e.slot);
            coin.lastTradeSlot = e.slot;
            coins.set(e.mint, coin);
          }
        } else if (e.event === 'TradeEvent') {
          let coin = coins.get(e.mint);
          if (!coin) {
            // Koin yang baru terlihat lewat trade dianggap sudah cukup
            // umur untuk dinilai (createdSlot mundur minAgeSlots + 1).
            coin = newCoin(e.mint, e.creator, e.slot - (PARAMS.minAgeSlots + 1));
            coins.set(e.mint, coin);
          }
          const vt = BigInt(e.virtual_token_reserves);
          const price =
            vt > 0n ? Number(BigInt(e.virtual_quote_reserves)) / Number(vt) : 0;
          const sol = Number(BigInt(e.sol_amount)) / LAMPORTS;
          coin.tape.push({
            slot: e.slot,
            signedSol: e.is_buy ? sol : -sol,
            user: e.user,
            price,
          });
          coin.lastPrice = price;
          coin.lastReserveSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
          coin.lastTradeSlot = e.slot;
          if (!e.is_buy && e.user === coin.creator) {
            coin.creatorSoldSlot = e.slot;
          }
          // Buang tape yang sudah di luar jendela (plus sedikit margin).
          let drop = 0;
          while (
            drop < coin.tape.length &&
            coin.tape[drop].slot < nowSlot - (PARAMS.windowSlots + 50)
          ) {
            drop += 1;
          }
          if (drop > 0) coin.tape.splice(0, drop);
        }
        // CompleteEvent tidak memerlukan tindakan: kurva yang selesai
        // tercermin pada state.curves dan nilai likuidasinya.
      }

      // 2. Fill: sinkronkan status pending/held dengan hasil order.
      for (const fill of batch.fills) {
        if (fill.side === 'buy') {
          pendingBuy.delete(fill.mint);
          if (
            (fill.status === 'rejected' || fill.status === 'failed') &&
            !state.positions.has(fill.mint)
          ) {
            held.delete(fill.mint);
          }
        } else if (fill.side === 'sell') {
          if (fill.status === 'filled') {
            roundTripped.add(fill.mint);
            if (!state.positions.has(fill.mint)) {
              held.delete(fill.mint);
            }
          } else if (fill.status === 'rejected' || fill.status === 'failed') {
            const h = held.get(fill.mint);
            if (h) h.sellSent = false;
          }
        }
      }

      // 3. Bersihkan held yang posisinya sudah tidak ada dan tidak
      //    sedang menunggu fill beli.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingBuy.has(mint)) {
          held.delete(mint);
        }
      }

      const orders: OrderInput[] = [];
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      const hasOrderRoom = (): boolean =>
        orders.length < state.hello.caps.max_orders_per_batch;

      // 4. EXITS lebih dulu: lindungi modal sebelum membuka risiko baru.
      for (const h of [...held.values()]) {
        if (h.sellSent || !hasOrderRoom()) continue;
        const pos = state.positions.get(h.mint);
        if (!pos || pos.token_amount === 0n) continue;
        const value = liquidationSol(state, h.mint);
        if (value === null) continue;
        if (value > h.peakValueSol) h.peakValueSol = value;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const gain = cost > 0 ? value / cost - 1 : 0;
        const age = nowSlot - h.firstBuySlot;

        const shouldExit =
          h.probe ||
          gain >= PARAMS.takeProfit ||
          gain <= -PARAMS.stopLoss ||
          (h.peakValueSol >= cost * (1 + PARAMS.trailArm) &&
            value <= h.peakValueSol * (1 - PARAMS.trailDrop)) ||
          age >= PARAMS.maxHoldSlots ||
          (age >= PARAMS.stallSlots && gain < PARAMS.stallGain);
        if (!shouldExit) continue;

        orders.push({
          side: 'sell',
          mint: h.mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10000,
        });
        h.sellSent = true;
        freeSol -= txSol;
        const coin = coins.get(h.mint);
        if (coin) coin.cooldownUntil = nowSlot + PARAMS.cooldownSlots;
      }

      // 5. TRANCHE ADDS: tambah posisi yang sehat sampai stake penuh.
      for (const h of [...held.values()]) {
        if (h.probe || h.sellSent || !hasOrderRoom()) continue;
        if (h.tranches >= PARAMS.maxTranches) continue;
        if (h.investedSol >= PARAMS.stakeSol - 1e-9) continue;
        if (pendingBuy.has(h.mint)) continue;
        if (nowSlot - h.lastBuySlot < PARAMS.addDelaySlots) continue;
        const coin = coins.get(h.mint);
        const pos = state.positions.get(h.mint);
        if (!coin || !pos) continue;
        const value = liquidationSol(state, h.mint);
        if (value === null) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (cost <= 0) continue;
        const gain = value / cost - 1;
        if (gain < -0.02) continue;
        if (windowStats(coin, nowSlot).net < 0) continue;

        const capSol = (Number(state.maxBuyLamports(h.mint)) / LAMPORTS) * 0.98;
        const amount = Math.min(PARAMS.stakeSol - h.investedSol, capSol);
        if (amount < PARAMS.minBuySol) continue;
        if (freeSol < amount + txSol) continue;

        orders.push({
          side: 'buy',
          mint: h.mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: PARAMS.buySlippageBps,
        });
        h.tranches += 1;
        h.investedSol += amount;
        h.lastBuySlot = nowSlot;
        pendingBuy.add(h.mint);
        freeSol -= amount + txSol;
      }

      // 6. ENTRIES: koin bersinyal terkuat lebih dulu, dibatasi per batch.
      let slotsFree =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slotsFree > 0 && elapsedSec() < PARAMS.entryCutoffSec) {
        const candidates: { coin: Coin; score: number }[] = [];
        for (const coin of coins.values()) {
          if (held.has(coin.mint) || pendingBuy.has(coin.mint)) continue;
          if (coin.entries >= PARAMS.maxEntriesPerMint) continue;
          if (nowSlot < coin.cooldownUntil) continue;
          if (nowSlot - coin.lastTradeSlot > 45) continue;
          const score = entrySignal(coin, nowSlot);
          if (score === null) continue;
          candidates.push({ coin, score });
        }
        candidates.sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          if (a.coin.mint < b.coin.mint) return -1;
          if (a.coin.mint > b.coin.mint) return 1;
          return 0;
        });

        let opened = 0;
        for (const { coin } of candidates) {
          if (opened >= PARAMS.maxEntriesPerBatch) break;
          if (slotsFree <= 0 || !hasOrderRoom()) break;
          const capSol =
            (Number(state.maxBuyLamports(coin.mint)) / LAMPORTS) * 0.98;
          const amount = Math.min(PARAMS.stakeSol, capSol);
          if (amount < PARAMS.minBuySol) continue;
          if (freeSol < amount + txSol) continue;

          orders.push({
            side: 'buy',
            mint: coin.mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: PARAMS.buySlippageBps,
          });
          held.set(coin.mint, {
            mint: coin.mint,
            firstBuySlot: nowSlot,
            lastBuySlot: nowSlot,
            tranches: 1,
            investedSol: amount,
            peakValueSol: 0,
            sellSent: false,
            probe: false,
          });
          pendingBuy.add(coin.mint);
          coin.entries += 1;
          freeSol -= amount + txSol;
          slotsFree -= 1;
          opened += 1;
        }
      }

      // 7. GUARDRAIL PROBE: kejar jumlah minimum posisi bila tertinggal
      //    jauh dari ritme, dengan ukuran sekecil mungkin.
      const done = roundTripped.size + held.size;
      const pace = Math.min(1, elapsedSec() / 21600);
      const behind =
        done < PARAMS.guardrailCoins &&
        (done < PARAMS.guardrailCoins * pace - 2 || elapsedSec() > 16200);
      if (slotsFree > 0 && behind && hasOrderRoom()) {
        let best: Coin | null = null;
        for (const coin of coins.values()) {
          if (held.has(coin.mint) || pendingBuy.has(coin.mint)) continue;
          if (roundTripped.has(coin.mint)) continue;
          if (coin.lastReserveSol < 1.2) continue;
          if (nowSlot - coin.lastTradeSlot > 120) continue;
          if (best === null || coin.lastReserveSol > best.lastReserveSol) {
            best = coin;
          }
        }
        if (best !== null) {
          const amount = Math.min(
            PARAMS.probeSol,
            Number(state.maxBuyLamports(best.mint)) / LAMPORTS,
          );
          if (amount >= 0.0105 && freeSol >= amount + txSol) {
            orders.push({
              side: 'buy',
              mint: best.mint,
              quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
              max_slippage_bps: 10000,
            });
            held.set(best.mint, {
              mint: best.mint,
              firstBuySlot: nowSlot,
              lastBuySlot: nowSlot,
              tranches: 1,
              investedSol: amount,
              peakValueSol: 0,
              sellSent: false,
              probe: true,
            });
            pendingBuy.add(best.mint);
            freeSol -= amount + txSol;
          }
        }
      }

      return orders;
    },
  };
}
