// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// ---- contracts/lib/FullMath.sol ----
/// @title Contains 512-bit math functions
/// @notice Facilitates multiplication and division that can have overflow of an intermediate value without any loss of precision
/// @dev Handles "phantom overflow" i.e., allows multiplication and division where an intermediate value overflows 256 bits
library FullMath {
    /// @notice Calculates floor(a×b÷denominator) with full precision. Throws if result overflows a uint256 or denominator == 0
    /// @param a The multiplicand
    /// @param b The multiplier
    /// @param denominator The divisor
    /// @return result The 256-bit result
    /// @dev Credit to Remco Bloemen under MIT license https://xn--2-umb.com/21/muldiv
    function mulDiv(
        uint256 a,
        uint256 b,
        uint256 denominator
    ) internal pure returns (uint256 result) {
        // 512-bit multiply [prod1 prod0] = a * b
        // Compute the product mod 2**256 and mod 2**256 - 1
        // then use the Chinese Remainder Theorem to reconstruct
        // the 512 bit result. The result is stored in two 256
        // variables such that product = prod1 * 2**256 + prod0
        uint256 prod0; // Least significant 256 bits of the product
        uint256 prod1; // Most significant 256 bits of the product
        assembly {
            let mm := mulmod(a, b, not(0))
            prod0 := mul(a, b)
            prod1 := sub(sub(mm, prod0), lt(mm, prod0))
        }

        // Handle non-overflow cases, 256 by 256 division
        if (prod1 == 0) {
            require(denominator > 0);
            assembly {
                result := div(prod0, denominator)
            }
            return result;
        }

        // Make sure the result is less than 2**256.
        // Also prevents denominator == 0
        require(denominator > prod1);

        ///////////////////////////////////////////////
        // 512 by 256 division.
        ///////////////////////////////////////////////

        // Make division exact by subtracting the remainder from [prod1 prod0]
        // Compute remainder using mulmod
        uint256 remainder;
        assembly {
            remainder := mulmod(a, b, denominator)
        }
        // Subtract 256 bit number from 512 bit number
        assembly {
            prod1 := sub(prod1, gt(remainder, prod0))
            prod0 := sub(prod0, remainder)
        }

        // Factor powers of two out of denominator
        // Compute largest power of two divisor of denominator.
        // Always >= 1.
        uint256 twos = denominator & (~denominator + 1);
        // Divide denominator by power of two
        assembly {
            denominator := div(denominator, twos)
        }

        // Divide [prod1 prod0] by the factors of two
        assembly {
            prod0 := div(prod0, twos)
        }
        // Shift in bits from prod1 into prod0. For this we need
        // to flip `twos` such that it is 2**256 / twos.
        // If twos is zero, then it becomes one
        assembly {
            twos := add(div(sub(0, twos), twos), 1)
        }
        prod0 |= prod1 * twos;

        // Invert denominator mod 2**256
        // Now that denominator is an odd number, it has an inverse
        // modulo 2**256 such that denominator * inv = 1 mod 2**256.
        // Compute the inverse by starting with a seed that is correct
        // correct for four bits. That is, denominator * inv = 1 mod 2**4
        uint256 inv = (3 * denominator) ^ 2;
        // Now use Newton-Raphson iteration to improve the precision.
        // Thanks to Hensel's lifting lemma, this also works in modular
        // arithmetic, doubling the correct bits in each step.
        inv *= 2 - denominator * inv; // inverse mod 2**8
        inv *= 2 - denominator * inv; // inverse mod 2**16
        inv *= 2 - denominator * inv; // inverse mod 2**32
        inv *= 2 - denominator * inv; // inverse mod 2**64
        inv *= 2 - denominator * inv; // inverse mod 2**128
        inv *= 2 - denominator * inv; // inverse mod 2**256

        // Because the division is now exact we can divide by multiplying
        // with the modular inverse of denominator. This will give us the
        // correct result modulo 2**256. Since the precoditions guarantee
        // that the outcome is less than 2**256, this is the final result.
        // We don't need to compute the high bits of the result and prod1
        // is no longer required.
        result = prod0 * inv;
        return result;
    }

    /// @notice Calculates ceil(a×b÷denominator) with full precision. Throws if result overflows a uint256 or denominator == 0
    /// @param a The multiplicand
    /// @param b The multiplier
    /// @param denominator The divisor
    /// @return result The 256-bit result
    function mulDivRoundingUp(
        uint256 a,
        uint256 b,
        uint256 denominator
    ) internal pure returns (uint256 result) {
        result = mulDiv(a, b, denominator);
        if (mulmod(a, b, denominator) > 0) {
            require(result < type(uint256).max);
            result++;
        }
    }
}

