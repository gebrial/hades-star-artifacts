# Hades' Star data access: findings

Researched 2026-12-25. This note records what data can be fetched from Hades' Star and related services without modifying the game, and what cannot be fetched. It is background research only. Any recommendations at the end are explicitly the assistant's opinion, not decisions or preferences of the project owner.

## Bottom line

- No official Hades' Star account API, developer OAuth flow, or public login endpoint was found. There is no "log in with Hades' Star" way to read a player's account.
- Artifacts stored on a player's Yellow Star planets or in an Artifact Storage Station are private account state. No public or official endpoint found exposes them. They are visible only in the game client UI.
- Three usable sources of game data exist:
  1. An official public Google Cloud Storage bucket with White Star match reports and a live White Star feed.
  2. Official corporation Discord webhooks for Red Star, White Star, live White Star activity, and Quantum Star events.
  3. Community-maintained archives and static game data.
- Steam can provide identity and Steam-side data (profile, playtime, achievements). It does not provide Hades' Star account data.
- The only practical way to collect a player's Yellow Star artifact storage found in this research is reading the game screen (screenshots or screen capture) and running OCR. This project already does that for Shipments, Artifact Storage Station, and Artifact Container screens.

## What "public bucket" means

The "public bucket" is a Google Cloud Storage bucket, which is simply a public folder hosted by Google:

- Bucket: `hades-star-public-xq8f-d4rg-v0d9`
- Base URL: <https://storage.googleapis.com/hades-star-public-xq8f-d4rg-v0d9/>
- XML listing: the base URL above
- JSON listing: <https://storage.googleapis.com/storage/v1/b/hades-star-public-xq8f-d4rg-v0d9/o?maxResults=1000>

Anyone can read it without authentication. It is where the game publishes White Star match reports and the live White Star feed. It is not an account database and contains no Yellow Star or artifact storage data.

### What was in the bucket on 2026-12-25

- 743 objects, 964,214 bytes total.
- 742 UUID-named match reports plus one `ongoing_white_stars.json`.
- Last-modified timestamps spanned 2026-11-24 to 2026-12-25, about 31 days. Community projects report that objects expire after about a month, so history must be archived externally.
- 491 reports were in the older format and 251 in the newer format. The change corresponds with the 2026-12-14 game update window.

### Finished match report format

Each UUID object is a small JSON object with:

- `Corporation1Name`, `Corporation1Id`
- `Corporation2Name`, `Corporation2Id`
- `Corporation1Score`, `Corporation2Score`
- `DateEnded`
- Newer objects also have `Corporation1Badge`, `Corporation2Badge` (each with `Symbol`, `Shape`, `Color1`, `Color2`) and `SolarSystemId`.

Match reports do not contain player lists, ships, modules, maps, replays, or artifact data.

### Live White Star feed

`ongoing_white_stars.json` contains:

- `Updated`: feed timestamp.
- `Matches`: array of live and recently ended matches.

At the time of checking, it contained 170 matches (140 not ended, 30 ended) and 3,179 distinct players. Each match has:

- `SolarSystemId`
- Both corporations: name, ID, badge, score, level, XP, slot
- `StartTime`, `ScheduledEndTime`, `Ended`
- `Corporation1Players` and `Corporation2Players`: players with `PlayerID` (64-character hexadecimal opaque ID), `PlayerName`, and `Ships` (`ShipType`, `ShipLevel`), or `Ships: null`

Live-feed scores are unreliable (often 0), so final results should come from the finished match reports. Player lists and ship details appear only in the live feed; finished reports omit them. Community projects poll the live feed every few minutes and archive it to build player history.

A cross-origin GET/OPTIONS check from a non-Google origin did not return an `Access-Control-Allow-Origin` header. That means a browser-only page on another domain cannot fetch the bucket directly; a backend, proxy, or scheduled archiver is needed.

## Corporation Discord webhook

Since the 2025.1 update, corporation officers can configure a Discord webhook in the game's Corporation settings. The game posts Discord webhook requests containing an embed, an image, and a `data.json` attachment with the raw event.

### Access requirements

- A Discord bot in the corporation's server, with permission to view the channel and read message history.
- Discord's privileged Message Content intent enabled, because Discord otherwise hides message attachments from bots.
- The bot should only read messages that carry a Discord `webhook_id`, and should validate all payloads as untrusted input.
- Alternatively, a community project tried relaying the game's webhook through its own endpoint and forwarding it to Discord. That is less certain because the game may expect a real Discord webhook URL; reading the Discord channel is the supported, robust approach.

### Event types observed

Payload formats are community-observed, not officially documented. They may change.

