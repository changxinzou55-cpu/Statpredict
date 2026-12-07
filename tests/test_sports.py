"""Regression checks for sport-specific feeds, time cutoffs and saved forecasts."""
import copy
import datetime as dt
import sqlite3

import pytest

from app import espn, sports


def pairing(i, date, winner="a", state="post"):
    start = sports._timestamp(date)
    return {"id": str(i), "date": date, "end": start + 3600, "state": state,
            "completed": state == "post", "status": "Final" if state == "post" else "Scheduled",
            "name": "A vs B", "group": "", "group_name": "", "neutral": True,
            "field_complete": True, "outcome": [winner] if state == "post" else [],
            "participants": [{"id": p, "name": p.upper(), "side": side, "score": None,
                              "display_score": "", "order": order, "winner": p == winner}
                             for p, side, order in [("a", "home", 1), ("b", "away", 2)]]}


def history():
    return [pairing(i, f"2026-01-{i + 1:02d}T12:00:00Z") for i in range(5)]


def test_pair_forecast_uses_only_earlier_finished_results():
    earlier = history()
    target = pairing("next", "2026-01-06T12:00:00Z", state="pre")
    expected = sports.Forecasts("nfl", earlier).predict(target)
    assert expected["chances"][0]["p"] > 0.5
    assert sum(c["p"] for c in expected["chances"]) == pytest.approx(1)
    # Same-start games, still-running games and future games cannot change a pick.
    poison = [pairing("same", target["date"], "b"), pairing("later", "2026-02-01T12:00:00Z", "b")]
    running = pairing("running", "2026-01-04T12:00:00Z", "b", "in")
    assert sports.Forecasts("nfl", earlier + poison + [running]).predict(target) == expected
    target["field_complete"] = False
    assert sports.Forecasts("nfl", earlier).predict(target) is None


def test_tennis_groups_and_race_sessions_are_parsed_separately():
    players = [{"id": "a", "athlete": {"displayName": "A"}, "winner": True},
               {"id": "b", "athlete": {"displayName": "B"}}]
    comp = {"id": "match", "date": "2026-01-01T12:00Z", "competitors": players,
            "status": {"type": {"state": "post", "completed": True}},
            "type": {"slug": "mens-singles"}}
    women = {**comp, "id": "women", "type": {"slug": "womens-singles"}}
    data = {"events": [{"name": "Tournament", "groupings": [{"competitions": [comp, women]}]}]}
    assert [e["id"] for e in sports.parse_events(data, "atp")] == ["match"]
    assert [e["id"] for e in sports.parse_events(data, "wta")] == ["women"]
    race = {**comp, "id": "race", "type": {"abbreviation": "Race"}}
    practice = {**comp, "id": "practice", "type": {"abbreviation": "FP1"}}
    assert [e["id"] for e in sports.parse_events({"events": [{"competitions": [practice, race]}]}, "f1")] == ["race"]


def test_golf_preserves_leaderboard_order_and_skips_match_play():
    # A player missing the cut can have a lower partial score than the winner.
    people = [{"id": p, "athlete": {"displayName": p}, "order": i, "score": score}
              for p, i, score in [("winner", 1, "-5"), ("second", 2, "E"), ("cut", 3, "-7")]]
    comp = {"id": "golf", "date": "2026-01-01T00:00Z", "competitors": people,
            "status": {"type": {"state": "post", "completed": True}}}
    data = {"events": [{"endDate": "2026-01-05T00:00Z", "competitions": [comp, {**comp, "id": "match", "competitors": people[:2]}]}]}
    event, = sports.parse_events(data, "pga")
    assert event["outcome"] == ["winner"]
    assert event["day"] == "2026-01-01"
    assert [p["id"] for p in event["participants"]] == ["winner", "second", "cut"]
    assert event["participants"][1]["score"] == 0
    assert event["end"] == sports._timestamp("2026-01-05T00:00Z")


def test_race_with_positions_but_no_winner_flag_uses_first_place():
    people = [{"id": pid, "athlete": {"displayName": pid}, "order": place}
              for pid, place in [("runner-up", 2), ("winner", 1), ("unranked", None)]]
    race = {"id": "pocono", "date": "2026-06-14T17:00Z", "type": {"abbreviation": "Race"},
            "status": {"type": {"state": "post", "completed": True}}, "competitors": people}
    event, = sports.parse_events({"events": [{"competitions": [race]}]}, "nascar")
    assert event["completed"]
    assert event["outcome"] == ["winner"]