// ---- contracts/lib/TickMath.sol ----
/// @title Math library for computing sqrt prices from ticks and vice versa
/// @notice Computes sqrt price for ticks of size 1.0001, i.e. sqrt(1.0001^tick) as fixed point Q64.96 numbers. Supports
/// prices between 2**-128 and 2**128
library TickMath {
    /// @dev The minimum tick that may be passed to #getSqrtRatioAtTick computed from log base 1.0001 of 2**-128
    int24 internal constant MIN_TICK = -887272;
    /// @dev The maximum tick that may be passed to #getSqrtRatioAtTick computed from log base 1.0001 of 2**128
    int24 internal constant MAX_TICK = -MIN_TICK;

    /// @dev The minimum value that can be returned from #getSqrtRatioAtTick. Equivalent to getSqrtRatioAtTick(MIN_TICK)
    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    /// @dev The maximum value that can be returned from #getSqrtRatioAtTick. Equivalent to getSqrtRatioAtTick(MAX_TICK)
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    /// @notice Calculates sqrt(1.0001^tick) * 2^96
    /// @dev Throws if |tick| > max tick
    /// @param tick The input tick for the above formula
    /// @return sqrtPriceX96 A Fixed point Q64.96 number representing the sqrt of the ratio of the two assets (token1/token0)
    /// at the given tick
    function getSqrtRatioAtTick(int24 tick) internal pure returns (uint160 sqrtPriceX96) {
        uint256 absTick = tick < 0 ? uint256(-int256(tick)) : uint256(int256(tick));
        require(absTick <= uint256(int256(MAX_TICK)), 'T');

        uint256 ratio = absTick & 0x1 != 0 ? 0xfffcb933bd6fad37aa2d162d1a594001 : 0x100000000000000000000000000000000;
        if (absTick & 0x2 != 0) ratio = (ratio * 0xfff97272373d413259a46990580e213a) >> 128;
        if (absTick & 0x4 != 0) ratio = (ratio * 0xfff2e50f5f656932ef12357cf3c7fdcc) >> 128;
        if (absTick & 0x8 != 0) ratio = (ratio * 0xffe5caca7e10e4e61c3624eaa0941cd0) >> 128;
        if (absTick & 0x10 != 0) ratio = (ratio * 0xffcb9843d60f6159c9db58835c926644) >> 128;
        if (absTick & 0x20 != 0) ratio = (ratio * 0xff973b41fa98c081472e6896dfb254c0) >> 128;
        if (absTick & 0x40 != 0) ratio = (ratio * 0xff2ea16466c96a3843ec78b326b52861) >> 128;
        if (absTick & 0x80 != 0) ratio = (ratio * 0xfe5dee046a99a2a811c461f1969c3053) >> 128;
        if (absTick & 0x100 != 0) ratio = (ratio * 0xfcbe86c7900a88aedcffc83b479aa3a4) >> 128;
        if (absTick & 0x200 != 0) ratio = (ratio * 0xf987a7253ac413176f2b074cf7815e54) >> 128;
        if (absTick & 0x400 != 0) ratio = (ratio * 0xf3392b0822b70005940c7a398e4b70f3) >> 128;
        if (absTick & 0x800 != 0) ratio = (ratio * 0xe7159475a2c29b7443b29c7fa6e889d9) >> 128;
        if (absTick & 0x1000 != 0) ratio = (ratio * 0xd097f3bdfd2022b8845ad8f792aa5825) >> 128;
        if (absTick & 0x2000 != 0) ratio = (ratio * 0xa9f746462d870fdf8a65dc1f90e061e5) >> 128;
        if (absTick & 0x4000 != 0) ratio = (ratio * 0x70d869a156d2a1b890bb3df62baf32f7) >> 128;
        if (absTick & 0x8000 != 0) ratio = (ratio * 0x31be135f97d08fd981231505542fcfa6) >> 128;
        if (absTick & 0x10000 != 0) ratio = (ratio * 0x9aa508b5b7a84e1c677de54f3e99bc9) >> 128;
        if (absTick & 0x20000 != 0) ratio = (ratio * 0x5d6af8dedb81196699c329225ee604) >> 128;
        if (absTick & 0x40000 != 0) ratio = (ratio * 0x2216e584f5fa1ea926041bedfe98) >> 128;
        if (absTick & 0x80000 != 0) ratio = (ratio * 0x48a170391f7dc42444e8fa2) >> 128;

        if (tick > 0) ratio = type(uint256).max / ratio;

        // this divides by 1<<32 rounding up to go from a Q128.128 to a Q128.96.
        // we then downcast because we know the result always fits within 160 bits due to our tick input constraint
        // we round up in the division so getTickAtSqrtRatio of the output price is always consistent
        sqrtPriceX96 = uint160((ratio >> 32) + (ratio % (1 << 32) == 0 ? 0 : 1));
    }

    /// @notice Calculates the greatest tick value such that getRatioAtTick(tick) <= ratio
    /// @dev Throws in case sqrtPriceX96 < MIN_SQRT_RATIO, as MIN_SQRT_RATIO is the lowest value getRatioAtTick may
    /// ever return.
    /// @param sqrtPriceX96 The sqrt ratio for which to compute the tick as a Q64.96
    /// @return tick The greatest tick for which the ratio is less than or equal to the input ratio
    function getTickAtSqrtRatio(uint160 sqrtPriceX96) internal pure returns (int24 tick) {
        // second inequality must be < because the price can never reach the price at the max tick
        require(sqrtPriceX96 >= MIN_SQRT_RATIO && sqrtPriceX96 < MAX_SQRT_RATIO, 'R');
        uint256 ratio = uint256(sqrtPriceX96) << 32;

        uint256 r = ratio;
        uint256 msb = 0;

        assembly {
            let f := shl(7, gt(r, 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF))
            msb := or(msb, f)
            r := shr(f, r)
        }
        assembly {
            let f := shl(6, gt(r, 0xFFFFFFFFFFFFFFFF))
            msb := or(msb, f)
            r := shr(f, r)
        }
        assembly {
            let f := shl(5, gt(r, 0xFFFFFFFF))
            msb := or(msb, f)
            r := shr(f, r)
        }
        assembly {
            let f := shl(4, gt(r, 0xFFFF))
            msb := or(msb, f)
            r := shr(f, r)
        }
        assembly {
            let f := shl(3, gt(r, 0xFF))
            msb := or(msb, f)
            r := shr(f, r)
        }
        assembly {
            let f := shl(2, gt(r, 0xF))
            msb := or(msb, f)
            r := shr(f, r)
        }
        assembly {
            let f := shl(1, gt(r, 0x3))
            msb := or(msb, f)
            r := shr(f, r)
        }
        assembly {
            let f := gt(r, 0x1)
            msb := or(msb, f)
        }

        if (msb >= 128) r = ratio >> (msb - 127);
        else r = ratio << (127 - msb);

        int256 log_2 = (int256(msb) - 128) << 64;

        assembly {
            r := shr(127, mul(r, r))
            let f := shr(128, r)
            log_2 := or(log_2, shl(63, f))
            r := shr(f, r)
        }
        assembly {
            r := shr(127, mul(r, r))
            let f := shr(128, r)
            log_2 := or(log_2, shl(62, f))
            r := shr(f, r)
        }
        assembly {
            r := shr(127, mul(r, r))
            let f := shr(128, r)
            log_2 := or(log_2, shl(61, f))
            r := shr(f, r)
        }
        assembly {
            r := shr(127, mul(r, r))
            let f := shr(128, r)
            log_2 := or(log_2, shl(60, f))
            r := shr(f, r)
        }
        assembly {
            r := shr(127, mul(r, r))
            let f := shr(128, r)
            log_2 := or(log_2, shl(59, f))
            r := shr(f, r)
        }
        assembly {
            r := shr(127, mul(r, r))
            let f := shr(128, r)
            log_2 := or(log_2, shl(58, f))
            r := shr(f, r)
        }
        assembly {
            r := shr(127, mul(r, r))
            let f := shr(128, r)
            log_2 := or(log_2, shl(57, f))
            r := shr(f, r)
        }
        assembly {
            r := shr(127, mul(r, r))
            let f := shr(128, r)
            log_2 := or(log_2, shl(56, f))
            r := shr(f, r)
        }
        assembly {
            r := shr(127, mul(r, r))
            let f := shr(128, r)
            log_2 := or(log_2, shl(55, f))
            r := shr(f, r)
        }
        assembly {
            r := shr(127, mul(r, r))
            let f := shr(128, r)
            log_2 := or(log_2, shl(54, f))
            r := shr(f, r)
        }
        assembly {
            r := shr(127, mul(r, r))
            let f := shr(128, r)
            log_2 := or(log_2, shl(53, f))
            r := shr(f, r)
        }
        assembly {
            r := shr(127, mul(r, r))
            let f := shr(128, r)
            log_2 := or(log_2, shl(52, f))
            r := shr(f, r)
        }
        assembly {
            r := shr(127, mul(r, r))
            let f := shr(128, r)
            log_2 := or(log_2, shl(51, f))
            r := shr(f, r)
        }
        assembly {
            r := shr(127, mul(r, r))
            let f := shr(128, r)
            log_2 := or(log_2, shl(50, f))
        }

        int256 log_sqrt10001 = log_2 * 255738958999603826347141; // 128.128 number

        int24 tickLow = int24((log_sqrt10001 - 3402992956809132418596140100660247210) >> 128);
        int24 tickHi = int24((log_sqrt10001 + 291339464771989622907027621153398088495) >> 128);

        tick = tickLow == tickHi ? tickLow : getSqrtRatioAtTick(tickHi) <= sqrtPriceX96 ? tickHi : tickLow;
    }
}

// ---- @uniswap/v3-core/contracts/interfaces/pool/IUniswapV3PoolImmutables.sol ----
/// @title Pool state that never changes
/// @notice These parameters are fixed for a pool forever, i.e., the methods will always return the same values
interface IUniswapV3PoolImmutables {
    /// @notice The contract that deployed the pool, which must adhere to the IUniswapV3Factory interface
    /// @return The contract address
    function factory() external view returns (address);

    /// @notice The first of the two tokens of the pool, sorted by address
    /// @return The token contract address
    function token0() external view returns (address);

    /// @notice The second of the two tokens of the pool, sorted by address
    /// @return The token contract address
    function token1() external view returns (address);

