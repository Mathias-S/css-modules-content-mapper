---
sass-content-mapper: minor
---

Compile files concurrently when using `sass-embedded`. This makes type checking projects with many Sass files faster. If the Sass compiler process exits unexpectedly, it’s now restarted. If it can’t be started when the content mapper starts, `sass` is used instead, if it’s installed.
