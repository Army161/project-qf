// The launchpad on Project QF's own engine, against the engine's real v2 programs on devnet (DEPLOYMENTS.devnet, set up
// by the engine repo's runbook rehearsal on 2026-11-12): the app server (src/server.ts, its indexer and crank) runs in this
// process, and engine-e2e.ts plays the browser and the wallets. A coin goes through its whole life on devnet: launch, a
// buy and a sell on the curve, a buy that completes it, graduation by the crank, a buy and a sell in its pool, both creator
// claims and the platform's claim, the faucet, and bob selling all his coins back into the pool; the books (`verify`) all
// PASS before the claims, after them and after bob's sell. Whether the run passes or stops partway, every run wallet then
// sells the coins it still holds back through the app and gives its test SOL back to the operator. What a run costs the
// operator is what stays in the coin's pool (its LP is burned, so it never comes back), the graduation fee and the
// platform's share of the trade fees (paid to the devnet treasury, another throwaway key), rent and network fees.
//
//   node --no-warnings --use-env-proxy apps/launchpad/scripts/engine-devnet.ts <evidence.json>
// Settings: QF_DEVNET_KEY (the throwaway operator key, default ~/.qf-devnet/operator.json; it pays for the run), QF_RPC_URL
// (default the public devnet endpoint) and QF_RPC2_URL (required: a second devnet provider on another host; every read the
// app decides on, such as the crank's graduation, is finalized and must agree on both). Devnet only: both RPCs must prove
// devnet's genesis hash, mainnet is refused. QF_DEVNET_PRESET names the curve the devnet admin has set (devnetSmall, the
// default, about 0.85 SOL per coin; or beta, mainnet's curve, about 8.5 SOL): the run reads the devnet settings before it
// spends anything and refuses to start on another curve, checks the coin carries it, and sizes every trade to it.
// QF_DEVNET_STOP (after-buyout or after-graduation) stops the run on purpose at that point, to exercise the cleanup.
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as E from '@project-qf/engine';
import { economicsDigest } from '@project-qf/policy';
import { toBase64 } from '@project-qf/tx';
import { createSolanaRpc, generateKeyPairSigner, type Signature } from '@solana/kit';
import { calmRpc, checkDeployment, kitChain, loadOperator, mainnetGate, proveCluster, proveSecondProvider } from '../src/chain.ts';
import { indexPass } from '../src/indexer.ts';
import { ENGINE_FAUCET } from '../src/server.ts';
import { e2e, s, SOL, sleep } from './engine-e2e.ts';

/** The devnet v2 treasury (a throwaway key standing in for the treasury multisig vault; engine repo devnet/keys.json). */
const ENGINE_TREASURY = 'D4GdbP8hUKpMhvdHNxYXdM44te57f12DFKwpJ6N2VWNK';
const RPC = process.env.QF_RPC_URL || 'https://api.devnet.solana.com';
const RPC2 = process.env.QF_RPC2_URL || '';
if (!RPC2) throw new Error('set QF_RPC2_URL: a second devnet RPC provider on another host');
const [out] = process.argv.slice(2) as [string];
const PRESET = (process.env.QF_DEVNET_PRESET || 'devnetSmall') as 'devnetSmall' | 'beta';
if (PRESET !== 'devnetSmall' && PRESET !== 'beta') throw new Error('QF_DEVNET_PRESET must be devnetSmall or beta');
const preset = E.LAUNCH_PRESETS[PRESET];
/** Trade sizes scale with the curve: 1 for devnetSmall, 10 for beta. That holds only while the preset is devnetSmall with
 *  its quote side scaled (virtual quote and graduation fee), and everything else the same. */
const small = E.LAUNCH_PRESETS.devnetSmall;
const X = preset.virtualQuote / small.virtualQuote;
if (s({ ...preset, virtualQuote: 0n, graduationFee: 0n }) !== s({ ...small, virtualQuote: 0n, graduationFee: 0n })
  || preset.virtualQuote !== small.virtualQuote * X || preset.graduationFee !== small.graduationFee * X)
  throw new Error(`${PRESET} is not devnetSmall with its quote side scaled; the run's trade sizes would not fit it`);
const sol = (lamports: bigint) => lamports * X;
const STOP = process.env.QF_DEVNET_STOP || '';
if (STOP && STOP !== 'after-buyout' && STOP !== 'after-graduation') throw new Error('QF_DEVNET_STOP must be after-buyout or after-graduation');
const stopHere = (point: string) => { if (STOP === point) throw new Error(`stopped on purpose ${point} (QF_DEVNET_STOP), to exercise the cleanup`); };
const log = (m: string) => console.log(`      [app] ${m}`);