    /// @notice The pool's fee in hundredths of a bip, i.e. 1e-6
    /// @return The fee
    function fee() external view returns (uint24);

    /// @notice The pool tick spacing
    /// @dev Ticks can only be used at multiples of this value, minimum of 1 and always positive
    /// e.g.: a tickSpacing of 3 means ticks can be initialized every 3rd tick, i.e., ..., -6, -3, 0, 3, 6, ...
    /// This value is an int24 to avoid casting even though it is always positive.
    /// @return The tick spacing
    function tickSpacing() external view returns (int24);

    /// @notice The maximum amount of position liquidity that can use any tick in the range
    /// @dev This parameter is enforced per tick to prevent liquidity from overflowing a uint128 at any point, and
    /// also prevents out-of-range liquidity from being used to prevent adding in-range liquidity to a pool
    /// @return The max amount of liquidity per tick
    function maxLiquidityPerTick() external view returns (uint128);
}

// ---- @uniswap/v3-core/contracts/interfaces/pool/IUniswapV3PoolState.sol ----
/// @title Pool state that can change
/// @notice These methods compose the pool's state, and can change with any frequency including multiple times
/// per transaction
interface IUniswapV3PoolState {
    /// @notice The 0th storage slot in the pool stores many values, and is exposed as a single method to save gas
    /// when accessed externally.
    /// @return sqrtPriceX96 The current price of the pool as a sqrt(token1/token0) Q64.96 value
    /// tick The current tick of the pool, i.e. according to the last tick transition that was run.
    /// This value may not always be equal to SqrtTickMath.getTickAtSqrtRatio(sqrtPriceX96) if the price is on a tick
    /// boundary.
    /// observationIndex The index of the last oracle observation that was written,
    /// observationCardinality The current maximum number of observations stored in the pool,
    /// observationCardinalityNext The next maximum number of observations, to be updated when the observation.
    /// feeProtocol The protocol fee for both tokens of the pool.
    /// Encoded as two 4 bit values, where the protocol fee of token1 is shifted 4 bits and the protocol fee of token0
    /// is the lower 4 bits. Used as the denominator of a fraction of the swap fee, e.g. 4 means 1/4th of the swap fee.
    /// unlocked Whether the pool is currently locked to reentrancy
    function slot0()
        external
        view
        returns (
            uint160 sqrtPriceX96,
            int24 tick,
            uint16 observationIndex,
            uint16 observationCardinality,
            uint16 observationCardinalityNext,
            uint8 feeProtocol,
            bool unlocked
        );

    /// @notice The fee growth as a Q128.128 fees of token0 collected per unit of liquidity for the entire life of the pool
    /// @dev This value can overflow the uint256
    function feeGrowthGlobal0X128() external view returns (uint256);

    /// @notice The fee growth as a Q128.128 fees of token1 collected per unit of liquidity for the entire life of the pool
    /// @dev This value can overflow the uint256
    function feeGrowthGlobal1X128() external view returns (uint256);

    /// @notice The amounts of token0 and token1 that are owed to the protocol
    /// @dev Protocol fees will never exceed uint128 max in either token
    function protocolFees() external view returns (uint128 token0, uint128 token1);

    /// @notice The currently in range liquidity available to the pool
    /// @dev This value has no relationship to the total liquidity across all ticks
    function liquidity() external view returns (uint128);

    /// @notice Look up information about a specific tick in the pool
    /// @param tick The tick to look up
    /// @return liquidityGross the total amount of position liquidity that uses the pool either as tick lower or
    /// tick upper,
    /// liquidityNet how much liquidity changes when the pool price crosses the tick,
    /// feeGrowthOutside0X128 the fee growth on the other side of the tick from the current tick in token0,
    /// feeGrowthOutside1X128 the fee growth on the other side of the tick from the current tick in token1,
    /// tickCumulativeOutside the cumulative tick value on the other side of the tick from the current tick
    /// secondsPerLiquidityOutsideX128 the seconds spent per liquidity on the other side of the tick from the current tick,
    /// secondsOutside the seconds spent on the other side of the tick from the current tick,
    /// initialized Set to true if the tick is initialized, i.e. liquidityGross is greater than 0, otherwise equal to false.
    /// Outside values can only be used if the tick is initialized, i.e. if liquidityGross is greater than 0.
    /// In addition, these values are only relative and must be used only in comparison to previous snapshots for
    /// a specific position.
    function ticks(int24 tick)
        external
        view
        returns (
            uint128 liquidityGross,
            int128 liquidityNet,
            uint256 feeGrowthOutside0X128,
            uint256 feeGrowthOutside1X128,
            int56 tickCumulativeOutside,
            uint160 secondsPerLiquidityOutsideX128,
            uint32 secondsOutside,
            bool initialized
        );

    /// @notice Returns 256 packed tick initialized boolean values. See TickBitmap for more information
    function tickBitmap(int16 wordPosition) external view returns (uint256);

    /// @notice Returns the information about a position by the position's key
    /// @param key The position's key is a hash of a preimage composed by the owner, tickLower and tickUpper
    /// @return _liquidity The amount of liquidity in the position,
    /// Returns feeGrowthInside0LastX128 fee growth of token0 inside the tick range as of the last mint/burn/poke,
    /// Returns feeGrowthInside1LastX128 fee growth of token1 inside the tick range as of the last mint/burn/poke,
    /// Returns tokensOwed0 the computed amount of token0 owed to the position as of the last mint/burn/poke,
    /// Returns tokensOwed1 the computed amount of token1 owed to the position as of the last mint/burn/poke
    function positions(bytes32 key)
        external
        view
        returns (
            uint128 _liquidity,
            uint256 feeGrowthInside0LastX128,
            uint256 feeGrowthInside1LastX128,
            uint128 tokensOwed0,
            uint128 tokensOwed1
        );

    /// @notice Returns data about a specific observation index
    /// @param index The element of the observations array to fetch
    /// @dev You most likely want to use #observe() instead of this method to get an observation as of some amount of time
    /// ago, rather than at a specific index in the array.
    /// @return blockTimestamp The timestamp of the observation,
    /// Returns tickCumulative the tick multiplied by seconds elapsed for the life of the pool as of the observation timestamp,
    /// Returns secondsPerLiquidityCumulativeX128 the seconds per in range liquidity for the life of the pool as of the observation timestamp,
    /// Returns initialized whether the observation has been initialized and the values are safe to use
    function observations(uint256 index)
        external
        view
        returns (
            uint32 blockTimestamp,
            int56 tickCumulative,
            uint160 secondsPerLiquidityCumulativeX128,
            bool initialized
        );
}