| Event | Data observed |
| --- | --- |
| `RedStarStarted` | `StarSystemID`, `StarLevel`, `DarkRedStar`, `Players` (`PlayerID`, `PlayerName`), `Corporation` (ID, name, badge indices), `Timestamp` |
| `RedStarEnded` | `PlayersWhoContributed`, `RSEventPoints`, `Corporation`, `Timestamp`. Early 2025 posts lacked `Corporation` |
| `WhiteStarStarted` | `WhiteStarID`, `Opponent`, `OurParticipants`, `OpponentParticipants`, `Slot`, `IsUnderdog`, `Corporation`; newer posts include `StartTime` and `SolarSystemId` |
| `WhiteStarEnded` | `OurScore`, `OpponentScore`, `XPGained`, `Opponent`, `Corporation`; newer posts include `StartTime` and `SolarSystemId` |
| Live White Star activity | `WhiteStarShipWarpedIn`, `WhiteStarShipWarpedOut`, `WhiteStarShipDestroyed`, relic deliveries; may include ship type and `Modules` (`Name`, `Level`, `QuantumType`, `QuantumLevel`) |
| Quantum Star events | `QuantumStarFlareupSchedule`, `QuantumStarFlareupRushed`, `QuantumStarFlareupEnded`, `QuantumStarBaseDestroyed`, `QuantumStarArtifactPickedUp`, `QuantumStarArtifactDropped`, `QuantumStarArtifactBoosted`, `QuantumStarShipmentLoaded`, and other `QuantumStar*` types |

The official 2026-12-14 server update notes that corporation Discord integrations now also post White Star and Quantum Star events. Quantum Star events can include player names, gate members, flare-up times, artifacts made quantum, yield bonuses, artifact type and level, credits, and hydrogen remaining. These are Quantum Star events, not Yellow Star storage.

The webhook is corporation-scoped and only exists for corporations that enable it. It does not expose a player's Yellow Star planets, stations, resources, tech, or stored artifacts.

## Community and static game data

### HadesStarCommunityData

<https://github.com/CapricanDRJ/HadesStarCommunityData> (MIT license)

An automated community archive updated roughly every three hours at the time of research. Useful files:

- `whitestar_matches.json`: about 36,000 historical White Star matches going back to late 2023, with corporation results, dates, and game storage keys.
- `whitestar_scoreboard.json`: about 2,097 corporations with Elo ratings, win/loss/draw records, bonus expiry, and Discord invite codes.
- `players_scoreboard.json`: about 6,821 players with opaque ID, display name, TrueSkill-style rating, games played, last active timestamp, and corporation history.
- `rsEventScores.csv`: Red Star Event scores by season and level.
- `rsBotStats.json`: community Red Star queue statistics using hashed user and server IDs.
- Other data and pages: corporation bonuses, invites, community servers.

This is an unofficial archive. It covers White Star history and derived ratings, not private player inventory.

### Hades' Star Wiki

<https://hadesstar.wiki/>

Fan wiki, not affiliated with Parallel Space. It presents game data from version 6.600.0, White Star results, corporations, players, Red Star events, and community servers. Its stated data sources are the official public data plus HadesStarCommunityData. It is a reference site without an official API.

### HadesSpace

<https://github.com/userXinos/HadesSpace> (AGPL-3.0)

Static game data compiled from game tables and assets: modules, ships, stations, planets, star rules, icons, locales, and calculators. Useful for game mechanics and tool data, not player accounts. This repository already uses its Quantum Star icons.

### HS Compendium

<https://hs-compendium.com/api.html>

Third-party Discord bot with an API that returns user-entered technology levels using a bot API key created with `%apikey`. The data is submitted by users to the bot, not fetched from Hades' Star. The documentation dates to 2019-2020, so its current status is uncertain.

### Titans Star Hub (reference implementation)

<https://github.com/Trickyterror/hades-star-hub>

A recent community project that polls the public bucket and live feed, reads corporation webhook messages through a Discord bot, archives events, and exposes a read-only JSON API for corporations, players, White Stars, Red Stars, and Quantum Star data. No license file was visible in the repository when checked, so it is useful as a design reference but not as code to copy without permission.

## Steam and login options

