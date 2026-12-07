# StatPredict

Sports forecasts and real results across 17 sports and 30 competitions. NBA player projections and Europe's top five football leagues retain their detailed analysis pages. The **All sports** directory adds NFL, MLB, NHL, tennis singles, golf stroke play, racing, UFC, rugby, college sports and more. The directory lists the current coverage and data gaps.

- Data: ESPN's public JSON feeds (no key). Stored in SQLite under `~/statpredict-data` (override with `STATPREDICT_DATA_DIR`).
- Run: `pip install -r requirements.txt`, then `python3 -m uvicorn app.main:app --host 0.0.0.0 --port 8100`.
  The first start backfills two earlier NBA seasons (a few minutes); after that it refreshes every 5 minutes.
- Model: `app/nba_model.py` (NBA), `app/playoffs.py` (season and playoff simulation for title odds), `app/soccer.py` (football). Settings live in `app/params.json`;
  re-tune on a past season with `python3 -m scripts.tune`.
- Multi-sport models: `app/sports.py` uses earlier completed results for baseline Elo matchup probabilities and recent finishing-position form for field events. New league pages show sample sizes, historical checks and saved pre-event forecasts separately. Schedules refresh every minute while viewed, shared server caches refresh scores after 45 seconds and history after six hours. Pre-event forecasts are saved on the first qualifying visit and require persistent storage to survive a hosting restart. Incomplete fields or insufficient history show an explanation. Data coverage varies by league and may be capped by ESPN.
- Tests: `python3 -m pytest -q tests`.

## Public hosting

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/changxinzou55-cpu/Statpredict)

Sign in to Render and approve the free Blueprint. Once the service is live, share its `onrender.com` URL; visitors don't need accounts.

`Dockerfile` and `render.yaml` run the app on a free Render web service (512 MB; peak use measured at about 300 MB).
On a host with no stored data the app starts from the snapshot in `seed/statpredict.db.gz` and then fetches
everything since from ESPN, so it is usable within seconds. Free hosts wipe the disk on restart: locked
predictions made after the snapshot are lost unless `STATPREDICT_DATA_DIR` points at a persistent disk.
Refresh the snapshot with `python3 -m scripts.make_seed`.
