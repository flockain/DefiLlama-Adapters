const ADDRESSES = require('../helper/coreAssets.json')
const { AbiCoder, keccak256 } = require('ethers')

// Uniswap v4 TickMath.getSqrtPriceAtTick, same integer form used by the Sentry adapter.
const TICK_MULTIPLIERS = [
  0xfffcb933bd6fad37aa2d162d1a594001n, 0xfff97272373d413259a46990580e213an,
  0xfff2e50f5f656932ef12357cf3c7fdccn, 0xffe5caca7e10e4e61c3624eaa0941cd0n,
  0xffcb9843d60f6159c9db58835c926644n, 0xff973b41fa98c081472e6896dfb254c0n,
  0xff2ea16466c96a3843ec78b326b52861n, 0xfe5dee046a99a2a811c461f1969c3053n,
  0xfcbe86c7900a88aedcffc83b479aa3a4n, 0xf987a7253ac413176f2b074cf7815e54n,
  0xf3392b0822b70005940c7a398e4b70f3n, 0xe7159475a2c29b7443b29c7fa6e889d9n,
  0xd097f3bdfd2022b8845ad8f792aa5825n, 0xa9f746462d870fdf8a65dc1f90e061e5n,
  0x70d869a156d2a1b890bb3df62baf32f7n, 0x31be135f97d08fd981231505542fcfa6n,
  0x9aa508b5b7a84e1c677de54f3e99bc9n, 0x5d6af8dedb81196699c329225ee604n,
  0x2216e584f5fa1ea926041bedfe98n, 0x48a170391f7dc42444e8fa2n,
]
const Q96 = 1n << 96n

function sqrtPriceAtTick(tick) {
  const absTick = Math.abs(tick)
  let price = 1n << 128n
  TICK_MULTIPLIERS.forEach((multiplier, bit) => {
    if (absTick & (1 << bit)) price = (price * multiplier) >> 128n
  })
  if (tick > 0) price = ((1n << 256n) - 1n) / price
  return (price + (1n << 32n) - 1n) >> 32n
}

function quoteReserve(liquidity, sqrtPriceX96, tickLower, tickUpper, quoteIsCurrency1) {
  const lower = sqrtPriceAtTick(tickLower)
  const upper = sqrtPriceAtTick(tickUpper)
  const price = sqrtPriceX96 < lower ? lower : sqrtPriceX96 > upper ? upper : sqrtPriceX96
  return quoteIsCurrency1
    ? liquidity * (price - lower) / Q96
    : liquidity * Q96 * (upper - price) / upper / price
}

// Inkubator (https://www.inkubator.tech) launches coins on Ink into Uniswap v4 pools.
// Addresses are the live pad set in https://github.com/flockain/inkubator
// (lib/inkPadAddresses.js and lib/inkubatorDeployment.js). Previous factories are
// not launch targets, but the site still resolves their coins, so their locked
// positions are included.
const FACTORIES = [
  '0xcf1E27613DcB4BA2D09c3eACD3789ad90272612b', // current createAndBuy factory
  '0x62605972F8d121cBA8b8842c054B034966f57DAF', // previous withdrawal factory
  '0xa975Da007Bf0E9Cd9D3fad40b2604497CB955424', // earlier create-only factory
  '0x30CdDf822aa5c35f3bd07C10D443840F18c351d5',
  '0xFcCD444dA27f5cfa3Fe579deAcf831f32300d701', // older createAndBuy factory
  '0x9aA0F25Eea806919dAdA24771411898797fdba03', // retired factory
]

// Uniswap v4 StateView on Ink, same address the pad and the Sentry adapter use.
const STATE_VIEW = '0x76Fd297e2D437cd7f76d50F01AfE6160f86e9990'
const ZERO_SALT = '0x' + '0'.repeat(64)

// External quote assets. Coins launched by Inkubator can themselves be a quote;
// those are launched tokens, so their side of a child pool is not counted.
const QUOTES = new Set([
  ADDRESSES.null,
  ADDRESSES.ink.WETH,
  ADDRESSES.ink.USDC,
  ADDRESSES.ink.USDT0,
  ADDRESSES.ink.KBTC,
  ADDRESSES.ink.GHO,
].map((address) => address.toLowerCase()))