// ---- @uniswap/v3-core/contracts/interfaces/pool/IUniswapV3PoolDerivedState.sol ----
/// @title Pool state that is not stored
/// @notice Contains view functions to provide information about the pool that is computed rather than stored on the
/// blockchain. The functions here may have variable gas costs.
interface IUniswapV3PoolDerivedState {
    /// @notice Returns the cumulative tick and liquidity as of each timestamp `secondsAgo` from the current block timestamp
    /// @dev To get a time weighted average tick or liquidity-in-range, you must call this with two values, one representing
    /// the beginning of the period and another for the end of the period. E.g., to get the last hour time-weighted average tick,
    /// you must call it with secondsAgos = [3600, 0].
    /// @dev The time weighted average tick represents the geometric time weighted average price of the pool, in
    /// log base sqrt(1.0001) of token1 / token0. The TickMath library can be used to go from a tick value to a ratio.
    /// @param secondsAgos From how long ago each cumulative tick and liquidity value should be returned
    /// @return tickCumulatives Cumulative tick values as of each `secondsAgos` from the current block timestamp
    /// @return secondsPerLiquidityCumulativeX128s Cumulative seconds per liquidity-in-range value as of each `secondsAgos` from the current block
    /// timestamp
    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s);

    /// @notice Returns a snapshot of the tick cumulative, seconds per liquidity and seconds inside a tick range
    /// @dev Snapshots must only be compared to other snapshots, taken over a period for which a position existed.
    /// I.e., snapshots cannot be compared if a position is not held for the entire period between when the first
    /// snapshot is taken and the second snapshot is taken.
    /// @param tickLower The lower tick of the range
    /// @param tickUpper The upper tick of the range
    /// @return tickCumulativeInside The snapshot of the tick accumulator for the range
    /// @return secondsPerLiquidityInsideX128 The snapshot of seconds per liquidity for the range
    /// @return secondsInside The snapshot of seconds per liquidity for the range
    function snapshotCumulativesInside(int24 tickLower, int24 tickUpper)
        external
        view
        returns (
            int56 tickCumulativeInside,
            uint160 secondsPerLiquidityInsideX128,
            uint32 secondsInside
        );
}

// ---- @uniswap/v3-core/contracts/interfaces/pool/IUniswapV3PoolActions.sol ----
/// @title Permissionless pool actions
/// @notice Contains pool methods that can be called by anyone
interface IUniswapV3PoolActions {
    /// @notice Sets the initial price for the pool
    /// @dev Price is represented as a sqrt(amountToken1/amountToken0) Q64.96 value
    /// @param sqrtPriceX96 the initial sqrt price of the pool as a Q64.96
    function initialize(uint160 sqrtPriceX96) external;

    /// @notice Adds liquidity for the given recipient/tickLower/tickUpper position
    /// @dev The caller of this method receives a callback in the form of IUniswapV3MintCallback#uniswapV3MintCallback
    /// in which they must pay any token0 or token1 owed for the liquidity. The amount of token0/token1 due depends
    /// on tickLower, tickUpper, the amount of liquidity, and the current price.
    /// @param recipient The address for which the liquidity will be created
    /// @param tickLower The lower tick of the position in which to add liquidity
    /// @param tickUpper The upper tick of the position in which to add liquidity
    /// @param amount The amount of liquidity to mint
    /// @param data Any data that should be passed through to the callback
    /// @return amount0 The amount of token0 that was paid to mint the given amount of liquidity. Matches the value in the callback
    /// @return amount1 The amount of token1 that was paid to mint the given amount of liquidity. Matches the value in the callback
    function mint(
        address recipient,
        int24 tickLower,
        int24 tickUpper,
        uint128 amount,
        bytes calldata data
    ) external returns (uint256 amount0, uint256 amount1);

    /// @notice Collects tokens owed to a position
    /// @dev Does not recompute fees earned, which must be done either via mint or burn of any amount of liquidity.
    /// Collect must be called by the position owner. To withdraw only token0 or only token1, amount0Requested or
    /// amount1Requested may be set to zero. To withdraw all tokens owed, caller may pass any value greater than the
    /// actual tokens owed, e.g. type(uint128).max. Tokens owed may be from accumulated swap fees or burned liquidity.
    /// @param recipient The address which should receive the fees collected
    /// @param tickLower The lower tick of the position for which to collect fees
    /// @param tickUpper The upper tick of the position for which to collect fees
    /// @param amount0Requested How much token0 should be withdrawn from the fees owed
    /// @param amount1Requested How much token1 should be withdrawn from the fees owed
    /// @return amount0 The amount of fees collected in token0
    /// @return amount1 The amount of fees collected in token1
    function collect(
        address recipient,
        int24 tickLower,
        int24 tickUpper,
        uint128 amount0Requested,
        uint128 amount1Requested
    ) external returns (uint128 amount0, uint128 amount1);

    /// @notice Burn liquidity from the sender and account tokens owed for the liquidity to the position
    /// @dev Can be used to trigger a recalculation of fees owed to a position by calling with an amount of 0
    /// @dev Fees must be collected separately via a call to #collect
    /// @param tickLower The lower tick of the position for which to burn liquidity
    /// @param tickUpper The upper tick of the position for which to burn liquidity
    /// @param amount How much liquidity to burn
    /// @return amount0 The amount of token0 sent to the recipient
    /// @return amount1 The amount of token1 sent to the recipient
    function burn(
        int24 tickLower,
        int24 tickUpper,
        uint128 amount
    ) external returns (uint256 amount0, uint256 amount1);

    /// @notice Swap token0 for token1, or token1 for token0
    /// @dev The caller of this method receives a callback in the form of IUniswapV3SwapCallback#uniswapV3SwapCallback
    /// @param recipient The address to receive the output of the swap
    /// @param zeroForOne The direction of the swap, true for token0 to token1, false for token1 to token0
    /// @param amountSpecified The amount of the swap, which implicitly configures the swap as exact input (positive), or exact output (negative)
    /// @param sqrtPriceLimitX96 The Q64.96 sqrt price limit. If zero for one, the price cannot be less than this
    /// value after the swap. If one for zero, the price cannot be greater than this value after the swap
    /// @param data Any data to be passed through to the callback
    /// @return amount0 The delta of the balance of token0 of the pool, exact when negative, minimum when positive
    /// @return amount1 The delta of the balance of token1 of the pool, exact when negative, minimum when positive
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);

    /// @notice Receive token0 and/or token1 and pay it back, plus a fee, in the callback
    /// @dev The caller of this method receives a callback in the form of IUniswapV3FlashCallback#uniswapV3FlashCallback
    /// @dev Can be used to donate underlying tokens pro-rata to currently in-range liquidity providers by calling
    /// with 0 amount{0,1} and sending the donation amount(s) from the callback
    /// @param recipient The address which will receive the token0 and token1 amounts
    /// @param amount0 The amount of token0 to send
    /// @param amount1 The amount of token1 to send
    /// @param data Any data to be passed through to the callback
    function flash(
        address recipient,
        uint256 amount0,
        uint256 amount1,
        bytes calldata data
    ) external;

    /// @notice Increase the maximum number of price and liquidity observations that this pool will store
    /// @dev This method is no-op if the pool already has an observationCardinalityNext greater than or equal to
    /// the input observationCardinalityNext.
    /// @param observationCardinalityNext The desired minimum number of observations for the pool to store
    function increaseObservationCardinalityNext(uint16 observationCardinalityNext) external;
}

// ---- @uniswap/v3-core/contracts/interfaces/pool/IUniswapV3PoolOwnerActions.sol ----
/// @title Permissioned pool actions
/// @notice Contains pool methods that may only be called by the factory owner
interface IUniswapV3PoolOwnerActions {
    /// @notice Set the denominator of the protocol's % share of the fees
    /// @param feeProtocol0 new protocol fee for token0 of the pool
    /// @param feeProtocol1 new protocol fee for token1 of the pool
    function setFeeProtocol(uint8 feeProtocol0, uint8 feeProtocol1) external;

    /// @notice Collect the protocol fee accrued to the pool
    /// @param recipient The address to which collected protocol fees should be sent
    /// @param amount0Requested The maximum amount of token0 to send, can be 0 to collect fees in only token1
    /// @param amount1Requested The maximum amount of token1 to send, can be 0 to collect fees in only token0
    /// @return amount0 The protocol fee collected in token0
    /// @return amount1 The protocol fee collected in token1
    function collectProtocol(
        address recipient,
        uint128 amount0Requested,
        uint128 amount1Requested
    ) external returns (uint128 amount0, uint128 amount1);
}

