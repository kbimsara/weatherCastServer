from __future__ import annotations

from dataclasses import asdict, dataclass


@dataclass(frozen=True)
class District:
    slug: str
    name: str
    province: str
    latitude: float
    longitude: float
    region: str

    def to_dict(self) -> dict[str, object]:
        return asdict(self)


DISTRICTS: tuple[District, ...] = (
    District(
        slug="kalutara",
        name="Kalutara",
        province="Western",
        latitude=6.5854,
        longitude=79.9607,
        region="Southwest Coast",
    ),
    District(
        slug="colombo",
        name="Colombo",
        province="Western",
        latitude=6.9271,
        longitude=79.8612,
        region="West Coast",
    ),
    District(
        slug="gampaha",
        name="Gampaha",
        province="Western",
        latitude=7.0873,
        longitude=80.0144,
        region="West Lowlands",
    ),
    District(
        slug="kandy",
        name="Kandy",
        province="Central",
        latitude=7.2906,
        longitude=80.6337,
        region="Central Highlands",
    ),
    District(
        slug="nuwara-eliya",
        name="Nuwara Eliya",
        province="Central",
        latitude=6.9497,
        longitude=80.7891,
        region="Upcountry",
    ),
    District(
        slug="galle",
        name="Galle",
        province="Southern",
        latitude=6.0535,
        longitude=80.2210,
        region="South Coast",
    ),
    District(
        slug="matara",
        name="Matara",
        province="Southern",
        latitude=5.9549,
        longitude=80.5550,
        region="Deep South Coast",
    ),
    District(
        slug="jaffna",
        name="Jaffna",
        province="Northern",
        latitude=9.6615,
        longitude=80.0255,
        region="Northern Peninsula",
    ),
    District(
        slug="anuradhapura",
        name="Anuradhapura",
        province="North Central",
        latitude=8.3114,
        longitude=80.4037,
        region="North Central Dry Zone",
    ),
    District(
        slug="polonnaruwa",
        name="Polonnaruwa",
        province="North Central",
        latitude=7.9403,
        longitude=81.0188,
        region="North Central Dry Zone",
    ),
    District(
        slug="trincomalee",
        name="Trincomalee",
        province="Eastern",
        latitude=8.5874,
        longitude=81.2152,
        region="Northeast Coast",
    ),
    District(
        slug="batticaloa",
        name="Batticaloa",
        province="Eastern",
        latitude=7.7310,
        longitude=81.6747,
        region="East Coast",
    ),
    District(
        slug="kurunegala",
        name="Kurunegala",
        province="North Western",
        latitude=7.4863,
        longitude=80.3647,
        region="Intermediate Zone",
    ),
    District(
        slug="badulla",
        name="Badulla",
        province="Uva",
        latitude=6.9934,
        longitude=81.0550,
        region="Uva Highlands",
    ),
    District(
        slug="ratnapura",
        name="Ratnapura",
        province="Sabaragamuwa",
        latitude=6.6828,
        longitude=80.3992,
        region="Wet Zone Foothills",
    ),
)

DISTRICTS_BY_SLUG: dict[str, District] = {d.slug: d for d in DISTRICTS}
DEFAULT_DISTRICT_SLUG = "kalutara"


def get_district(slug: str | None) -> District | None:
    if not slug:
        return DISTRICTS_BY_SLUG[DEFAULT_DISTRICT_SLUG]
    return DISTRICTS_BY_SLUG.get(slug.strip().lower())


def list_districts() -> list[dict[str, object]]:
    return [d.to_dict() for d in DISTRICTS]