- **Steam OpenID 2.0** can authenticate a Steam user and return their SteamID64. It is useful as an identity login.
- Public Steam Web API data may include profile summary, owned games, playtime, and achievements if the user's profile and game details are public. Hades' Star has 15 Steam achievements, and global achievement percentages are publicly readable without a key.
- Hades' Star on Steam automatically saves game progress to the Steam account. The game's support page says there is no way to sign in or out on Steam.
- No public endpoint was found that maps a SteamID to a Hades' Star player ID or returns Hades' Star account state. The game's privacy policy describes using the platform account identifier for login and game operation; it does not describe a third-party account API.
- Mobile platform accounts (Game Center, Google Play) similarly authenticate a platform identity and do not provide a public Hades' Star data API.
- Discord OAuth can identify Discord users and authorize bot installation for the corporation webhook workflow, but it does not identify a Hades' Star player by itself. A Discord user has to be linked to a player manually or through observed webhook participation.

## Not available

No access was found for:

- Yellow Star system layout, planets, sectors, stations, or warp lanes
- Artifacts stored on planets, in Artifact Storage Stations, or in Artifact Containers
- Resources: credits, hydrogen, crystals
- Player level, XP, influence, or leaderboard ranking
- Technology and module levels outside webhook events
- Artifacts, blueprints, shipments, or inventory
- Blue Star results
- Red Star details outside a corporation's own webhook events
- Corporation chat, friends, mail, or in-game profile data
- Player search by ID or name through an official API

The game's Terms of Service prohibit reverse engineering, unauthorized access, and third-party software that modifies or interferes with the service. Network interception, memory reading, or client modification to obtain account state would conflict with those terms and should not be used.

## Yellow Star artifact storage specifically

The data the project owner wanted (artifacts stored in a player's Yellow Star planets or stations) is not exposed by the public bucket, the corporation webhook, community datasets, or Steam. It lives only in the player's private game state and is rendered by the game client.

The practical workaround is screen reading:

- The existing scanner parses planet Shipments screens and Artifact Storage Station / Artifact Container screens in this repository.
- It has a live Steam capture mode (`hs_arts.py capture`) where the player captures each planet screen manually.
- A tool could store parsed artifacts under a player profile, but that is still screenshot or screen-capture based, not a server fetch.

This is an observation from the existing code and README, not a proposed change.

## Sources checked

- [Hades' Star public data bucket](https://storage.googleapis.com/hades-star-public-xq8f-d4rg-v0d9/) (list and sampled objects, 2026-12-25)
- [HadesStarCommunityData](https://github.com/CapricanDRJ/HadesStarCommunityData)
- [Hades' Star Wiki](https://hadesstar.wiki/)
- [HadesSpace](https://github.com/userXinos/HadesSpace)
- [HS Compendium API](https://hs-compendium.com/api.html)
- [hades-star-hub repository](https://github.com/Trickyterror/hades-star-hub), including `docs/adr/0003-read-red-stars-from-discord-channel.md`, `src/hshub/models.py`, `src/hshub/quantum.py`, `src/hshub/ws_activity.py`, and `infra/cdk.json`
- [Hades' Star 2025.1 changelog](https://blog.hadesstar.com/2025/04/hades-star-20251-detailed-changelog.html)
- [Hades' Star 2025.2 changelog](https://blog.hadesstar.com/2025/10/hades-star-20252-detailed-changelog.html) (removed hiding White Stars from public list)
- [Hades' Star server update, 2026-12-14](https://blog.hadesstar.com/2026/12/server-update-december-14.html)
- [Hades' Star Terms of Service](https://hadesstar.com/terms_of_service.html)
- [Hades' Star Privacy Policy](https://hadesstar.com/en/privacy_policy.html)
- [Hades' Star support page](https://hadesstar.com/en/support.html)
- [Hades' Star on Steam](https://store.steampowered.com/app/755800/Hades_Star/)
- [Steam global achievement percentages for app 755800](https://api.steampowered.com/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/?gameid=755800)
- [Steam authentication documentation](https://partner.steamgames.com/doc/features/auth)
- This repository's `README.md` and `hs_arts.py`

## Recommendations (assistant's opinion only)

These are suggestions from the assistant. They are not decisions, preferences, or commitments made by the project owner, and the project owner has said they do not want to pursue a build direction right now.

1. If artifact inventory is revisited, treat it as a screen-reading feature rather than a server-fetch feature. Focus on making the existing screenshot parser smoother on Steam and mobile, and on storing results per player under an account profile.
2. Do not rely on network interception or client reverse engineering for Yellow Star storage. It conflicts with the Terms of Service and risks account action.
3. Before depending on the public bucket or corporation webhooks for a lasting product, ask Parallel Space for confirmation that third-party use is acceptable and whether webhook payload formats can be documented.
4. If third-party data is used, keep attribution and respect the licenses: HadesStarCommunityData is MIT, HadesSpace is AGPL-3.0, and hades-star-hub had no visible license.
5. Avoid promising per-account game data from Steam or Discord login alone. Those logins establish identity only.
