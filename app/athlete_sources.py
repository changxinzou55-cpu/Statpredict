"""Season statistics from NCAA, The FOSH and the Premier Lacrosse League."""
import hashlib
import json
import re
from collections.abc import Callable
from html.parser import HTMLParser
from typing import NamedTuple
from urllib.parse import urlsplit

import requests

PLL_IMAGE_HOST = "img.premierlacrosseleague.com"
PLL_SITE_HOST = "premierlacrosseleague.com"


def _pll_photo(url):
    photo = urlsplit(url or "")
    if photo.scheme != "https" or photo.netloc != PLL_IMAGE_HOST:
        return None
    # The league's first-party image endpoint serves the headshots from its CDN.
    return photo._replace(netloc=PLL_SITE_HOST, path="/api/pll-image" + photo.path, fragment="").geturl()


def _html(url):
    response = requests.get(url, timeout=8)
    response.raise_for_status()
    return response.text


def _identity(name, team, **fields):
    key = hashlib.sha256(f"{team}\0{name}".encode()).hexdigest()[:24]
    return {"id": key, "name": name, "team_name": team, "season_stats": {}, **fields}


class _StatTable(HTMLParser):
    def __init__(self):
        super().__init__()
        self.rows = []
        self._table = 0
        self._row = None
        self._cell = None

    def handle_starttag(self, tag, attrs):
        if tag == "table":
            self._table += 1
        elif self._table and tag == "tr":
            self._row = []
        elif self._row is not None and tag in ("th", "td"):
            self._cell = []

    def handle_data(self, data):
        if self._cell is not None:
            self._cell.append(data)

    def handle_endtag(self, tag):
        if tag == "table":
            self._table -= 1
        elif tag == "tr" and self._row is not None:
            if self._row:
                self.rows.append(self._row)
            self._row = None
        elif tag in ("th", "td") and self._cell is not None:
            self._row.append(" ".join("".join(self._cell).split()))
            self._cell = None


def ncaa_players(sport, categories):
    players = {}
    for category, title in categories.items():
        parser = _StatTable()
        parser.feed(_html(f"https://www.ncaa.com/stats/{sport}/d1/current/individual/{category}"))
        if not parser.rows or parser.rows[0][:3] != ["Rank", "Name", "Team"]:
            continue
        columns, *rows = parser.rows
        for cells in rows:
            if len(cells) != len(columns):
                continue
            row = dict(zip(columns, cells))
            if not row["Name"] or not row["Team"]:
                continue
            p = _identity(row["Name"], row["Team"], position=row.get("Position"), height=row.get("Height"))
            stats = players.setdefault(p["id"], p)["season_stats"]
            stats[title] = {"Rank": row["Rank"], **{
                key: value for key, value in row.items() if key not in {"Rank", "Name", "Team", "Cl", "Height", "Position"}
            }}
    if not players:
        raise ValueError("NCAA leaderboard table unavailable")
    return list(players.values())


def water_polo():
    response = requests.get("https://www.thefosh.net/api/v1/statistics/leaders",
                            params={"leagueid": 1, "gender": "M"}, timeout=8)
    response.raise_for_status()
    players = {}
    data = response.json()
    for group in data.get("leaders") or []:
        for rank, row in enumerate(group["leaders"], 1):
            p = _identity(" ".join(row["name"].split()), row["team"])
            stats = players.setdefault(p["id"], p)["season_stats"]
            values = {"Rank": rank, "Games played": row["gp"], group["category"]: row["stat"]}
            if len(group["headers"]) > 1 and group["headers"][1] != "GP" and row.get("secondary") is not None:
                values[group["headers"][1]] = row["secondary"]
            stats[group["category"]] = values
    if not players:
        raise ValueError("Water polo leaderboard unavailable")
    return list(players.values())


PLL_STATS = {"gamesPlayed": "Games played", "points": "Points", "goals": "Goals",
             "twoPointGoals": "Two-point goals", "assists": "Assists", "shots": "Shots",
             "shotsOnGoal": "Shots on goal", "groundBalls": "Ground balls", "turnovers": "Turnovers",
             "causedTurnovers": "Caused turnovers", "faceoffsWon": "Faceoffs won", "saves": "Saves"}


def parse_pll(html):
    # The paginated league table embeds its full current-season player array.
    decoder = json.JSONDecoder()
    scripts = re.finditer(r"self\.__next_f\.push\((\[1,.*?\])\)</script>", html)
    chunks = "".join(json.loads(match[1])[1] for match in scripts)
    marker = '"initialPlayers":'
    offset = chunks.find(marker)
    if offset < 0:
        raise ValueError("PLL player table unavailable")
    records, _ = decoder.raw_decode(chunks[offset + len(marker):].lstrip())
    players = []
    for row in records:
        if not row.get("slug") or not row.get("firstName") or not row.get("lastName"):
            continue
        team = row.get("team") or {}
        stats = row.get("stats") or {}
        players.append({"id": row["slug"], "name": f"{row['firstName']} {row['lastName']}",
                        "position": row.get("positionName"), "jersey": row.get("jerseyNum"),
                        "team_name": " ".join(filter(None, [team.get("location"), team.get("fullName")])),
                        "photo": _pll_photo(row.get("profileUrl")),
                        "season_stats": {"League season totals": {
                            label: stats[key] for key, label in PLL_STATS.items() if stats.get(key) is not None
                        }} if stats.get("gamesPlayed") else {}})
    if not players:
        raise ValueError("PLL player table empty")
    return players


class Source(NamedTuple):
    name: str
    note: str
    players: Callable[[], list[dict]]


LEAGUES = {
    "volleyball": Source("NCAA", "Includes athletes on selected NCAA Division I leaderboards.",
                         lambda: ncaa_players("volleyball-women", {43: "Blocks per set", 3: "Assists per set",
                             2: "Kills per set", 44: "Digs per set", 42: "Aces per set"})),
    "field-hockey": Source("NCAA", "Includes athletes on selected NCAA Division I leaderboards.",
                           lambda: ncaa_players("fieldhockey", {428: "Goals per game", 429: "Assists per game",
                               431: "Saves per game", 449: "Defensive saves"})),
    "water-polo": Source("The FOSH", "Includes athletes on the NCAA men's water polo leaderboards.", water_polo),
    "pll": Source("Premier Lacrosse League", "Includes athletes in the league's current player statistics table.",
                  lambda: parse_pll(_html("https://stats.premierlacrosseleague.com/player-table"))),
}