// ---- @uniswap/v3-core/contracts/interfaces/pool/IUniswapV3PoolEvents.sol ----
/// @title Events emitted by a pool
/// @notice Contains all events emitted by the pool
interface IUniswapV3PoolEvents {
    /// @notice Emitted exactly once by a pool when #initialize is first called on the pool
    /// @dev Mint/Burn/Swap cannot be emitted by the pool before Initialize
    /// @param sqrtPriceX96 The initial sqrt price of the pool, as a Q64.96
    /// @param tick The initial tick of the pool, i.e. log base 1.0001 of the starting price of the pool
    event Initialize(uint160 sqrtPriceX96, int24 tick);

    /// @notice Emitted when liquidity is minted for a given position
    /// @param sender The address that minted the liquidity
    /// @param owner The owner of the position and recipient of any minted liquidity
    /// @param tickLower The lower tick of the position
    /// @param tickUpper The upper tick of the position
    /// @param amount The amount of liquidity minted to the position range
    /// @param amount0 How much token0 was required for the minted liquidity
    /// @param amount1 How much token1 was required for the minted liquidity
    event Mint(
        address sender,
        address indexed owner,
        int24 indexed tickLower,
        int24 indexed tickUpper,
        uint128 amount,
        uint256 amount0,
        uint256 amount1
    );

    /// @notice Emitted when fees are collected by the owner of a position
    /// @dev Collect events may be emitted with zero amount0 and amount1 when the caller chooses not to collect fees
    /// @param owner The owner of the position for which fees are collected
    /// @param tickLower The lower tick of the position
    /// @param tickUpper The upper tick of the position
    /// @param amount0 The amount of token0 fees collected
    /// @param amount1 The amount of token1 fees collected
    event Collect(
        address indexed owner,
        address recipient,
        int24 indexed tickLower,
        int24 indexed tickUpper,
        uint128 amount0,
        uint128 amount1
    );

    /// @notice Emitted when a position's liquidity is removed
    /// @dev Does not withdraw any fees earned by the liquidity position, which must be withdrawn via #collect
    /// @param owner The owner of the position for which liquidity is removed
    /// @param tickLower The lower tick of the position
    /// @param tickUpper The upper tick of the position
    /// @param amount The amount of liquidity to remove
    /// @param amount0 The amount of token0 withdrawn
    /// @param amount1 The amount of token1 withdrawn
    event Burn(
        address indexed owner,
        int24 indexed tickLower,
        int24 indexed tickUpper,
        uint128 amount,
        uint256 amount0,
        uint256 amount1
    );

    /// @notice Emitted by the pool for any swaps between token0 and token1
    /// @param sender The address that initiated the swap call, and that received the callback
    /// @param recipient The address that received the output of the swap
    /// @param amount0 The delta of the token0 balance of the pool
    /// @param amount1 The delta of the token1 balance of the pool
    /// @param sqrtPriceX96 The sqrt(price) of the pool after the swap, as a Q64.96
    /// @param liquidity The liquidity of the pool after the swap
    /// @param tick The log base 1.0001 of price of the pool after the swap
    event Swap(
        address indexed sender,
        address indexed recipient,
        int256 amount0,
        int256 amount1,
        uint160 sqrtPriceX96,
        uint128 liquidity,
        int24 tick
    );

    /// @notice Emitted by the pool for any flashes of token0/token1
    /// @param sender The address that initiated the swap call, and that received the callback
    /// @param recipient The address that received the tokens from flash
    /// @param amount0 The amount of token0 that was flashed
    /// @param amount1 The amount of token1 that was flashed
    /// @param paid0 The amount of token0 paid for the flash, which can exceed the amount0 plus the fee
    /// @param paid1 The amount of token1 paid for the flash, which can exceed the amount1 plus the fee
    event Flash(
        address indexed sender,
        address indexed recipient,
        uint256 amount0,
        uint256 amount1,
        uint256 paid0,
        uint256 paid1
    );

    /// @notice Emitted by the pool for increases to the number of observations that can be stored
    /// @dev observationCardinalityNext is not the observation cardinality until an observation is written at the index
    /// just before a mint/swap/burn.
    /// @param observationCardinalityNextOld The previous value of the next observation cardinality
    /// @param observationCardinalityNextNew The updated value of the next observation cardinality
    event IncreaseObservationCardinalityNext(
        uint16 observationCardinalityNextOld,
        uint16 observationCardinalityNextNew
    );

    /// @notice Emitted when the protocol fee is changed by the pool
    /// @param feeProtocol0Old The previous value of the token0 protocol fee
    /// @param feeProtocol1Old The previous value of the token1 protocol fee
    /// @param feeProtocol0New The updated value of the token0 protocol fee
    /// @param feeProtocol1New The updated value of the token1 protocol fee
    event SetFeeProtocol(uint8 feeProtocol0Old, uint8 feeProtocol1Old, uint8 feeProtocol0New, uint8 feeProtocol1New);

    /// @notice Emitted when the collected protocol fees are withdrawn by the factory owner
    /// @param sender The address that collects the protocol fees
    /// @param recipient The address that receives the collected protocol fees
    /// @param amount0 The amount of token0 protocol fees that is withdrawn
    /// @param amount0 The amount of token1 protocol fees that is withdrawn
    event CollectProtocol(address indexed sender, address indexed recipient, uint128 amount0, uint128 amount1);
}

// ---- @uniswap/v3-core/contracts/interfaces/IUniswapV3Pool.sol ----
/// @title The interface for a Uniswap V3 Pool
/// @notice A Uniswap pool facilitates swapping and automated market making between any two assets that strictly conform
/// to the ERC20 specification
/// @dev The pool interface is broken up into many smaller pieces
interface IUniswapV3Pool is
    IUniswapV3PoolImmutables,
    IUniswapV3PoolState,
    IUniswapV3PoolDerivedState,
    IUniswapV3PoolActions,
    IUniswapV3PoolOwnerActions,
    IUniswapV3PoolEvents
{

}

// ---- contracts/PolicyVault.sol ----
/**
 * PolicyVault — Day 4, HSK Chain Horizon Hackathon (Track 1, AI Agent Trading).
 *
 * The vault holds the funds. The agent key can ONLY trade inside the limits.
 * Only the owner key can withdraw or loosen limits. A guardian can pause.
 * One vault per market (WHSK/USDT, WBTC/USDT). Testnet deploy is Day 4;
 * mainnet deploy is Day 6 (needs the user's real HSK + his own confirm).
 *
 * Vendored from Uniswap v3-core 1.0.1 (contracts/lib/): TickMath and
 * FullMath are pure math with no imports — copied verbatim except the
 * pragma (>=0.5.0 <0.8.0 -> ^0.8.20), so the whole vault compiles under
 * one solc 0.8.39. Interfaces stay imported from Uniswap (pragma
 * >=0.5.0, 0.8-compatible).
 *  - per-trade / per-epoch (UTC day) / exposure caps, cooldown
 *  - oracle freshness + pool-vs-oracle deviation gate (Supra adapter)
 *  - minAmountOut computed from the ORACLE price, never from the pool
 *    (a minAmountOut of 1, or a pool-derived one, reverts by construction)
 *  - every trade emits TradeExecuted(proposalId, rationaleHash, ...) so the
 *    off-chain hash-chained journal (data/journal.jsonl) can be matched
 *  - daily loss limit: execute() reverts once breached until the next UTC
 *    day; a breach also freezes the vault until the owner unfreezes it
 *  - keeper closePosition() with DUAL confirmation: spot AND 5m TWAP must
 *    both be past the stop, so a spike alone cannot trigger a stop
 *
 * Amounts are denominated in quote-token base units (tUSDT 6dp on testnet,
 * treated as USD — same convention as src/risk.ts LIMITS).
 */