def test_nascar_excludes_daytona_duels_with_no_session_type():
    people = [{"id": pid, "athlete": {"displayName": pid}, "order": place}
              for pid, place in [("winner", 1), ("runner-up", 2)]]
    race = {"date": "2026-02-15T18:30Z", "competitors": people,
            "status": {"type": {"state": "post", "completed": True}}}
    data = {"events": [{"name": name, "competitions": [{**race, "id": str(i)}]}
                       for i, name in enumerate(["Duel #1", "Daytona Duel #2", "Daytona 500"])]}
    event, = sports.parse_events(data, "nascar")
    assert event["name"] == "Daytona 500"
    assert event["completed"]


def test_field_probabilities_sum_to_one_without_using_current_result():
    earlier = history()
    for event in earlier:
        event["participants"].append({"id": "c", "name": "C"})
    target = copy.deepcopy(earlier[-1])
    target.update(id="future", date="2026-02-01T12:00Z", state="pre", completed=False)
    pred = sports.Forecasts("f1", earlier).predict(target)
    assert sum(c["p"] for c in pred["chances"]) == pytest.approx(1)
    assert pred["chances"][0]["p"] > pred["chances"][-1]["p"]
    target["participants"].reverse()
    reordered = sports.Forecasts("f1", earlier).predict(target)
    assert {c["id"]: c["p"] for c in pred["chances"]} == {c["id"]: c["p"] for c in reordered["chances"]}


def test_unranked_race_entrants_do_not_contribute_finishing_form():
    earlier = history()
    unranked = {"id": "c", "name": "C", "order": None}
    target = pairing("next", "2026-01-06T12:00:00Z", state="pre")
    target["participants"].append(unranked)
    with_unranked = [{**e, "participants": [*e["participants"], unranked]} for e in earlier]
    expected = sports.Forecasts("nascar", earlier).predict(target)
    assert expected["sample"]["c"] == 0
    assert sports.Forecasts("nascar", with_unranked).predict(target) == expected


@pytest.fixture
def storage(monkeypatch, tmp_path):
    c = sqlite3.connect(tmp_path / "sports.db")
    c.row_factory = sqlite3.Row
    monkeypatch.setattr(sports.db, "conn", lambda: c)
    monkeypatch.setattr(sports, "_retry_after", {})
    sports._init()
    yield c
    c.close()


def test_feed_retains_original_timestamp_on_outage_and_backs_off(monkeypatch, storage):
    calls = []
    clock = [1000.0]
    monkeypatch.setattr(sports.time, "time", lambda: clock[0])

    def feed(*args, **kwargs):
        calls.append(1)
        if len(calls) > 1:
            raise espn.EspnError("offline")
        return {"events": []}

    monkeypatch.setattr(sports.espn, "get", feed)
    assert sports._feed("nfl") == ([], 1000.0, False, False)
    assert sports._feed("nfl")[2] is False
    clock[0] = 1100
    assert sports._feed("nfl") == ([], 1000.0, True, False)
    assert sports._feed("nfl") == ([], 1000.0, True, False)
    assert len(calls) == 2


def test_predictions_are_saved_only_before_start_and_retained_after_finish(monkeypatch, storage):
    earlier = history()
    now = sports._timestamp("2026-01-10T12:00Z")
    monkeypatch.setattr(sports.time, "time", lambda: now)
    target = pairing("next", "2026-01-11T12:00Z", state="pre")
    monkeypatch.setattr(sports, "_history", lambda *args: (earlier, now, False, dt.date(2025, 1, 1), False))
    monkeypatch.setattr(sports, "_feed", lambda *args: ([target], now, False, False))
    first = sports.scoreboard("nfl", None)["events"][0]
    assert first["source"] == "saved"
    assert first["saved_at"] == now
    target.update(state="post", completed=True, outcome=["b"])
    later = sports.scoreboard("nfl", None)
    assert later["events"][0]["prediction"] == first["prediction"]
    assert later["accuracy"]["saved"]["events"] == 1
    # An event first encountered after play starts stays a reconstruction.
    target["id"] = "already-played"
    assert sports.scoreboard("nfl", None)["events"][0]["source"] == "historical"
    assert storage.execute("SELECT COUNT(*) FROM sports_predictions").fetchone()[0] == 1


