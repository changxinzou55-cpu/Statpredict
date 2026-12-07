"""Athlete directories and season/game records from verified competition feeds."""
import datetime as dt
import json
import re
import threading
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from statistics import mean
from urllib.parse import urlsplit

import requests
from fastapi import APIRouter, HTTPException, Query

from . import athlete_sources, db, espn, soccer, sports
from .nba_ingest import _parse_shots
from .service import ZONES, zone_of

router = APIRouter(prefix="/api/sports")
COMMON = "https://site.api.espn.com/apis/common/v3/sports"
CORE = "https://sports.core.api.espn.com/v2/sports"
INDIVIDUAL = {"atp", "wta", "pga", "lpga", "f1", "indycar", "nascar", "ufc"}
BOX_SCORE_ONLY = {"softball", "six-nations", "nrl", "afl"}
GAME_LIMIT = 8
BASEBALL_SEASON_RATES = {
    "avg", "batting average", "obp", "on base percentage", "on-base percentage",
    "slg", "slugging percentage", "ops", "obp pct + slg pct",
    "on-base plus slugging", "era", "earned run average", "whip",
    "walks plus hits per inning pitched",
}
_locks = [threading.Lock() for _ in range(32)]
_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="athlete-feeds")


def _cached(key, load, ttl=6 * 3600):
    con = db.conn()
    with _locks[hash(key) % len(_locks)]:
        row = con.execute("SELECT checked, payload FROM athlete_feeds WHERE key=?", (key,)).fetchone()
        now = time.time()
        if row and now - row["checked"] < ttl:
            return json.loads(row["payload"])
        try:
            data = load()
        except (espn.EspnError, requests.RequestException, ValueError):
            return json.loads(row["payload"]) if row else None
        with con:
            con.execute("INSERT OR REPLACE INTO athlete_feeds VALUES(?,?,?)", (key, now, json.dumps(data)))
            con.execute("DELETE FROM athlete_feeds WHERE checked < ?", (now - 14 * 86400,))
        return data


def _get(path, params=None):
    return espn.get(path, params, retries=1, timeout=8)


def _league(league):
    if league in soccer.LEAGUES:
        return "Football / soccer", soccer.LEAGUES[league], "soccer/" + league
    if league not in sports.LEAGUES:
        raise HTTPException(404, "League not in the athlete directory")
    sport, name, path, _ = sports.LEAGUES[league]
    return sport, name, path


def _espn_image(image):
    url = image.get("href") if isinstance(image, dict) else image
    if isinstance(url, str):
        parsed = urlsplit(url)
        if parsed.scheme == "https" and parsed.hostname == "a.espncdn.com":
            return url
    return None


def _athlete(value):
    aid = value.get("id")
    name = value.get("displayName") or value.get("fullName")
    if not aid or not name:
        return None
    position = value.get("position") or {}
    return {"id": str(aid), "name": name, "position": position.get("abbreviation") or position.get("displayName"),
            "photo": _espn_image(value.get("headshot")), "jersey": value.get("jersey"),
            "height": value.get("displayHeight"), "age": value.get("age")}


def _espn_teams(path):
    limit = 1000 if path == "football/college-football" else 500
    payload = _get(path + "/teams", {"limit": limit})
    teams = {}
    for sport in payload.get("sports") or []:
        for league in sport.get("leagues") or []:
            for entry in league.get("teams") or []:
                team = entry.get("team") or {}
                team_id = team.get("id")
                if team_id and team.get("displayName"):
                    teams[str(team_id)] = {"id": str(team_id), "name": team["displayName"],
                                           "logo": _espn_image((team.get("logos") or [None])[0]),
                                           "color": team.get("color")}
    return sorted(teams.values(), key=lambda team: team["name"])


def _espn_roster(path, team_id):
    def load():
        params = {"limit": 200} if path == "football/college-football" else None
        data = _get(f"{path}/teams/{team_id}/roster", params)
        roster = {}
        for entry in data.get("athletes") or []:
            for person in entry.get("items", [entry]):
                athlete = _athlete(person)
                if athlete:
                    if path.startswith("soccer/"):
                        groups = ((person.get("statistics") or {}).get("splits") or {}).get("categories") or []
                        athlete["season_stats"] = {
                            group["displayName"]: _named_stats(group["stats"])
                            for group in groups if group.get("displayName") and group.get("stats")
                        }
                    roster[athlete["id"]] = athlete
        return roster
    return _cached(f"roster-v3:{path}:{team_id}", load) or {}


def _number(raw):
    # Hyphenated makes/attempts, innings pitched, and race times are display strings.
    return sports._number(str(raw).removesuffix("%"))