/// @notice HSKSwap SwapRouter02 (Uniswap IV3SwapRouter): exactInputSingle
/// takes a 7-field struct with NO deadline — selector 0x04e45aaf.
/// The old v3-periphery ISwapRouter 8-field struct (with deadline,
/// selector 0x414bf389) does NOT exist on this router: its dispatch
/// reverts with empty data. Expiry is enforced by the vault itself
/// (execute/closePosition `deadline` arg), not passed to the router.
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
    function factory() external view returns (address);
    function positionManager() external view returns (address);
}

interface IERC20Minimal {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function decimals() external view returns (uint8);
}

interface IAggregatorV3 {
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

contract PolicyVault {
    // ---- Roles ----
    address public owner;
    address public agent;
    address public guardian;

    // ---- Immutables (fixed at deploy, one vault per market) ----
    address public immutable quoteToken; // tUSDT
    address public immutable priceToken; // tWHSK / tWBTC
    address public immutable router; // HSKSwap SwapRouter02
    address public immutable pool; // HSKSwap V3 pool
    address public immutable factory;
    address public immutable oracle; // Supra AggregatorV3 adapter
    uint8 public immutable oracleDecimals; // adapter answer decimals (8)
    uint8 public immutable quoteDecimals;
    uint8 public immutable priceDecimals;
    uint24 public immutable fee; // pool fee tier (3000)
    bool public immutable priceIsToken0;

    // ---- Limits (owner-set; agent may only tighten) ----
    struct Limits {
        uint256 maxTrade; // quote base units per trade
        uint256 maxEpoch; // quote base units per UTC day
        uint256 maxExposure; // quote base units of priceToken held
        uint256 dailyLossCap; // quote base units realised loss per UTC day
        uint16 maxSlippageBps; // slippage allowed vs oracle price
        uint16 maxOracleDeviationBps; // pool vs oracle allowed deviation
        uint16 maxExitDiscountBps; // extra discount allowed on stop exits
        uint32 maxOracleAge; // seconds
        uint32 cooldown; // seconds between trades
    }
    Limits public limits;

    // ---- State ----
    bool public paused;
    bool public frozen; // drawdown freeze — owner unfreezes
    uint256 public epochDay; // block.timestamp / 86400 (UTC day)
    uint256 public epochSpend; // quote units spent this epoch
    uint256 public realizedLossToday; // quote units lost this epoch
    uint256 public costBasis; // quote units spent acquiring current base balance
    uint256 public lastTradeAt;
    mapping(uint256 => bool) public usedProposal;

    // ---- Events ----
    event TradeExecuted(
        uint256 indexed proposalId,
        bytes32 indexed rationaleHash,
        bool buyBase,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 oraclePriceX18,
        uint256 spotPriceX18
    );
    event PositionClosed(
        uint256 indexed proposalId,
        bytes32 indexed rationaleHash,
        uint256 amountBase,
        uint256 amountOut,
        uint256 spotPriceX18,
        uint256 twapPriceX18
    );
    event LimitsUpdated(address indexed by, Limits limits);
    event Deposited(address indexed by, address indexed token, uint256 amount);
    event Withdrawn(address indexed by, address indexed token, uint256 amount);
    event Paused(address indexed by);
    event Unpaused(address indexed by);
    event Frozen();
    event Unfrozen(address indexed by);
    event AgentSet(address indexed oldAgent, address indexed newAgent);
    event GuardianSet(address indexed oldGuardian, address indexed newGuardian);

    // ---- Errors ----
    error NotOwner();
    error NotAgent();
    error NotAgentOrGuardian();
    error VaultPaused();
    error VaultFrozen();
    error ProposalReused();
    error ZeroAmount();
    error DeadlineExpired();
    error TradeTooLarge();
    error EpochCapExceeded();
    error ExposureCapExceeded();
    error CooldownActive();
    error DailyLossLimit();
    error OracleStale();
    error OracleDeviation();
    error OraclePriceZero();
    error MinAmountOutZero();
    error StopNotTriggered();
    error InvalidAddress();
    error InvalidLimits();
    error OnlyTightening();
    error InsufficientBalance();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }
    modifier onlyAgent() {
        if (msg.sender != agent) revert NotAgent();
        _;
    }
    modifier whenNotPaused() {
        if (paused) revert VaultPaused();
        _;
    }
    modifier whenNotFrozen() {
        if (frozen) revert VaultFrozen();
        _;
    }

    constructor(
        address _owner,
        address _agent,
        address _guardian,
        address _quoteToken,
        address _priceToken,
        address _router,
        address _pool,
        address _factory,
        address _oracle,
        uint8 _oracleDecimals,
        Limits memory _limits
    ) {
        if (_owner == address(0) || _agent == address(0) || _guardian == address(0)) revert InvalidAddress();
        if (_quoteToken == address(0) || _priceToken == address(0)) revert InvalidAddress();
        if (_router == address(0) || _pool == address(0) || _factory == address(0) || _oracle == address(0)) {
            revert InvalidAddress();
        }
        if (_quoteToken == _priceToken) revert InvalidAddress();
        if (_limits.maxSlippageBps > 10000 || _limits.maxExitDiscountBps > 10000 || _limits.maxOracleDeviationBps > 10000) {
            revert InvalidLimits();
        }
        if (_limits.maxTrade == 0 || _limits.maxEpoch == 0 || _limits.maxExposure == 0 || _limits.dailyLossCap == 0) {
            revert InvalidLimits(); // a zero cap would permanently block trading
        }
        IUniswapV3Pool p = IUniswapV3Pool(_pool);
        address t0 = p.token0();
        address t1 = p.token1();
        if (!((t0 == _quoteToken && t1 == _priceToken) || (t0 == _priceToken && t1 == _quoteToken))) {
            revert InvalidAddress(); // pool tokens do not match quote/price tokens
        }
        if (p.factory() != _factory) revert InvalidAddress();
        if (ISwapRouter02(_router).factory() != _factory) revert InvalidAddress(); // router must be the HSKSwap SwapRouter02
        (bool pmOk, bytes memory pmData) = _router.staticcall(abi.encodeWithSelector(ISwapRouter02.positionManager.selector));
        if (!pmOk || pmData.length < 32) revert InvalidAddress(); // SwapRouter02 exposes positionManager()
        owner = _owner;
        agent = _agent;
        guardian = _guardian;
        quoteToken = _quoteToken;
        priceToken = _priceToken;
        router = _router;
        pool = _pool;
        factory = _factory;
        oracle = _oracle;
        oracleDecimals = _oracleDecimals;
        quoteDecimals = IERC20Minimal(_quoteToken).decimals();
        priceDecimals = IERC20Minimal(_priceToken).decimals();
        fee = p.fee();
        priceIsToken0 = (t0 == _priceToken);
        limits = _limits;
        epochDay = block.timestamp / 86400;
    }

    // ---- Owner / guardian administration ----

