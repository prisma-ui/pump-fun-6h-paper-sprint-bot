# Pump.fun 6h Paper Sprint Bot

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/prisma-ui/pump-fun-6h-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/prisma-ui/pump-fun-6h-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Entry for the make.fun bounty "Pump.fun 6h Paper Sprint: Sharpest Trading
Bot Wins": an autonomous bot managing a 10 SOL paper portfolio across live
Pump.fun tokens, ranked by net PnL against holding cash.

Strategy: selective momentum with right-tail discipline, sized for
convexity. Round-trip fees run about 2.5%, so the bot only buys when the
tape already proves demand — strong net buy pressure from many distinct
buyers, enough real reserve for the 1% order cap to allow a stake worth
the fees, and a confirmed rise that is not yet vertical. Because places
go by net PnL, stakes are meaningful (up to 0.10 SOL per coin, 0.50 SOL
max deployed of the 10 SOL bankroll) so a runner can actually move the
ranking, while most cash stays unspent when nothing qualifies. Exits let
winners run — half off at +80%, a 25% trailing stop armed at +50% — cut
losers hard at -30%, and time-stop stale positions (longer if in profit).
Entry filters relax gradually if needed to satisfy the
20-distinct-mints guardrail.

## Run

The grader runs it as `node /bot/main.ts` with this directory mounted at
`/bot`, speaking the `agent-fun/replay/v2` protocol over stdin/stdout via the
vendored SDK in `vendor/makefun-bot.ts` (byte-identical copy of the kit SDK).
Node 22+, no dependencies.
