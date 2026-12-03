# V22 research protocol (not production)

Status: proposed, not backtested. V21 remains frozen. The November 2026 rebound motivated this research and is not an independent holdout.

## Data
Use validated, hashed snapshots. Newly collected data must be identified as a new sample, not an exact V21 reproduction. Require split/dividend and volume-scale checks, completed trading sessions and aligned market dates. Do not fabricate missing observations or validation flags.

## Candidate policies
Compare V21 unchanged, buy-and-hold, and V21 with reentry overlays: (A) two consecutive closes above MA5 with positive five-session return; (B) close above MA20 and positive relative strength; (C) staged recovery, half of remaining cash at A and remainder at B; (D) time-based reentry after 5, 10 or 20 trading sessions. Evaluate each independently; no production gate. Use prior close information only, next valid session open execution, explicit fees and slippage sensitivity. Do not optimize against November 2026 rebound.

## Metrics
Net total return, maximum drawdown, exposure, turnover, trade count, cash drag, missed upside versus holding the sold units, days out of market, reentry price versus sale price, downside avoided, and per-episode distributions. Include unresolved open episodes marked to market; distinguish realized and unrealized results.

## Validation
Chronological expanding-window selection with parameters frozen before each test window. Separate development and untouched prospective evaluation. Report uncertainty and low trade counts; no promotion based solely on improved in-sample returns. Reject policies that depend on same-day close execution or future information. Compare across bull, bear and recovery regimes. No production deployment, holdings or sync changes.