    function depositQuote(uint256 amount) external onlyOwner {
        if (amount == 0) revert ZeroAmount();
        _safeTransferFrom(quoteToken, msg.sender, address(this), amount);
        emit Deposited(msg.sender, quoteToken, amount);
    }

    function depositBase(uint256 amount) external onlyOwner {
        if (amount == 0) revert ZeroAmount();
        _safeTransferFrom(priceToken, msg.sender, address(this), amount);
        emit Deposited(msg.sender, priceToken, amount);
    }

    function withdrawQuote(uint256 amount) external onlyOwner {
        if (amount == 0) revert ZeroAmount();
        if (IERC20Minimal(quoteToken).balanceOf(address(this)) < amount) revert InsufficientBalance();
        _safeTransfer(quoteToken, msg.sender, amount);
        emit Withdrawn(msg.sender, quoteToken, amount);
    }

    function withdrawBase(uint256 amount) external onlyOwner {
        if (amount == 0) revert ZeroAmount();
        if (IERC20Minimal(priceToken).balanceOf(address(this)) < amount) revert InsufficientBalance();
        _safeTransfer(priceToken, msg.sender, amount);
        emit Withdrawn(msg.sender, priceToken, amount);
    }

    function setLimits(Limits memory newLimits) external {
        if (msg.sender == owner) {
            // owner may loosen or tighten freely
        } else if (msg.sender == agent) {
            if (!_isTightening(limits, newLimits)) revert OnlyTightening();
        } else {
            revert NotOwner();
        }
        if (newLimits.maxSlippageBps > 10000 || newLimits.maxExitDiscountBps > 10000 || newLimits.maxOracleDeviationBps > 10000) {
            revert InvalidLimits();
        }
        limits = newLimits;
        emit LimitsUpdated(msg.sender, newLimits);
    }

    function _isTightening(Limits memory oldL, Limits memory newL) internal pure returns (bool) {
        return newL.maxTrade <= oldL.maxTrade && newL.maxEpoch <= oldL.maxEpoch && newL.maxExposure <= oldL.maxExposure
            && newL.dailyLossCap <= oldL.dailyLossCap && newL.maxSlippageBps <= oldL.maxSlippageBps
            && newL.maxOracleDeviationBps <= oldL.maxOracleDeviationBps && newL.maxExitDiscountBps <= oldL.maxExitDiscountBps
            && newL.maxOracleAge <= oldL.maxOracleAge && newL.cooldown >= oldL.cooldown;
    }

    function pause() external {
        if (msg.sender != agent && msg.sender != guardian && msg.sender != owner) revert NotAgentOrGuardian();
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    function unfreeze() external onlyOwner {
        frozen = false;
        emit Unfrozen(msg.sender);
    }

    function setAgent(address newAgent) external onlyOwner {
        if (newAgent == address(0)) revert InvalidAddress();
        emit AgentSet(agent, newAgent);
        agent = newAgent;
    }

    function setGuardian(address newGuardian) external onlyOwner {
        if (newGuardian == address(0)) revert InvalidAddress();
        emit GuardianSet(guardian, newGuardian);
        guardian = newGuardian;
    }

    // ---- Views ----

    /// @notice Oracle price (quote per base), scaled by 1e18, with its update time.
    function oraclePrice() public view returns (uint256 priceX18, uint256 updatedAt) {
        (, int256 answer, , uint256 updated, ) = IAggregatorV3(oracle).latestRoundData();
        if (answer <= 0) revert OraclePriceZero();
        priceX18 = uint256(answer) * 10 ** (18 - oracleDecimals);
        updatedAt = updated;
    }

    /// @notice Pool spot price (quote per base), scaled by 1e18.
    function spotPrice() public view returns (uint256 priceX18) {
        (uint160 sqrtPriceX96, , , , , , ) = IUniswapV3Pool(pool).slot0();
        priceX18 = _priceFromSqrt(sqrtPriceX96);
    }

    /// @notice 5-minute TWAP price (quote per base), scaled by 1e18.
    function twapPrice(uint32 secondsAgo) public view returns (uint256 priceX18) {
        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = secondsAgo;
        secondsAgos[1] = 0;
        (int56[] memory tickCumulatives, ) = IUniswapV3Pool(pool).observe(secondsAgos);
        int56 delta = tickCumulatives[1] - tickCumulatives[0];
        int24 avgTick = int24(delta / int56(int256(uint256(secondsAgo))));
        uint160 sqrtPriceX96 = TickMath.getSqrtRatioAtTick(avgTick);
        priceX18 = _priceFromSqrt(sqrtPriceX96);
    }

    /// @notice Current exposure in quote-token base units, marked at the oracle price.
    function exposureQuote() public view returns (uint256) {
        (uint256 oPrice, ) = oraclePrice();
        return _baseToQuote(IERC20Minimal(priceToken).balanceOf(address(this)), oPrice);
    }

    /// @notice NAV in quote-token base units: quote balance + base marked at oracle.
    function navQuote() public view returns (uint256) {
        return IERC20Minimal(quoteToken).balanceOf(address(this)) + exposureQuote();
    }

    // ---- Trading ----

    struct ExecCheck {
        uint256 sizeQuote;
        uint256 expectedOut;
        uint256 minOut;
        uint256 oraclePriceX18;
        uint256 spotPriceX18;
    }

    /**
     * @notice Agent-only trade inside the limits. `buyBase == true` swaps
     * quote -> base; false swaps base -> quote. minAmountOut is derived
     * from the ORACLE price (never the pool), floored by maxSlippageBps.
     * `proposalId` must be unique (replay protection) and `rationaleHash`
     * must match the off-chain journal entry for this proposal.
     */
    function execute(uint256 proposalId, bytes32 rationaleHash, bool buyBase, uint256 amountIn, uint256 deadline)
        external
        onlyAgent
        whenNotPaused
        whenNotFrozen
        returns (uint256 amountOut)
    {
        if (proposalId == 0 || usedProposal[proposalId]) revert ProposalReused();
        if (amountIn == 0) revert ZeroAmount();
        if (deadline < block.timestamp) revert DeadlineExpired();
        ExecCheck memory chk = _checkExecute(buyBase, amountIn);
        usedProposal[proposalId] = true;
        address tokenIn = buyBase ? quoteToken : priceToken;
        address tokenOut = buyBase ? priceToken : quoteToken;
        amountOut = _swap(tokenIn, tokenOut, amountIn, chk.minOut);
        _applyTradeAccounting(buyBase, tokenIn, amountIn, amountOut, chk.sizeQuote);
        emit TradeExecuted(proposalId, rationaleHash, buyBase, tokenIn, tokenOut, amountIn, amountOut, chk.oraclePriceX18, chk.spotPriceX18);
    }

    /// @dev All pre-swap gates for execute(); split out to avoid stack-too-deep.
    function _checkExecute(bool buyBase, uint256 amountIn) internal returns (ExecCheck memory chk) {
        _rollEpochIfNeeded();
        if (realizedLossToday >= limits.dailyLossCap) revert DailyLossLimit();
        if (block.timestamp < lastTradeAt + limits.cooldown) revert CooldownActive();

        (uint256 oPrice, uint256 updatedAt) = oraclePrice();
        if (block.timestamp - updatedAt > limits.maxOracleAge) revert OracleStale();
        uint256 spot = spotPrice();
        if (_deviationBps(spot, oPrice) > limits.maxOracleDeviationBps) revert OracleDeviation();
        chk.oraclePriceX18 = oPrice;
        chk.spotPriceX18 = spot;

        chk.sizeQuote = buyBase ? amountIn : _baseToQuote(amountIn, oPrice);
        if (chk.sizeQuote > limits.maxTrade) revert TradeTooLarge();
        if (epochSpend + chk.sizeQuote > limits.maxEpoch) revert EpochCapExceeded();

        // Exposure check (buys only; sells reduce exposure).
        if (buyBase) {
            chk.expectedOut = _quoteToBase(amountIn, oPrice);
            uint256 newExposure = exposureQuote() + _baseToQuote(chk.expectedOut, oPrice);
            if (newExposure > limits.maxExposure) revert ExposureCapExceeded();
        } else {
            chk.expectedOut = _baseToQuote(amountIn, oPrice);
        }
        chk.minOut = (chk.expectedOut * (10000 - limits.maxSlippageBps)) / 10000;
        if (chk.minOut == 0) revert MinAmountOutZero();
    }

    /**
     * @notice Keeper (anyone) closes `amountBase` of the long position once
     * spot AND the 5m TWAP are both at/below `stopPriceX18` (quote per base,
     * scaled 1e18). A spike alone cannot trigger it. Protective exit: exempt
     * from per-trade / epoch / cooldown caps, but still updates realised
     * P&L and can freeze the vault on a daily-loss breach. Allowed while
     * paused (protective), blocked while frozen.
     */
    function closePosition(uint256 proposalId, bytes32 rationaleHash, uint256 stopPriceX18, uint256 amountBase, uint256 deadline)
        external
        whenNotFrozen
        returns (uint256 amountOut)
    {
        if (proposalId == 0 || usedProposal[proposalId]) revert ProposalReused();
        if (amountBase == 0) revert ZeroAmount();
        if (deadline < block.timestamp) revert DeadlineExpired();
        uint256 baseBal = IERC20Minimal(priceToken).balanceOf(address(this));
        if (amountBase > baseBal) revert InsufficientBalance();
        uint256 spot = spotPrice();
        uint256 twap = twapPrice(300);
        if (spot > stopPriceX18 || twap > stopPriceX18) revert StopNotTriggered();

        (uint256 oPrice, uint256 updatedAt) = oraclePrice();
        if (block.timestamp - updatedAt > limits.maxOracleAge) revert OracleStale();
        uint256 expectedOut = _baseToQuote(amountBase, oPrice);
        uint256 minOut = (expectedOut * (10000 - limits.maxExitDiscountBps)) / 10000;
        if (minOut == 0) revert MinAmountOutZero();

        _rollEpochIfNeeded();
        usedProposal[proposalId] = true;
        amountOut = _swap(priceToken, quoteToken, amountBase, minOut);
        _applyTradeAccounting(false, priceToken, amountBase, amountOut, expectedOut);
        emit PositionClosed(proposalId, rationaleHash, amountBase, amountOut, spot, twap);
    }

    // ---- Internals ----

    function _rollEpochIfNeeded() internal {
        uint256 day = block.timestamp / 86400;
        if (day != epochDay) {
            epochDay = day;
            epochSpend = 0;
            realizedLossToday = 0;
        }
    }

    function _applyTradeAccounting(bool buyBase, address /* tokenIn */, uint256 amountIn, uint256 amountOut, uint256 sizeQuote) internal {
        epochSpend += sizeQuote;
        lastTradeAt = block.timestamp;
        if (buyBase) {
            costBasis += amountIn; // quote spent acquiring base
        } else {
            // Sell: realised P&L vs proportional cost basis.
            uint256 baseBalBefore = IERC20Minimal(priceToken).balanceOf(address(this)) + amountIn;
            uint256 costPortion = baseBalBefore == 0 ? 0 : (costBasis * amountIn) / baseBalBefore;
            if (costBasis >= costPortion) costBasis -= costPortion;
            else costBasis = 0;
            if (amountOut < costPortion) {
                uint256 loss = costPortion - amountOut;
                realizedLossToday += loss;
                if (realizedLossToday >= limits.dailyLossCap) {
                    frozen = true;
                    emit Frozen();
                }
            }
        }
    }

    function _swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut)
        internal
        returns (uint256 amountOut)
    {
        if (IERC20Minimal(tokenIn).allowance(address(this), router) < amountIn) {
            _safeApprove(tokenIn, router, amountIn);
        }
        ISwapRouter02.ExactInputSingleParams memory params = ISwapRouter02.ExactInputSingleParams({
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            fee: fee,
            recipient: address(this),
            amountIn: amountIn,
            amountOutMinimum: minOut,
            sqrtPriceLimitX96: 0
        });
        amountOut = ISwapRouter02(router).exactInputSingle(params);
    }