def _named_stats(stats):
    return {s["displayName"]: s.get("displayValue", s.get("value")) for s in stats if s.get("displayName")}


def _game_row(date, opponent, result, score, stats):
    return {"date": date, "opponent": opponent, "result": result, "score": score, "stats": stats}


def parse_game_log(data):
    labels = data.get("labels") or []
    names = data.get("displayNames") or []
    if len(names) != len(labels):
        names = labels
    # ESPN repeats column abbreviations across categories, e.g. passing and rushing YDS.
    columns = [name if names.count(name) == 1 else f"{name} ({i + 1})" for i, name in enumerate(names)]
    rows = {}
    events = data.get("events") or {}
    for season in data.get("seasonTypes") or []:
        for category in season.get("categories") or []:
            for row in category.get("events") or []:
                event_id = str(row.get("eventId", ""))
                event = events.get(event_id) or {}
                date = event.get("gameDate")
                values = row.get("stats") or []
                if not date or not values or len(values) != len(columns) or not event.get("gameResult"):
                    continue
                stats = {k: v for k, v in zip(columns, values) if v not in (None, "", "-", "--")}
                opponent = (event.get("opponent") or {}).get("displayName") or "Opponent unavailable"
                rows[event_id] = {"event_id": event_id, **_game_row(date, opponent, event["gameResult"],
                                                                    event.get("score"), stats)}
    return sorted(rows.values(), key=lambda row: sports._timestamp(row["date"]), reverse=True)[:32]


def _game_log(path, aid):
    return _cached(f"log:{path}:{aid}", lambda: parse_game_log(_get(f"{COMMON}/{path}/athletes/{aid}/gamelog"))) or []


def _team_games(league, path, team_id):
    def load():
        events = []
        for season in (dt.datetime.now(sports.ET).year, dt.datetime.now(sports.ET).year - 1):
            try:
                schedule = _get(f"{path}/teams/{team_id}/schedule", {"season": season})
            except espn.EspnError:
                continue
            events = [e for e in sports.parse_events(schedule, league) if e["completed"]
                      and any(p["id"] == team_id for p in e["participants"])]
            if events:
                break
        if not events:
            history, _, _, _, _ = sports._history(league, dt.datetime.now(sports.ET).date())
            events = [e for e in history if e["completed"] and any(p["id"] == team_id for p in e["participants"])]
        return sorted(events, key=lambda e: e["date"], reverse=True)[:GAME_LIMIT]
    return _cached(f"team-games:{path}:{team_id}", load) or []


def _team_box(data, team_id):
    roster = {}
    for group in (data.get("boxscore") or {}).get("players") or []:
        if str((group.get("team") or {}).get("id")) != team_id:
            continue
        for category in group.get("statistics") or []:
            labels = category.get("labels") or category.get("keys") or []
            headings = category.get("descriptions") or []
            if len(headings) != len(labels):
                headings = labels
            group_name = category.get("name") or category.get("type") or category.get("displayName")
            for row in category.get("athletes") or []:
                athlete = _athlete(row.get("athlete") or {})
                if not athlete or row.get("didNotPlay"):
                    continue
                p = roster.setdefault(athlete["id"], {**athlete, "stats": {}})
                for stats in row.get("statistics") or []:
                    p["stats"].update(_named_stats(stats.get("stats") or []))
                for label, value in zip(headings, row.get("stats") or []):
                    if value not in (None, "", "-", "--"):
                        p["stats"][f"{group_name} · {label}" if group_name else label] = value
    return roster


def _box(path, event_id, team_id=None):
    def load():
        data = _get(path + "/summary", {"event": event_id})
        if team_id:
            return _team_box(data, team_id)
        shots = _parse_shots(event_id, data)
        return [[s[2], s[4], s[5], s[6], s[7]] for s in shots if 0 <= s[4] <= 50 and -5.25 <= s[5] <= 41.75]
    return _cached(f"box-v2:{path}:{event_id}:{team_id or 'shots'}", load)


def _recent_team_players(league, path, team_id):
    games = _team_games(league, path, team_id)
    boxes = _pool.map(lambda event: _box(path, event["id"], team_id), games)
    players = {}
    for event, box in zip(games, boxes):
        opponent = next((p["name"] for p in event["participants"] if p["id"] != team_id), event["name"])
        result = "D" if "draw" in event["outcome"] else ("W" if team_id in event["outcome"] else "L")
        own = next(p for p in event["participants"] if p["id"] == team_id)
        other = next((p for p in event["participants"] if p["id"] != team_id), {})
        score = f"{own['score']:g}–{other['score']:g}" if own["score"] is not None and other.get("score") is not None else None
        for aid, participant in (box or {}).items():
            identity = {k: v for k, v in participant.items() if k != "stats"}
            player = players.setdefault(aid, {**identity, "games": []})
            player["games"].append({"event_id": event["id"], **_game_row(
                event["date"], opponent, result, score, participant["stats"])})
    return players


