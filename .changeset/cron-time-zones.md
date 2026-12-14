---
"@omnidotdev/vortex-api": minor
---

Cron workflows now honor the trigger's time zone (`config.timezone`, an IANA zone such as `America/Chicago`), so a schedule like "9am every day" follows local time through daylight saving changes; without one the expression is read in UTC as before. Each scheduled occurrence now runs exactly once across API instances (a second instance could previously run the same occurrence again). Seeded system cron workflows keep their on/off state across deploys, and a new `bifrost-reminders-digest` system workflow runs Bifrost's daily staff reminder digest at 9am Chicago time.
