# Session Summary by zmzzzz

A compact session summary overlay for **tosu** that records each play reaching the results screen and aggregates live session stats in the browser using `localStorage`.

```text
+80.9PP
6 PLAYS · 95.95% ACC
BEST +23.2PP · Camellia - ...
```

## Features

- **Configurable primary metric**: Total PP (sum of plays in the session), Best PP, Play Count, Average Accuracy, or Active Play Time.
- **Responsive text degradation**: Narrow widths automatically drop trailing items or artist names instead of clipping mid-number.
- **Optional rows**: Active play time (unpaused gameplay only), session time span, total score, total misses, grade breakdown, attempt count (`TRIES`), recent plays list (up to 10 rows), and connection status badge.
- **Accurate deduplication**: Deduplicates results across the full session by `scoreId` with beatmap/score fallback, and merges late-arriving PP or `scoreId` updates without double-counting.
- **Multi-instance safe**: Opening the overlay in both OBS and the osu! in-game overlay shares `localStorage` safely without double-counting plays or overlapping play-time intervals.
- **Automatic session splitting**: Resets automatically on osu!stable restart (via `session.playTime` clock reset) or after a configurable idle gap (`Auto-Split Hours`, works on both osu!stable and osu!lazer), plus manual reset from tosu settings.

## Recommended Sizes

- **Default 3 rows** (Primary + Stats + Best): `320x92`
- **All summary rows enabled**: `~320x185` (or `460px` wide to display full beatmap names)
- **With recent plays list**: increase height according to `Recent Plays Limit`