def _core_profile(path, aid):
    sport, league = path.split("/")

    def profile(url):
        try:
            return _get(url)
        except espn.EspnError:
            return {}

    def load():
        data = profile(f"{CORE}/{sport}/leagues/{league}/athletes/{aid}")
        if not _espn_image(data.get("headshot")):
            generic = profile(f"{CORE}/{sport}/athletes/{aid}")
            if generic.get("id") and str(generic["id"]) == aid:
                data = {**data, **generic}
        return _athlete(data) or {}
    return _cached(f"core:{path}:{aid}", load) or {}


def _individual_directory(league):
    def load():
        history, _, _, _, _ = sports._history(league, dt.datetime.now(sports.ET).date())
        latest, _, _, _ = sports._feed(league)
        players = {}
        for event in history + latest:
            if not event["field_complete"]:
                continue
            for person in event["participants"]:
                if not person.get("is_team"):
                    players[person["id"]] = {"id": person["id"], "name": person["name"]}
        return list(players.values())
    return _cached(f"entrants-v2:{league}", load, ttl=3600) or []


def _golf_result(league, event, person):
    event_id, aid = event["id"], person["id"]
    tournament = event.get("tournament_id", event_id)
    path = f"{CORE}/golf/leagues/{league}/events/{tournament}/competitions/{event_id}/competitors/{aid}/status"

    def load():
        status = espn.get(path, retries=1, timeout=4)
        position = (status.get("position") or {}).get("displayName")
        kind = status.get("type") or {}
        if kind.get("completed") and re.fullmatch(r"T?[1-9][0-9]*", str(position)):
            return {"position": position}
        return {"result": status.get("displayValue") if kind.get("state") == "post" else None}

    official = _cached(f"golf-result:{league}:{event_id}:{aid}", load) or {}
    stats = {}
    if "position" in official:
        stats["Finish position"] = official["position"]
        if person["score"] is not None:
            stats["Score to par"] = person["score"]
    return {"event_id": event_id, "day": event["day"],
            **_game_row(event["date"], event["name"], official.get("result"), None, stats)}


def _individual_results(league, aid):
    history, _, _, _, _ = sports._history(league, dt.datetime.now(sports.ET).date())
    entries = []
    for event in sorted(history, key=lambda e: e["date"], reverse=True):
        if not event["completed"] or not event["field_complete"]:
            continue
        person = next((p for p in event["participants"] if p["id"] == aid and not p.get("is_team")), None)
        if person:
            entries.append((event, person))
        if len(entries) == 32:
            break
    if league in {"pga", "lpga"}:
        return list(_pool.map(lambda entry: _golf_result(league, *entry), entries))

    rows = []
    for event, person in entries:
        stats, score = {}, None
        if league in {"atp", "wta", "ufc"}:
            other = next(p for p in event["participants"] if p["id"] != aid)
            opponent = other["name"]
            sets, opponent_sets = person.get("sets") or [], other.get("sets") or []
            if sets and len(sets) == len(opponent_sets) and None not in sets + opponent_sets:
                score = " ".join(f"{a:g}–{b:g}" for a, b in zip(sets, opponent_sets))
                stats["Games won"] = sum(sets)
            if "sets_won" in person:
                stats["Sets won"] = person["sets_won"]
            result = "D" if "draw" in event["outcome"] else ("W" if aid in event["outcome"] else "L")
            stats["Win"] = int(result == "W")
        else:
            opponent, result = event["name"], None
            if person["order"] is not None:
                stats["Finish position"] = person["order"]
        rows.append({"event_id": event["id"], **_game_row(event["date"], opponent, result, score, stats)})
    return rows


def _shooting(path, aid, games):
    groups = _pool.map(lambda game: _box(path, game["event_id"]), games[:5])
    points, mapped_games = [], 0
    for group in groups:
        selected = [s[1:] for s in group or [] if s[0] == aid]
        if selected:
            points.extend(selected)
            mapped_games += 1
    zones = {key: [0, 0] for key in ZONES}
    for x, y, made, value in points:
        zone = zones[zone_of(x, y, value)]
        zone[0] += made
        zone[1] += 1
    return {"shots": points, "games": mapped_games, "zones": [
        {"zone": key, "label": ZONES[key], "made": made, "att": attempts, "pct": made / attempts if attempts else None,
         "value": 3 if key in ("corner3", "above3") else 2}
        for key, (made, attempts) in zones.items()
    ]}


