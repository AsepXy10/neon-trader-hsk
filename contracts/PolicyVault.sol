// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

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

import { FullMath } from './lib/FullMath.sol';
import { TickMath } from './lib/TickMath.sol';
import { IUniswapV3Pool } from '@uniswap/v3-core/contracts/interfaces/IUniswapV3Pool.sol';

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
