"""Athlete profile regressions across providers and stat formats."""
import json

import pytest
from fastapi import HTTPException

from app import athlete_sources, athletes, sports


def test_game_log_preserves_repeated_stats_and_drops_unplayed_events():
    events = {
        "completed": {"gameDate": "2026-09-22T00:00Z", "gameResult": "W", "opponent": {"displayName": "Away"}},
        "future": {"gameDate": "2026-12-22T00:00Z"},
    }
    rows = [{"eventId": "completed", "stats": ["5", "-3", "2-5"]},
            {"eventId": "future", "stats": ["0", "0", "0-0"]}]
    game, = athletes.parse_game_log({
        "labels": ["YDS", "YDS", "FG"], "displayNames": ["Passing Yards", "Rushing Yards", "Field Goals"],
        "events": events, "seasonTypes": [{"categories": [{"events": rows}]}],
    })
    assert game["opponent"] == "Away"
    result = athletes.performance([game])
    assert result["columns"] == ["Passing Yards", "Rushing Yards", "Field Goals"]
    assert result["games"][0]["stats"]["Field Goals"] == "2-5"
    assert result["games"][0]["numeric"] == {"Passing Yards": 5, "Rushing Yards": -3}
    assert result["metrics"][1]["recent"] == -3


def test_rugby_summary_normalizes_nested_named_stats():
    athlete = {"id": "1", "displayName": "A Player"}
    stats = [{"displayName": "Tries", "value": 0}, {"displayName": "Tackles", "displayValue": "12"}]
    data = {"boxscore": {"players": [{
        "team": {"id": "4"}, "statistics": [{"name": "general", "athletes": [
            {"athlete": athlete, "statistics": [{"name": "general", "stats": stats}]},
            {"athlete": {"id": "2", "displayName": "Sub"}, "didNotPlay": True},
        ]}],
    }]}}
    assert athletes._team_box(data, "4")["1"]["stats"] == {"Tries": 0, "Tackles": "12"}
    assert "2" not in athletes._team_box(data, "4")
    assert athletes._team_box(data, "5") == {}


@pytest.mark.parametrize("retired", [False, True])
def test_individual_log_maps_tennis_sets_and_match_results(monkeypatch, retired):
    last_set = 2 if retired else 6
    competitors = [
        {"id": "1", "athlete": {"displayName": "Sam Player"}, "winner": True,
         "linescores": [{"value": 7, "winner": True}, {"value": last_set, "winner": not retired}]},
        {"id": "2", "athlete": {"displayName": "Another Player", "id": "2"},
         "linescores": [{"value": 6, "winner": False}, {"value": 0 if retired else 3, "winner": False}]},
    ]
    parsed = sports.parse_events({"events": [{"competitions": [{
        "id": "event", "date": "2026-03-03T00:00Z", "competitors": competitors,
        "type": {"slug": "mens-singles"}, "status": {"type": {"state": "post", "completed": True}},
    }]}]}, "atp")
    monkeypatch.setattr(sports, "_history", lambda *args: (parsed, None, False, None, False))
    row, = athletes._individual_results("atp", "1")
    assert row["score"] == ("7–6 2–0" if retired else "7–6 6–3")
    assert row["stats"] == {"Games won": 7 + last_set, "Sets won": 1 if retired else 2, "Win": 1}


def test_pll_reads_all_players_from_league_payload():
    url = "https://img.premierlacrosseleague.com/Players/2026/a-player.webp"
    records = [
        {"firstName": "A", "lastName": "Player", "slug": "a-player",
         "profileUrl": url, "stats": {"gamesPlayed": 4, "goals": 3}},
        {"firstName": "B", "lastName": "Player", "slug": "b-player",
         "profileUrl": "https://unlisted.example/a.png", "stats": {"gamesPlayed": 0, "goals": 0}},
    ]
    html = f'<script>self.__next_f.push({json.dumps([1, json.dumps({"initialPlayers": records})])})</script>'
    first, second = athlete_sources.parse_pll(html)
    assert first["photo"] == "https://premierlacrosseleague.com/api/pll-image/Players/2026/a-player.webp"
    assert first["season_stats"] == {"League season totals": {"Games played": 4, "Goals": 3}}
    assert second["photo"] is None
    assert second["season_stats"] == {}