def performance(games, sport=None):
    # Keep tables in source column order and choose relevant numeric options for the graph.
    if sport in {"Baseball", "Softball"}:
        # ESPN supplies season-to-date rates alongside the game's counting stats.
        games = [{**game, "stats": {
            label: value for label, value in game["stats"].items()
            if label.lower().split(" · ")[-1] not in BASEBALL_SEASON_RATES
        }} for game in games]
    columns = list(dict.fromkeys(label for game in games for label in game["stats"]))
    numeric = defaultdict(list)
    annotated = []
    for game in games:
        values = {}
        for key, raw in game["stats"].items():
            value = _number(str(raw).removeprefix("T") if key == "Finish position" else raw)
            if value is not None and key.lower().split(" · ")[-1] != "innings pitched":
                numeric[key].append(value)
                values[key] = value
        annotated.append({**game, "numeric": values})
    metrics = [{"key": key, "average": round(mean(values), 2), "recent": round(mean(values[:5]), 2),
                "sample": len(values)} for key, values in numeric.items()]
    return {"games": annotated, "columns": columns, "metrics": metrics}


def _team_for(teams, team):
    selected = next((row for row in teams if row["id"] == team), None)
    if team and not selected:
        raise HTTPException(404, "Team not in this competition")
    return selected


def _directory(league, path, team):
    if league in INDIVIDUAL:
        sports._init()
        return [], None, _individual_directory(league), "ESPN event entries", "Includes participants in recent ESPN event feeds."
    if league in athlete_sources.LEAGUES:
        source = athlete_sources.LEAGUES[league]
        players = _cached(f"source-roster-v2:{league}", source.players) or []
        return [], None, players, source.name, source.note
    teams = _cached(f"teams-v2:{path}", lambda: _espn_teams(path)) or []
    selected = _team_for(teams, team)
    if not selected:
        return teams, None, [], "ESPN team rosters", ""
    # For these leagues roster feeds may list athletes from older seasons.
    if league in BOX_SCORE_ONLY:
        sports._init()
        roster = _recent_team_players(league, path, team)
        return teams, selected, list(roster.values()), "ESPN box scores", "Includes players recorded in recent box scores."
    roster = _espn_roster(path, team)
    if not roster and league == "college-baseball":
        sports._init()
        roster = _recent_team_players(league, path, team)
        return teams, selected, list(roster.values()), "ESPN box scores", "Includes players recorded in recent box scores."
    return teams, selected, list(roster.values()), "ESPN team rosters", ""


@router.get("/{league}/athletes")
def athlete_directory(league: str, team: str | None = Query(default=None, max_length=80)):
    sport, label, path = _league(league)
    teams, selected, players, source, note = _directory(league, path, team)
    # Return identity only. Logs and tables are loaded on the profile, not in the directory.
    entries = [{k: v for k, v in p.items() if k not in {"games", "season_stats"}} for p in players]
    return {"league": league, "name": label, "sport": sport, "teams": teams, "team": selected,
            "athletes": sorted(entries, key=lambda p: p["name"]), "source": source, "note": note}


@router.get("/{league}/athletes/{aid}")
def athlete_profile(league: str, aid: str, team: str | None = Query(default=None, max_length=80)):
    sport, label, path = _league(league)
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", aid):
        raise HTTPException(404, "Athlete not in this competition")
    _, selected, athletes, source, note = _directory(league, path, team)
    p = next((person for person in athletes if person["id"] == aid), None)
    if not p:
        raise HTTPException(404, "Athlete not in this competition or team")
    games = p.get("games") or []
    shooting = None
    if league not in athlete_sources.LEAGUES:
        profile = _core_profile(path, aid) if not p.get("photo") else {}
        p = {**p, **{key: val for key, val in profile.items()
                      if key not in ("id", "name") and val and not p.get(key)}}
        if league in INDIVIDUAL:
            games = _individual_results(league, aid)
        elif league not in BOX_SCORE_ONLY:
            games = _game_log(path, aid)
        if not games and selected and league == "college-baseball":
            sports._init()
            p_from_box = _recent_team_players(league, path, team).get(aid, {})
            games = p_from_box.get("games") or []
        if sport == "Basketball" and games:
            shooting = _shooting(path, aid, games)
        source = "ESPN"
    return {"league": league, "competition": label, "sport": sport,
            "athlete": {k: v for k, v in p.items() if k != "games"},
            "team": selected, "source": source, "note": note, "shooting": shooting,
            **performance(games, sport)}
