# lusor-trial

One comparison, then thrown away: does [Lusor](https://github.com/lusor-ai/lusor) (open-source local version, commit `732c4fc3ebdd8158fad9299a87c1c2bdcfacccce`,
unchanged) answer three look-only questions on a phone faster than the phone service's own tools do with the same model?

- `run.js`: starts the phone service, runs both groups in turn, watches the app in front, ends everything on any stop rule, lets go of the phone, prints the table.
- `group-a.ts`: Lusor's local run with a driver that only looks around in Settings. `group-b.js`: the same model with the phone service's tools.
- `lib/rules.js`: the stop rules and how answers are judged. `lib/proxy.js`: the only way to the model; adds the key, counts, holds the limit.
- `stop.js` stops it at any time. `cleanup.js` removes what Lusor may have left on the phone.

Not possible in either group: typing, screenshots, clipboard, files, links, the list of installed apps, installing, any app but Settings.

Time of a run: from the first phone operation (a read counts) to the answer. `secondsWithFirstThought` also has the model's first answer before that.

CI uses a fake model, a phone made of a file and an Android emulator. It never sees a real phone, a key or a model service.