const operator = await loadOperator(process.env.QF_DEVNET_KEY ?? join(homedir(), '.qf-devnet', 'operator.json'));
if (!operator) throw new Error('no devnet operator key: run `main.ts operator` first and fund it');
const chain = kitChain(RPC, operator, log, { secondRpcUrl: RPC2 });
const cluster = await proveCluster(RPC, 'devnet', chain.genesisHash, mainnetGate(undefined)) as 'devnet';
await proveSecondProvider(RPC, RPC2, await chain.genesisHash(), () => createSolanaRpc(RPC2).getGenesisHash().send());
if (!chain.decisionRead) throw new Error('the app has no cross-checked reader');
E.useDeployment(E.deploymentFor('devnet'));
await checkDeployment(chain.decisionRead ?? chain.read, E.activeDeployment());
// The coin copies the devnet settings (Global) when it is created, so they decide its curve: refuse to spend anything when
// they are not the preset this run is sized for, or when creation or buying is paused.
const [globalAcc] = await chain.decisionRead([await E.globalAddress()]);
if (!globalAcc) throw new Error('the devnet curve settings (Global) are missing');
const settings = E.decodeGlobal(globalAcc);
if (s(settings.config) !== s(preset)) throw new Error(`the devnet curve is not ${PRESET} (virtual quote ${SOL(settings.config.virtualQuote)}): set QF_DEVNET_PRESET to match it, or have the devnet admin set the curve first`);
if (settings.createPaused || settings.buyPaused) throw new Error('coin creation or buying is paused on devnet');
const startLamports = await chain.lamports(operator.address);
const fund = { creator: 50_000_000n, alice: 50_000_000n + sol(70_000_000n), bob: sol(920_000_000n) };
const need = fund.creator + fund.alice + fund.bob + 1_200_000_000n;
if (startLamports < need) throw new Error(`the operator holds ${SOL(startLamports)}; this ${PRESET} run needs ${SOL(need)} (the run's wallets, the faucet's 0.5 SOL floor, rent and fees)`);
const [creator, alice, bob, mintKey, newcomer] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
const t = await e2e({ chain, cluster, faucet: true });
const { check, call, store, flow, trade, coinBalance } = t;
check('the app proves it is on devnet (by genesis hash), never mainnet', 'devnet', cluster);
check(`before spending anything: the devnet curve settings (finalized, both RPCs agree) are the ${PRESET} curve`, preset, settings.config);
t.evidence.steps.push({ step: `the operator funds the run's creator (${SOL(fund.creator)}), alice (${SOL(fund.alice)}) and bob (${SOL(fund.bob)}) for a ${PRESET} coin`,
  signature: await chain.sendAsOperator([E.transferSolIx(operator.address, creator.address, fund.creator), E.transferSolIx(operator.address, alice.address, fund.alice),
    E.transferSolIx(operator.address, bob.address, fund.bob)], 10_000) });

/** The books over every coin on the devnet programs (earlier runs' coins too) must all pass, and this run's coin must have
 *  all six of its checks among them. */
async function coinBooks(label: string) {
  const b = await t.booksNow(label);
  check(`verify ${label}: this run's coin has all six books checks and each passes`, 6, b.checks.filter((c) => c.mint === mint && c.verdict === 'PASS').length);
  return b;
}

