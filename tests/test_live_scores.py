import datetime as dt
import json

from app import espn, live_scores


def test_scoreboard_shares_fresh_scores_and_retains_them_during_outage(monkeypatch):
    day = dt.datetime.now(live_scores.ET).date()
    monkeypatch.setattr(live_scores, "_cache", live_scores.OrderedDict())
    calls = []

    def feed(path, params, **kwargs):
        calls.append(params["dates"])
        if len(calls) > 1:
            raise espn.EspnError("temporarily offline")
        return {"events": [{"id": "g", "competitions": [{
            "competitors": [{"homeAway": "away", "score": "0"}, {"homeAway": "home", "score": "2"}],
            "status": {"type": {"state": "in", "completed": False, "shortDetail": "78'"}}
        }]}]}

    monkeypatch.setattr(espn, "get", feed)
    def get():
        return json.loads(live_scores.live_scores("eng.1", day).body)

    first = get()
    assert calls == [day.strftime("%Y%m%d")]
    assert first["events"]["g"]["score"] == {"home": 2, "away": 0}
    assert not first["stale"] and get() == first and len(calls) == 1
    live_scores._cache[("eng.1", day)] = (0, first)
    assert get() == {**first, "stale": True}
    assert len(calls) == 2