def test_rescheduled_event_can_receive_a_new_pre_event_snapshot(monkeypatch, storage):
    earlier = history()
    now = sports._timestamp("2026-01-10T12:00Z")
    monkeypatch.setattr(sports.time, "time", lambda: now)
    target = pairing("rescheduled", "2026-01-11T12:00Z", state="pre")
    monkeypatch.setattr(sports, "_history", lambda *args: (earlier, now, False, dt.date(2025, 1, 1), False))
    monkeypatch.setattr(sports, "_feed", lambda *args: ([target], now, False, False))
    sports.scoreboard("nfl", None)
    target["date"] = "2026-01-12T12:00Z"
    again = sports.scoreboard("nfl", None)["events"][0]
    assert again["source"] == "saved"
    assert storage.execute("SELECT start FROM sports_predictions").fetchone()[0] == target["date"]


def test_past_date_excludes_later_results_from_accuracy(monkeypatch, storage):
    selected = dt.datetime.now(sports.ET).date() - dt.timedelta(days=10)
    earlier = pairing("earlier", (selected - dt.timedelta(days=1)).isoformat() + "T12:00Z")
    later = pairing("later", (selected + dt.timedelta(days=1)).isoformat() + "T12:00Z")
    monkeypatch.setattr(sports, "_history", lambda *args: ([earlier, later], 1000, False, selected, False))
    monkeypatch.setattr(sports, "_feed", lambda *args: ([], 1000, False, False))
    result = sports.scoreboard("nfl", selected)
    assert [event["id"] for event in result["recent"]] == ["earlier"]


def test_golf_schedule_includes_tournament_on_final_round_day(monkeypatch, storage):
    selected = dt.datetime.now(sports.ET).date() - dt.timedelta(days=10)
    start = selected - dt.timedelta(days=3)
    event = pairing("tournament", start.isoformat() + "T12:00Z")
    event["end"] = dt.datetime.combine(selected, dt.time.min, tzinfo=sports.ET).timestamp()
    prior = {**event, "id": "prior", "end": event["end"] - 1}
    next_event = {**event, "id": "next", "date": (selected + dt.timedelta(days=1)).isoformat() + "T12:00Z"}
    monkeypatch.setattr(sports, "_history", lambda *args: ([], 1000, False, start, False))
    monkeypatch.setattr(sports, "_feed", lambda *args: ([prior, event, next_event], 1000, False, False))
    assert [e["id"] for e in sports.scoreboard("pga", selected)["events"]] == ["tournament"]
    assert sports.scoreboard("f1", selected)["events"] == []


def test_accuracy_separates_no_prediction_and_handles_tied_winners():
    event = pairing("a", "2026-01-01T12:00Z")
    event["prediction"] = {"chances": [{"id": "a", "p": 0.6}, {"id": "b", "p": 0.4}]}
    other = {**event, "id": "b", "prediction": None}
    assert sports._accuracy([event, other])["events"] == 1
    assert sports._accuracy([event])["brier"] == pytest.approx(0.32)
    event["outcome"] = ["a", "b"]
    assert sports._accuracy([event])["brier"] == pytest.approx(0.02)


def test_college_football_history_requests_distinct_regular_season_weeks(monkeypatch):
    calls = []

    def feed(league, dates, history=False, week=None):
        calls.append((dates, week))
        return [], 1000, False, False

    monkeypatch.setattr(sports, "_feed", feed)
    result = sports._history("ncaaf", dt.date(2026, 1, 10))
    assert set(calls) == {("2025", week) for week in range(1, 16)}
    assert result[3] == dt.date(2025, 8, 1)


@pytest.mark.parametrize("dates,week", [("20261121", None), ("2026", 13)])
def test_college_football_uses_supported_page_size_and_reports_cap(monkeypatch, storage, dates, week):
    def feed(path, params, **kwargs):
        assert params["limit"] == 100
        return {"events": [{}] * 100}

    monkeypatch.setattr(sports.espn, "get", feed)
    assert sports._feed("ncaaf", dates, history=week is not None, week=week)[3]


def test_large_feeds_use_monthly_windows_across_year_boundary(monkeypatch):
    calls = []

    def feed(league, dates, history=False, week=None):
        calls.append(dates)
        return [], 1000, False, False

    monkeypatch.setattr(sports, "_feed", feed)
    result = sports._history("pga", dt.date(2026, 1, 10))
    assert sorted(calls) == [f"2025{month:02d}" for month in range(1, 13)] + ["202601"]
    assert result[3] == dt.date(2025, 1, 10)