async function run() {
  // ---------------------------------------------------------------- 1. the platform, as the engine's admin set it up
  const pl = (await call('/api/lp/platform?fresh=1')).body;
  check('platform: engine qf on devnet, ready, quoted in SOL', ['qf', 'devnet', true, 'SOL'], [pl.engine, pl.cluster, pl.ready, pl.platform?.quote.symbol]);
  check('platform: the server names the devnet v2 deployment the page is built for (the page refuses any other)', [E.DEPLOYMENTS.devnet.curve, E.DEPLOYMENTS.devnet.pool, E.DEPLOYMENTS.devnet.poolFeeReceiver],
    [pl.platform.programs.curve, pl.platform.programs.pool, pl.platform.poolFeeReceiver]);
  check('platform: the economics digest recomputes in the browser', pl.platform.launchEconomicsDigest, economicsDigest(pl.platform.launchEconomics));
  check('platform: fees go to the devnet treasury (a throwaway key standing in for the treasury vault)', ENGINE_TREASURY, pl.platform.feeRecipient);
  check('platform: coin creation and buying are open', [false, false], [pl.platform.createPaused, pl.platform.buyPaused]);

  // ---------------------------------------------------------------- 2. a launch through the app
  const launchBody = { creator: creator.address, baseMint: mint, name: 'App Devnet Dog', symbol: 'ADOG', description: 'TEST_ONLY devnet coin launched by the app\'s end-to-end run', economicsDigest: pl.platform.launchEconomicsDigest };
  const launch = await flow('launch $ADOG', creator, '/api/lp/launch', launchBody, (b) => ({ kind: 'QF_CREATE',
    fields: { name: launchBody.name, symbol: launchBody.symbol, uri: (b.terms as { uri: string }).uri, creator: creator.address, baseMint: mint, quoteMint: E.NATIVE_MINT, ammConfig: pl.platform.ammConfig } }), [mintKey]);
  check('launch: the coin is live in the app', 'LIVE', (await store.getCoin(mint))?.status);
  const again = await call('/api/lp/submit', { intentId: launch.built.intentId, signedTransaction: toBase64(launch.signed) });
  check('launch: the same signed transaction is not relayed twice', 'ALREADY_SUBMITTED', again.body?.error?.code);
  const [mintAcc] = await chain.read([mint]);
  const launched = (await E.readCoin(chain.read, mint, E.NATIVE_MINT))!.launch;
  check('launch: Token-2022 coin, its launch\'s full supply, no mint or freeze authority', [E.TOKEN_2022, launched.config.totalSupply, null, null],
    (({ program, supply, mintAuthority, freezeAuthority }) => [program, supply, mintAuthority, freezeAuthority])(E.decodeMint(mintAcc!)));
  check(`launch: the coin carries the ${PRESET} curve (all seven settings)`, preset, launched.config);

  // ---------------------------------------------------------------- 3. curve trades, then a buy that completes the curve
  await trade(mint, alice, `alice buys ${SOL(sol(50_000_000n))} on the curve`, 'buy', sol(50_000_000n), 'CURVE');
  await trade(mint, alice, 'alice sells a third on the curve', 'sell', (await coinBalance(alice.address, mint)) / 3n, 'CURVE');
  const last = await trade(mint, bob, `bob buys out the curve (offers ${SOL(sol(900_000_000n))})`, 'buy', sol(900_000_000n), 'CURVE');
  check('the last buy completes the curve and pays only for what was left', true, last.completesCurve && BigInt(last.amountIn) < sol(900_000_000n));
  const onChain = (await E.readCoin(chain.decisionRead!, mint, E.NATIVE_MINT))!.launch;
  check('on chain (finalized, both RPCs agree): the curve is complete and every curve coin is sold', ['Complete', true],
    [onChain.status, onChain.baseSold === onChain.config.curveSupply]);
  check('a quote on a full curve is refused as input, not a fault', 'CURVE_COMPLETE', (await call('/api/lp/quote', { mint, side: 'buy', amountIn: '1000' })).body?.error?.code);
  stopHere('after-buyout');

  // ---------------------------------------------------------------- 4. graduation by the crank, then the pool
  let coin = (await store.getCoin(mint))!;
  for (let k = 0; coin.status !== 'GRADUATED' && k < 20; k++) { await indexPass(t.d); coin = (await store.getCoin(mint))!; if (coin.status !== 'GRADUATED') await sleep(3_000); }
  check('the crank graduated the coin and the app follows it', 'GRADUATED', coin.status);
  check('the crank recorded its graduation transaction', true, !!coin.graduateSig);
  if (coin.graduateSig) {
    t.evidence.steps.push({ step: 'graduate (operator crank)', signature: coin.graduateSig });
    const { value: [st] } = await calmRpc(createSolanaRpc(RPC2)).getSignatureStatuses([coin.graduateSig as Signature], { searchTransactionHistory: true }).send();
    check('the graduation transaction succeeded (read from the second provider)', [true, null], [!!st, st?.err ?? null]);
  }
  check('the coin trades in its own pool', await E.launchPoolAddress(mint), coin.pool);
  stopHere('after-graduation');
  const tv = (await call(`/api/lp/tokens/${mint}?fresh=1`)).body.token;
  check('token view: pool venue, 100% of liquidity locked (LP mint supply 0)', ['GRADUATED', 'POOL', 10_000], [tv.status, tv.live.venue, tv.live.lockedBps]);
  await poolOpen();
  await trade(mint, alice, `alice buys ${SOL(sol(20_000_000n))} in the pool`, 'buy', sol(20_000_000n), 'POOL');
  await trade(mint, alice, 'alice sells half her coins in the pool', 'sell', (await coinBalance(alice.address, mint)) / 2n, 'POOL');
  const midBooks = await coinBooks('before any claim');

  // ---------------------------------------------------------------- 5. claims, the faucet, the books again
  await t.creatorClaims(mint, creator, alice, ['curve', 'pool']);
  await t.platformClaim(mint, ENGINE_TREASURY);
  const fr = await call('/api/lp/faucet', { wallet: newcomer.address });
  if (fr.body?.signature) t.evidence.steps.push({ step: 'faucet: the operator sends test SOL to a new wallet', signature: fr.body.signature });
  check('faucet: a new wallet gets test SOL from the operator', [200, ENGINE_FAUCET.lamports.toString()], [fr.status, (await chain.lamports(newcomer.address)).toString()]);
  const books = await coinBooks('after every claim');
  const st = (await call(`/api/lp/tokens/${mint}`)).body.token.stats;
  check('stats: five trades from two traders', [5, 2], [st.count, st.traders]);
  // ---------------------------------------------------------------- 6. bob sells his coins into the pool, so most of the
  // buy-out comes back to the operator instead of staying in a test coin's pool
  const bobBefore = await chain.lamports(bob.address);
  await trade(mint, bob, 'bob sells all his coins in the pool', 'sell', await coinBalance(bob.address, mint), 'POOL');
  check('bob\'s sell paid him SOL from the pool', true, (await chain.lamports(bob.address)) > bobBefore);
  const endBooks = await coinBooks('after bob sells');
  return { midBooks, books, endBooks };
}

