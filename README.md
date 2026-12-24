# Pomodoro Timer

A turtle crosses the hill while you do one thing. https://dopabrain.com/pomodoro-timer/

- `js/app.js`: the end time is stored, so the count goes on when the page is closed. A focus session that ended meanwhile is logged once, at the time it ended.
- Tasks, settings and the 30-day log stay in `localStorage` (`pomodoro_state_v2`, `pomodoro_set_v2`, `pomodoro_log_v2`). They never enter a URL, the shared text or an event.
- Events fire once per load: `test_start` (first focus), `test_complete` and `pomodoro_complete` (a full focus session), `share`, `content_cta_click`, `curated_resource_click`.
- Notifications are asked for only when the visitor ticks the setting.
- Texts: 12 files in `js/locales/`.
