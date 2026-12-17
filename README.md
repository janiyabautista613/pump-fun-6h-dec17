# Pump.fun 6H Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/janiyabautista613/pump-fun-6h-dec17/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/janiyabautista613/pump-fun-6h-dec17/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for the
[make.fun Pump.fun 6H Paper Sprint (Dec 17)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123):
10 SOL of paper money on a 6-hour Pump.fun bonding-curve replay, ranked by
net PnL, with a guardrail of round trips of at least 0.01 SOL on at least
20 coins and max drawdown of 50% or less. Paper money only; no real funds
are traded.

## Strategy

Most fresh bonding curves are bundled launches that get dumped, and most
mature curves are already dying, so the bot trades a narrow slice:

- **Entry** — a coin at least ~90 slots old, holding 4–45 SOL of real
  reserve, with many distinct buyers, real two-sided churn (sells present,
  no single wallet dominating), net inflow over the last 250 slots, and a
  price rising moderately near its window high. The creator must not still
  be sitting on a large net buy.
- **Sizing** — a 0.15 SOL first tranche (each reply is capped at 1% of real
  reserve), then adds only while price holds above entry and short-window
  flow stays positive, up to 0.6 SOL per coin, so runners get size and
  false starts stay small.
- **Exits** — a tight hard stop, trailing stop once in profit, flow-fade
  when short-window net flow turns sharply negative, and a time limit.
  On the dev window this graded +0.598 SOL net PnL over 108 round trips
  on 108 coins, with 8.3% max drawdown.
- **Guardrail pace** — if distinct round trips lag the pace needed for
  20 coins, filters relax with tiny probe stakes until it catches up.

The bot is a pure function of the batches the harness sends: no clock, no
randomness, no network, so both graded executions match byte for byte.

## Layout

- `main.ts` — the strategy; the grader runs `node /bot/main.ts`.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

## License

MIT — see [LICENSE](LICENSE).