const ABI = {
  allTokensLength: 'uint256:allTokensLength',
  allTokens: 'function allTokens(uint256) view returns (address)',
  launches: 'function launches(address) view returns (address token, address creator, string metadataUri, uint24 fee, int24 tickSpacing, bool exists, address quote)',
  poolKeyOf: 'function poolKeyOf(address) view returns (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)',
  curveCount: 'function curveCount(address) view returns (uint256)',
  curveAt: 'function curveAt(address token, uint256 index) view returns (int24 tickLower, int24 tickUpper, uint256 shares)',
  getSlot0: 'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  getPositionInfo: 'function getPositionInfo(bytes32 poolId, address owner, int24 tickLower, int24 tickUpper, bytes32 salt) view returns (uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128)',
}

const coder = AbiCoder.defaultAbiCoder()

function poolId(key) {
  return keccak256(coder.encode(
    ['address', 'address', 'uint24', 'int24', 'address'],
    [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
  ))
}

// The factory stores curve ticks in launch-token price space. Pool ticks are
// negated when the launched token is currency1.
function orientTicks(curve, tokenIsCurrency0) {
  const tickLower = Number(curve.tickLower ?? curve[0])
  const tickUpper = Number(curve.tickUpper ?? curve[1])
  if (tokenIsCurrency0) return { tickLower, tickUpper }
  return { tickLower: -tickUpper, tickUpper: -tickLower }
}

async function tvl(api) {
  for (const factory of FACTORIES) {
    const tokens = await api.fetchList({
      target: factory,
      lengthAbi: ABI.allTokensLength,
      itemAbi: ABI.allTokens,
    })
    if (!tokens.length) continue

    const [launches, keys, curveCounts] = await Promise.all([
      api.multiCall({ abi: ABI.launches, target: factory, calls: tokens }),
      api.multiCall({ abi: ABI.poolKeyOf, target: factory, calls: tokens }),
      api.multiCall({ abi: ABI.curveCount, target: factory, calls: tokens }),
    ])

    const curveCalls = []
    const curveOwners = []
    tokens.forEach((token, i) => {
      const count = Number(curveCounts[i])
      for (let index = 0; index < count; index++) {
        curveCalls.push({ target: factory, params: [token, index] })
        curveOwners.push(i)
      }
    })
    if (!curveCalls.length) continue

    const curves = await api.multiCall({ abi: ABI.curveAt, calls: curveCalls })
    const ids = keys.map((key) => poolId(key))
    const slot0s = await api.multiCall({
      abi: ABI.getSlot0,
      target: STATE_VIEW,
      calls: ids,
    })

    const positionCalls = curves.map((curve, i) => {
      const tokenIndex = curveOwners[i]
      const token = tokens[tokenIndex]
      const key = keys[tokenIndex]
      const tokenIsCurrency0 = key.currency0.toLowerCase() === token.toLowerCase()
      const range = orientTicks(curve, tokenIsCurrency0)
      return {
        target: STATE_VIEW,
        params: [ids[tokenIndex], factory, range.tickLower, range.tickUpper, ZERO_SALT],
        tokenIndex,
        range,
      }
    })

    const infos = await api.multiCall({
      abi: ABI.getPositionInfo,
      calls: positionCalls.map(({ target, params }) => ({ target, params })),
    })

    infos.forEach((info, i) => {
      const liquidity = BigInt(info.liquidity ?? info[0] ?? 0)
      if (!liquidity) return
      const { tokenIndex, range } = positionCalls[i]
      const launch = launches[tokenIndex]
      const exists = launch.exists ?? launch[5]
      if (!exists) return
      const quote = String(launch.quote ?? launch[6] ?? '').toLowerCase()
      if (!QUOTES.has(quote)) return
      const slot = slot0s[tokenIndex]
      const sqrtPriceX96 = BigInt(slot.sqrtPriceX96 ?? slot[0] ?? 0)
      if (!sqrtPriceX96) return
      const key = keys[tokenIndex]
      const quoteIsCurrency1 = key.currency1.toLowerCase() === quote
      const amount = quoteReserve(liquidity, sqrtPriceX96, range.tickLower, range.tickUpper, quoteIsCurrency1)
      if (amount > 0n) api.add(quote, amount.toString())
    })
  }

  return api.getBalances()
}

module.exports = {
  methodology: 'TVL is the external quote asset (WETH, kBTC, USDC and the other Ink assets the pad accepts) locked in the Uniswap v4 positions owned by Inkubator launch factories. Each factory lists its coins on chain. Curve ticks are read from the factory, oriented into pool tick space, and each position reserve is derived from StateView liquidity and the pool price. Launched coins are excluded, including when one Inkubator coin is the quote asset of another. Accrued fees and the platform wallet are excluded. These pools are also counted by the Uniswap v4 adapter.',
  doublecounted: true,
  start: '2026-12-17', // first Ink pad factory deployment, 2026-12-17 15:35 UTC
  ink: { tvl },
}