/** Waits until the coin's pool takes quotes (it opens a moment after graduation). */
async function poolOpen() {
  for (let k = 0; (await call('/api/lp/quote', { mint, side: 'buy', amountIn: '1000' })).body?.error?.code === 'POOL_NOT_OPEN'; k++) { if (k > 60) throw new Error('pool did not open'); await sleep(1_000); }
}

/** Every run wallet that still holds the coin sells it back through the app, whether the run passed, failed or stopped,
 *  so a buy-out does not stay stranded with a key the run is about to forget: on the curve while it still trades, in the
 *  pool once the coin has graduated (a sold-out curve is first graduated by the crank). Best effort: a sell that fails is
 *  recorded as a step and the cleanup goes on. */
async function sellBack() {
  for (const [who, k] of [['bob', bob], ['alice', alice]] as const) {
    try {
      const held = await coinBalance(k.address, mint);
      if (held === 0n) continue;
      let status = (await E.readCoin(chain.read, mint, E.NATIVE_MINT))?.launch.status;
      for (let n = 0; status === 'Complete' && n < 20; n++) {
        await indexPass(t.d);
        if ((await store.getCoin(mint))?.status === 'GRADUATED') status = 'Graduated'; else await sleep(3_000);
      }
      if (status === 'Complete') throw new Error('the curve is sold out but the coin did not graduate');
      if (status === 'Graduated') await poolOpen();
      await trade(mint, k, `cleanup: ${who} sells every coin left in the wallet`, 'sell', held, status === 'Graduated' ? 'POOL' : 'CURVE');
    } catch (e) {
      t.evidence.steps.push({ step: `cleanup: ${who}'s coins were not sold back`, signature: `NOT SOLD: ${(e as Error).message.slice(0, 160)}` });
      console.log(`      cleanup: ${who}'s coins were not sold back: ${(e as Error).message}`);
    }
  }
}

/** Every wallet made for the run gives its test SOL back to the operator, whether the run passed, failed or stopped. */
async function giveBack() {
  for (const [who, k] of [['creator', creator], ['alice', alice], ['bob', bob], ['the faucet\'s newcomer', newcomer]] as const) {
    const bal = await chain.lamports(k.address).catch(() => 0n);
    if (bal <= 5_000n) continue;
    const signature = await kitChain(RPC, k, log).sendAsOperator([E.transferSolIx(k.address, operator!.address, bal - 5_000n)], 1_000)
      .catch((e) => `NOT RETURNED: ${(e as Error).message.slice(0, 120)}`);
    t.evidence.steps.push({ step: `${who} returns ${SOL(bal - 5_000n)} to the operator`, signature });
    console.log(`      ${who} returns ${SOL(bal - 5_000n)} to the operator: ${signature}`);
  }
}

const mint = mintKey.address;
let result: Awaited<ReturnType<typeof run>> | { error: string };
try { result = await run(); } catch (e) { result = { error: (e as Error).stack ?? String(e) }; console.error(result.error); check('the run finished', 'finished', 'stopped'); }
await sellBack();
await giveBack();
const cost = startLamports - await chain.lamports(operator.address);
console.log(`      the run cost the operator ${SOL(cost)} (what stays in the coin's locked pool, the graduation fee and the platform's fee share paid to the devnet treasury, rent and network fees)`);
t.finish(out, { cluster, preset: PRESET, ...(STOP ? { stoppedOnPurpose: STOP } : {}), rpc: new URL(RPC).origin, rpc2: new URL(RPC2).origin, operator: operator.address, operatorCostLamports: cost.toString(),
  coin: mint, ...result });