@pytest.mark.parametrize(("position", "status", "completed", "stats"), [
    ("T3", "F", True, {"Finish position": "T3", "Score to par": -10}),
    ("-", "CUT", False, {}),
    ("-", "WD", False, {}),
])
def test_golf_uses_official_finishing_status(monkeypatch, position, status, completed, stats):
    monkeypatch.setattr(athletes, "_cached", lambda key, load: load())
    monkeypatch.setattr(athletes.espn, "get", lambda *args, **kwargs: {
        "position": {"displayName": position, "id": "4"},
        "type": {"state": "post", "completed": completed}, "displayValue": status,
    })
    event = {"id": "1", "name": "Masters Tournament", "date": "2026-04-09T04:00Z", "day": "2026-04-09"}
    row = athletes._golf_result("pga", event, {"id": "7", "order": 4, "score": -10})
    assert row["day"] == "2026-04-09"
    assert row["stats"] == stats
    assert row["result"] == (None if completed else status)
    annotated = athletes.performance([row])["games"][0]
    assert annotated["numeric"] == ({"Finish position": 3, "Score to par": -10} if completed else {})


def test_golf_team_entrants_are_not_athlete_profiles(monkeypatch):
    field = [
        {"id": str(i), "team": {"displayName": name}, "order": i, "score": "-30"}
        for i, name in enumerate(["Smalley/Springer", "Reitan/Ventura", "Martin/Crowe"], 1)
    ]
    competition = {"id": "team-event", "date": "2026-04-23T04:00Z", "competitors": field,
                   "status": {"type": {"state": "post", "completed": True}}}
    events = sports.parse_events({"events": [{"competitions": [competition]}]}, "pga")
    assert len(events) == 1 and len(events[0]["participants"]) == 3
    monkeypatch.setattr(athletes, "_cached", lambda key, load, **kwargs: load())
    monkeypatch.setattr(sports, "_history", lambda *args: (events, None, False, None, False))
    monkeypatch.setattr(sports, "_feed", lambda *args: (events, None, False, False))
    assert athletes._individual_directory("pga") == []
    assert athletes._individual_results("pga", "1") == []


@pytest.mark.parametrize("sport", ["Baseball", "Softball"])
def test_baseball_event_log_excludes_cumulative_rates(sport):
    stats = {"Hits": "1", "Batting Average": ".192", "OBP Pct + SLG Pct": ".630",
             "pitching · Earned Run Average": "3.24", "batting · OBP": ".323",
             "pitching · Innings Pitched": "1.1"}
    result = athletes.performance([{"stats": stats}], sport)
    assert result["columns"] == ["Hits", "pitching · Innings Pitched"]
    assert result["games"][0]["numeric"] == {"Hits": 1}
    assert result["games"][0]["stats"]["pitching · Innings Pitched"] == "1.1"
    assert [metric["key"] for metric in result["metrics"]] == ["Hits"]


def test_routes_enforce_league_membership_and_return_unavailable_data(monkeypatch):
    monkeypatch.setattr(athletes, "_cached", lambda *args, **kwargs: [
        {"id": "a-player", "name": "A Player", "photo": None, "season_stats": {}},
    ])
    directory = athletes.athlete_directory("volleyball", None)
    assert directory["athletes"] == [{"id": "a-player", "name": "A Player", "photo": None}]
    detail = athletes.athlete_profile("volleyball", "a-player", None)
    assert detail["games"] == []
    assert detail["shooting"] is None
    for league, aid in [("volleyball", "unknown"), ("unknown", "a-player")]:
        with pytest.raises(HTTPException) as error:
            athletes.athlete_profile(league, aid, None)
        assert error.value.status_code == 404