    /// @dev |a - b| / b in bps, both scaled by 1e18.
    function _deviationBps(uint256 a, uint256 b) internal pure returns (uint256) {
        uint256 diff = a > b ? a - b : b - a;
        return (diff * 10000) / b;
    }

    /// @dev quote base units -> base base units at oraclePriceX18.
    function _quoteToBase(uint256 quoteAmount, uint256 oraclePriceX18) internal view returns (uint256) {
        return FullMath.mulDiv(quoteAmount, 10 ** priceDecimals * 1e18, oraclePriceX18 * 10 ** quoteDecimals);
    }

    /// @dev base base units -> quote base units at oraclePriceX18.
    function _baseToQuote(uint256 baseAmount, uint256 oraclePriceX18) internal view returns (uint256) {
        return FullMath.mulDiv(baseAmount, oraclePriceX18 * 10 ** quoteDecimals, 1e18 * 10 ** priceDecimals);
    }

    /// @dev Convert a pool sqrtPriceX96 to quote-per-base, scaled by 1e18.
    function _priceFromSqrt(uint160 sqrtPriceX96) internal view returns (uint256 priceX18) {
        if (priceIsToken0) {
            // price (token1/token0, human) = (sqrt^2 / 2^192) * 10^(decP - decQ)
            uint256 q96 = FullMath.mulDiv(sqrtPriceX96, sqrtPriceX96, 1 << 96); // price * 2^96
            if (priceDecimals >= quoteDecimals) {
                priceX18 = FullMath.mulDiv(q96, 10 ** (priceDecimals - quoteDecimals) * 1e18, 1 << 96);
            } else {
                priceX18 = FullMath.mulDiv(q96, 1e18, (1 << 96) * 10 ** (quoteDecimals - priceDecimals));
            }
        } else {
            // price (token0/token1, human) = (2^192 / sqrt^2) * 10^(decQ - decP)
            // Two mulDiv steps so no intermediate overflows uint256.
            uint256 scaled = FullMath.mulDiv(1 << 192, 1e18, sqrtPriceX96); // 2^192 * 1e18 / sqrt
            if (quoteDecimals >= priceDecimals) {
                priceX18 = FullMath.mulDiv(scaled, 10 ** (quoteDecimals - priceDecimals), sqrtPriceX96);
            } else {
                priceX18 = FullMath.mulDiv(scaled, 1, sqrtPriceX96 * 10 ** (priceDecimals - quoteDecimals));
            }
        }
    }

    // ---- Minimal safe ERC20 helpers (no OZ dependency) ----

    function _safeTransfer(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(IERC20Minimal.transfer.selector, to, amount));
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _safeTransferFrom(address token, address from, address to, uint256 amount) internal {
        (bool ok, bytes memory data) =
            token.call(abi.encodeWithSelector(IERC20Minimal.transferFrom.selector, from, to, amount));
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _safeApprove(address token, address spender, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(IERC20Minimal.approve.selector, spender, amount));
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }
}
